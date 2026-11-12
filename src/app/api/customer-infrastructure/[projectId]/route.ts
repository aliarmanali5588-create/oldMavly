/**
 * GET|POST /api/customer-infrastructure/{projectId}
 *
 * The owner-facing surface for a project's customer infrastructure. It is
 * session-authenticated and ownership-checked; it never returns a connection
 * value, a provider token or a ciphertext.
 *
 * GET  → durable resources, workers, jobs, migrations, backups and readiness
 * POST → one explicit, owner-triggered action
 *
 * ⚠️ EVERY ACTION RE-CHECKS SCHEMA READINESS, CONFIGURATION AND OWNERSHIP.
 * ⚠️ DELETION REQUIRES AN EXPLICIT CONFIRMATION EQUAL TO THE PROJECT ID.
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { readCustomerInfraConfig } from "@/lib/customer-infra/config";
import { checkCustomerInfraSchema, schemaRefusal } from "@/lib/customer-infra/schema";
import {
  isStoreFailure as isInfraStoreFailure,
  listBackups,
  listJobs,
  listMigrationJobs,
  listResources,
  listWorkers,
} from "@/lib/customer-infra/store";
import { detectInfrastructureRequirement } from "@/lib/hosting/customer-infra/requirements";
import {
  confirmCustomerPostgresReachability,
  deleteCustomerPostgres,
  getCustomerPostgresStatus,
  provisionCustomerPostgres,
  rotateCustomerPostgresCredential,
} from "@/lib/hosting/railway/postgres";
import {
  reconcileCustomerWorkerHealth,
  stopCustomerWorker,
} from "@/lib/hosting/customer-worker/service";
import {
  cutoverCustomerDatabaseMigration,
  createCustomerDatabaseMigration,
  rollbackCustomerDatabaseMigration,
  runCustomerDatabaseMigration,
} from "@/lib/hosting/customer-database/service";
import { enqueueProjectJob } from "@/lib/hosting/customer-queue/service";
import { getCurrentUser } from "@/lib/supabase/server";
import { getProject, isStoreFailure as isProjectStoreFailure, listFiles } from "@/lib/mavly/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "cache-control": "private, no-store, max-age=0" } as const;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

function failure(status: number, code: string, error: string) {
  return json({ ok: false, code, error, data: null }, status);
}

async function authenticate(projectId: string) {
  const user = await getCurrentUser();
  if (!user) {
    return { ok: false as const, response: failure(401, "UNAUTHORIZED", "Sign in to continue.") };
  }
  const project = await getProject(user.id, projectId);
  if (isProjectStoreFailure(project)) {
    return { ok: false as const, response: failure(500, "UNKNOWN", "Could not load this project.") };
  }
  if (!project.data || project.data.user_id !== user.id) {
    return { ok: false as const, response: failure(403, "FORBIDDEN", "Project not found.") };
  }
  return { ok: true as const, userId: user.id, project: project.data };
}

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await params;
  const auth = await authenticate(projectId);
  if (auth.ok === false) return auth.response;

  const config = readCustomerInfraConfig();
  const schema = await checkCustomerInfraSchema();

  const files = await listFiles(projectId);
  const requirement = isProjectStoreFailure(files)
    ? null
    : detectInfrastructureRequirement(
      files.data.map((file) => ({ path: file.path, content: file.content })),
    );

  const [resources, workers, jobs, migrations, backups, databaseStatus] = await Promise.all([
    listResources(projectId),
    listWorkers(projectId),
    listJobs(projectId, 20),
    listMigrationJobs(projectId),
    listBackups(projectId),
    getCustomerPostgresStatus(projectId),
  ]);

  return json({
    ok: true,
    data: {
      schema: {
        state: schema.state,
        version: schema.version,
        requiredVersion: schema.requiredVersion,
        detail: schema.detail,
      },
      configuration: {
        postgres: {
          enabled: config.postgres.enabled,
          problem: config.postgres.problem,
          region: config.postgres.region,
          ingressMode: config.postgres.ingressMode,
          requireBackups: config.postgres.requireBackups,
        },
        encryptionConfigured: config.encryption.ok,
        backups: { configured: config.backups.ok, retentionDays: config.backups.retentionDays },
        workersEnabled: config.workers.enabled,
        dataPlaneIngress: config.dataPlane.ingressMode,
      },
      requirement: requirement
        ? {
          database: requirement.database,
          worker: requirement.worker,
          reason: requirement.reason,
        }
        : null,
      resources: resources.ok ? resources.data : [],
      workers: workers.ok ? workers.data : [],
      jobs: jobs.ok ? jobs.data : [],
      migrations: migrations.ok ? migrations.data : [],
      backups: backups.ok ? backups.data : [],
      database: databaseStatus.ok ? databaseStatus.data : null,
      errors: [
        ...(isInfraStoreFailure(resources) ? [resources.error] : []),
        ...(isInfraStoreFailure(workers) ? [workers.error] : []),
        ...(isInfraStoreFailure(jobs) ? [jobs.error] : []),
        ...(isInfraStoreFailure(migrations) ? [migrations.error] : []),
        ...(isInfraStoreFailure(backups) ? [backups.error] : []),
      ],
    },
  });
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await params;
  const auth = await authenticate(projectId);
  if (auth.ok === false) return auth.response;

  const schema = await checkCustomerInfraSchema();
  if (schema.state !== "SCHEMA_READY") {
    const refusal = schemaRefusal(schema);
    return failure(refusal.status, refusal.code, refusal.error);
  }

  let body: Record<string, unknown>;
  try {
    const parsed = (await request.json()) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return failure(422, "INVALID_BODY", "A JSON object is required.");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return failure(422, "INVALID_BODY", "The request body must be JSON.");
  }

  const action = typeof body.action === "string" ? body.action : "";
  const project = auth.project;

  switch (action) {
    case "provision_database": {
      const result = await provisionCustomerPostgres({
        projectId,
        userId: auth.userId,
        projectName: project.label ?? projectId,
      });
      if (result.ok === false) {
        return failure(
          result.code === "provider_unverified" ? 503 : 502,
          result.code.toUpperCase(),
          result.message,
        );
      }
      return json({
        ok: true,
        data: {
          status: result.data.status,
          ingressMode: result.data.ingressMode,
          serviceId: result.data.serviceId,
          databaseName: result.data.databaseName,
          volumeId: result.data.volumeId,
        },
      });
    }

    case "rotate_database_credentials": {
      const result = await rotateCustomerPostgresCredential({ projectId, userId: auth.userId });
      if (result.ok === false) return failure(502, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    case "confirm_database_reachable": {
      const reachable = body.reachable === true;
      const result = await confirmCustomerPostgresReachability({
        projectId,
        userId: auth.userId,
        reachable,
        detail:
          typeof body.detail === "string"
            ? body.detail
            : "The owner reported the database is not reachable.",
      });
      if (result.ok === false) return failure(422, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    case "delete_database": {
      if (body.confirmProjectId !== projectId) {
        return failure(422, "CONFIRMATION_REQUIRED", "Send confirmProjectId equal to the project id.");
      }
      const result = await deleteCustomerPostgres({
        projectId,
        userId: auth.userId,
        confirmProjectId: projectId,
      });
      if (result.ok === false) return failure(502, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    case "check_worker_health": {
      const result = await reconcileCustomerWorkerHealth({ projectId, userId: auth.userId });
      if (result.ok === false) return failure(502, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    case "stop_worker": {
      const workerName = typeof body.workerName === "string" ? body.workerName : "";
      if (!workerName) return failure(422, "INVALID_BODY", "A worker name is required.");
      const result = await stopCustomerWorker({
        projectId,
        userId: auth.userId,
        workerName,
      });
      if (result.ok === false) return failure(502, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    case "enqueue_job": {
      const workerName = typeof body.workerName === "string" ? body.workerName : "";
      const jobType = typeof body.jobType === "string" ? body.jobType : "";
      if (!workerName || !jobType) {
        return failure(422, "INVALID_BODY", "A worker name and job type are required.");
      }
      const result = await enqueueProjectJob({
        projectId,
        userId: auth.userId,
        workerName,
        jobType,
        payload: body.payload,
        idempotencyKey:
          typeof body.idempotencyKey === "string" ? body.idempotencyKey : null,
      });
      if (result.ok === false) return failure(result.status, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    case "create_migration": {
      const result = await createCustomerDatabaseMigration({ projectId, userId: auth.userId });
      if (result.ok === false) return failure(503, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    case "run_migration": {
      const jobId = typeof body.jobId === "string" ? body.jobId : "";
      if (!jobId) return failure(422, "INVALID_BODY", "A migration job id is required.");
      const result = await runCustomerDatabaseMigration({ jobId, userId: auth.userId });
      if (result.ok === false) return failure(503, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    case "cutover_migration": {
      const jobId = typeof body.jobId === "string" ? body.jobId : "";
      if (!jobId) return failure(422, "INVALID_BODY", "A migration job id is required.");
      const result = await cutoverCustomerDatabaseMigration({ jobId, userId: auth.userId });
      if (result.ok === false) return failure(409, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    case "rollback_migration": {
      const jobId = typeof body.jobId === "string" ? body.jobId : "";
      if (!jobId) return failure(422, "INVALID_BODY", "A migration job id is required.");
      const result = await rollbackCustomerDatabaseMigration({ jobId, userId: auth.userId });
      if (result.ok === false) return failure(409, result.code.toUpperCase(), result.message);
      return json({ ok: true, data: result.data });
    }

    default:
      return failure(422, "UNKNOWN_ACTION", "That infrastructure action is not supported.");
  }
}
