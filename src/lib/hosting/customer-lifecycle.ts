/**
 * ═══ CUSTOMER PROJECT INFRASTRUCTURE ORCHESTRATION ══════════════════════════
 *
 * Called by a publish. It decides nothing on its own: the caller passes the
 * deterministic requirement detected from the saved source
 * (`src/lib/hosting/customer-infra/requirements.ts`).
 *
 *   requirement.database → provision (or reuse) a Railway PostgreSQL database
 *   requirement.worker   → deploy (or update) a customer worker
 *
 * ⚠️ THE PREVIOUS VERSION RETURNED `ok` WITHOUT DOING ANYTHING because publish
 * always passed `requiresDatabase: false, requiresWorker: false`. That is gone.
 * ⚠️ NO FABRICATED SUCCESS. A database that is not `ready` is reported with its
 * real durable state; `connectionUrl` is server-only and is never part of a
 * route response.
 */

import { customerInfraProblemMessage, readCustomerInfraConfig } from "@/lib/customer-infra/config";
import { decryptSecret } from "@/lib/customer-infra/crypto";
import { checkCustomerInfraSchema } from "@/lib/customer-infra/schema";
import {
  provisionCustomerPostgres,
  type CustomerPostgresResource,
} from "@/lib/hosting/railway/postgres";
import { readRailwayConfig } from "@/lib/hosting/railway/config";
import { deployCustomerWorker } from "@/lib/hosting/customer-worker/service";
import { readPostgresReference } from "@/lib/customer-infra/store";

export type CustomerLifecycleErrorCode =
  | "not_required"
  | "not_configured"
  | "migration_required"
  | "provider_unavailable"
  | "provider_unverified"
  | "database_failed"
  | "worker_failed";

export interface CustomerProjectInfrastructureRequirements {
  projectId: string;
  userId: string;
  projectName: string;
  requiresDatabase: boolean;
  requiresWorker: boolean;
  /** Provider ids from the deployment row; required only for a worker. */
  railwayProjectId?: string | null;
  railwayEnvironmentId?: string | null;
  worker?: {
    name: string;
    repository: string;
    branch: string;
    commitSha: string;
    startCommand: string;
    buildCommand: string | null;
    healthCheckPath: string;
    serviceId?: string | null;
  } | null;
  env?: NodeJS.ProcessEnv;
}

export interface CustomerProjectInfrastructureState {
  projectId: string;
  requiresDatabase: boolean;
  requiresWorker: boolean;
  database: {
    ok: boolean;
    state: "ready" | "provisioning" | "provider_unverified" | "failed" | "not_required";
    serviceId?: string;
    databaseName?: string;
    ingressMode?: "private" | "public_proxy";
    /** ⚠️ SERVER-ONLY. Never mapped into a response payload. */
    connectionUrl?: string;
    message?: string;
  };
  worker: {
    ok: boolean;
    state: "healthy" | "degraded" | "failed" | "not_required";
    serviceId?: string;
    deploymentId?: string;
    healthUrl?: string | null;
    message?: string;
  };
}

function failure(code: CustomerLifecycleErrorCode, message: string) {
  return { ok: false as const, code, message };
}

export async function orchestrateCustomerProjectInfrastructure(
  input: CustomerProjectInfrastructureRequirements,
): Promise<
  | { ok: true; data: CustomerProjectInfrastructureState }
  | { ok: false; code: CustomerLifecycleErrorCode; message: string }
> {
  const env = input.env ?? process.env;
  const railway = readRailwayConfig(env);
  const config = readCustomerInfraConfig(env);

  if (!railway.enabled || railway.problem !== null) {
    return failure(
      "not_configured",
      "Railway customer infrastructure is not configured for this deployment.",
    );
  }

  const state: CustomerProjectInfrastructureState = {
    projectId: input.projectId,
    requiresDatabase: input.requiresDatabase,
    requiresWorker: input.requiresWorker,
    database: {
      ok: !input.requiresDatabase,
      state: input.requiresDatabase ? "provisioning" : "not_required",
    },
    worker: {
      ok: !input.requiresWorker,
      state: input.requiresWorker ? "failed" : "not_required",
    },
  };

  if (input.requiresDatabase) {
    const schema = await checkCustomerInfraSchema();
    if (schema.state !== "SCHEMA_READY") {
      return failure("migration_required", schema.detail);
    }
    if (!config.postgres.enabled || config.postgres.problem !== null) {
      return failure(
        config.postgres.problem === "disabled" ? "not_configured" : "not_configured",
        customerInfraProblemMessage(config.postgres.problem ?? "disabled"),
      );
    }

    const provisioned = await provisionCustomerPostgres({
      projectId: input.projectId,
      userId: input.userId,
      projectName: input.projectName,
      env,
    });
    if (provisioned.ok === false) {
      return failure(
        provisioned.code === "provider_unverified" ? "provider_unverified" : "database_failed",
        provisioned.message,
      );
    }

    const resource: CustomerPostgresResource = provisioned.data;
    state.database = {
      ok: resource.status === "ready",
      state:
        resource.status === "ready"
          ? "ready"
          : resource.status === "provider_unverified"
            ? "provider_unverified"
            : resource.status === "failed"
              ? "failed"
              : "provisioning",
      serviceId: resource.serviceId,
      databaseName: resource.databaseName,
      ingressMode: resource.ingressMode,
      connectionUrl: resource.connectionUrl ?? undefined,
      message: resource.lastError ?? undefined,
    };

    /**
     * A private-network database is not an error; it is the expected shape on
     * Railway. It becomes READY when the application itself proves reachability,
     * so a publish may proceed and the status reports `provider_unverified`.
     */
    if (resource.status === "failed") {
      return failure("database_failed", resource.lastError ?? "The customer database failed to provision.");
    }
  }

  if (input.requiresWorker) {
    const worker = input.worker;
    if (!worker) {
      return failure("worker_failed", "A worker requirement was declared without a validated worker specification.");
    }
    if (!input.railwayProjectId || !input.railwayEnvironmentId) {
      return failure(
        "worker_failed",
        "The customer Railway project ids are not available yet; the worker cannot be deployed in this step.",
      );
    }

    const deployed = await deployCustomerWorker({
      projectId: input.projectId,
      userId: input.userId,
      railwayProjectId: input.railwayProjectId,
      railwayEnvironmentId: input.railwayEnvironmentId,
      workerName: worker.name,
      repository: worker.repository,
      branch: worker.branch,
      commitSha: worker.commitSha,
      startCommand: worker.startCommand,
      buildCommand: worker.buildCommand,
      healthCheckPath: worker.healthCheckPath,
      serviceId: worker.serviceId ?? null,
      env,
    });
    if (deployed.ok === false) {
      return failure("worker_failed", deployed.message);
    }
    state.worker = {
      ok: true,
      state: deployed.data.health === "healthy" ? "healthy" : "degraded",
      serviceId: deployed.data.serviceId,
      deploymentId: deployed.data.deploymentId,
      healthUrl: deployed.data.healthUrl,
    };
  }

  return { ok: true, data: state };
}

/**
 * Read the stored (already encrypted) database connection for a project whose
 * database exists. Used by publish to inject `DATABASE_URL` without a second
 * provider call.
 */
export async function readCustomerDatabaseUrl(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | null> {
  const config = readCustomerInfraConfig(env);
  const reference = await readPostgresReference(projectId);
  if (reference.ok === false || !reference.data) return null;
  return decryptSecret(
    {
      projectId,
      purpose: "database_connection",
      reference: reference.data.reference,
    },
    config,
  );
}
