/**
 * ═══ CUSTOMER WORKER LIFECYCLE (RAILWAY) ════════════════════════════════════
 *
 * Deploys one customer-owned background worker into the customer's existing
 * Railway project and service environment.
 *
 * ⚠️ THE IDENTIFIER BUG IS FIXED. The previous implementation passed the Mavly
 * project id where Railway expects a project id, so it could only ever fail.
 * Every provider call here uses the ids persisted on `project_deployments`
 * (`railway_project_id`, `railway_environment_id`, `railway_service_id`).
 * ⚠️ A `SUCCESS` DEPLOYMENT IS NOT A HEALTHY WORKER. Readiness is an HTTP request
 * against the worker's own health URL, with a bounded timeout and a required
 * `{ "ok": true }` body.
 * ⚠️ COMMANDS COME FROM PROJECT CONFIGURATION. There is no universal build or
 * start command; a deploy without a validated start command is refused.
 */

import { safeInfraError } from "@/lib/customer-infra/crypto";
import { readCustomerInfraConfig } from "@/lib/customer-infra/config";
import {
  isStoreFailure,
  listWorkers,
  readResource,
  writeWorker,
  writeWorkerHealth,
} from "@/lib/customer-infra/store";
import type { WorkerHealth, WorkerStatus } from "@/lib/customer-infra/types";
import {
  createServiceFromRepository,
  deployServiceAtCommit,
  listServiceDeployments,
  listServiceDomains,
  serviceInstanceUpdateSafe,
  verifyRailwayAccess,
  RailwayError,
} from "@/lib/hosting/railway/client";
import { readRailwayConfig } from "@/lib/hosting/railway/config";

const WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const MAX_LOG_LINES = 40;

export type CustomerWorkerFailureCode =
  | "not_configured"
  | "missing_source"
  | "missing_command"
  | "missing_environment"
  | "provider_unavailable"
  | "provider_rejected"
  | "provider_timeout"
  | "deployment_failed"
  | "health_failed"
  | "ownership_mismatch";

export type CustomerWorkerResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: CustomerWorkerFailureCode; message: string };

export interface CustomerWorkerSpec {
  /** Mavly project id — used for the durable row, never as a Railway id. */
  projectId: string;
  userId: string;
  /** Provider ids read from the persisted deployment row. */
  railwayProjectId: string;
  railwayEnvironmentId: string;
  workerName: string;
  repository: string;
  branch: string;
  commitSha: string;
  /** From the project's validated runtime profile, never a default. */
  startCommand: string;
  buildCommand: string | null;
  healthCheckPath: string;
  serviceId?: string | null;
  variables?: Record<string, string>;
  env?: NodeJS.ProcessEnv;
}

function failure(
  code: CustomerWorkerFailureCode,
  message: string,
): CustomerWorkerResult<never> {
  return { ok: false, code, message };
}

function healthPath(value: string): string | null {
  const path = value.trim() || "/healthz";
  if (!path.startsWith("/") || path.length > 120 || /\s/.test(path)) return null;
  return path;
}

/**
 * A real HTTP readiness probe. Timeout-bounded, redirects refused, and the body
 * must be JSON `{ ok: true }`. A 200 with an unexpected body is not healthy.
 */
export async function probeWorkerHealth(
  url: string,
  timeoutMs: number,
): Promise<{ health: WorkerHealth; detail: string; databaseReachable: boolean | null }> {
  if (!/^https:\/\//i.test(url)) {
    return { health: "unreachable", detail: "The worker health URL is not HTTPS.", databaseReachable: null };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: "GET",
      redirect: "error",
      signal: controller.signal,
      cache: "no-store",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      return {
        health: response.status >= 500 ? "unhealthy" : "degraded",
        detail: `The worker health endpoint answered ${response.status}.`,
        databaseReachable: null,
      };
    }
    const text = await response.text();
    if (text.length > 4_000) {
      return { health: "degraded", detail: "The worker health response was too large.", databaseReachable: null };
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { health: "degraded", detail: "The worker health response was not JSON.", databaseReachable: null };
    }
    if (!parsed || typeof parsed !== "object" || (parsed as { ok?: unknown }).ok !== true) {
      return { health: "degraded", detail: "The worker reported that it is not ready.", databaseReachable: null };
    }
    const database = (parsed as { database?: unknown }).database;
    return {
      health: "healthy",
      detail: "The worker reported readiness.",
      databaseReachable: database === true ? true : database === false ? false : null,
    };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return {
      health: "unreachable",
      detail: aborted
        ? "The worker health request timed out."
        : safeInfraError(error, "The worker health request failed."),
      databaseReachable: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve a public health URL from the service's own Railway domain. */
async function resolveHealthUrl(
  config: ReturnType<typeof readRailwayConfig>,
  input: {
    railwayProjectId: string;
    railwayEnvironmentId: string;
    serviceId: string;
    path: string;
  },
): Promise<string | null> {
  const domains = await listServiceDomains(config, {
    projectId: input.railwayProjectId,
    environmentId: input.railwayEnvironmentId,
    serviceId: input.serviceId,
  });
  const serviceDomain = domains.find((entry) => entry.kind === "service");
  if (!serviceDomain) return null;
  return `https://${serviceDomain.domain}${input.path}`;
}

/**
 * Create/update, deploy and verify one customer worker.
 */
export async function deployCustomerWorker(
  spec: CustomerWorkerSpec,
): Promise<CustomerWorkerResult<{
  workerName: string;
  serviceId: string;
  deploymentId: string;
  health: WorkerHealth;
  healthUrl: string | null;
  status: WorkerStatus;
  databaseReachable: boolean | null;
}>> {
  const env = spec.env ?? process.env;
  const config = readCustomerInfraConfig(env);
  const railway = readRailwayConfig(env);

  if (!config.workers.enabled) {
    return failure(
      "not_configured",
      "Customer workers are disabled. Set MAVLY_CUSTOMER_WORKERS_ENABLED=1 after the worker contract is validated.",
    );
  }
  if (!railway.enabled || railway.problem !== null) {
    return failure("not_configured", "Railway access is not configured for customer workers.");
  }
  if (!spec.railwayProjectId || !spec.railwayEnvironmentId) {
    return failure(
      "missing_environment",
      "The customer Railway project/environment ids are not persisted yet; publish the application first.",
    );
  }
  if (!WORKER_NAME_PATTERN.test(spec.workerName)) {
    return failure("provider_rejected", "The worker name is not a valid Railway service name.");
  }
  if (!spec.repository.trim()) {
    return failure("missing_source", "A private GitHub repository is required for a customer worker.");
  }
  if (!spec.startCommand.trim() || spec.startCommand.length > 200 || /[\n\r]/.test(spec.startCommand)) {
    return failure(
      "missing_command",
      "A validated, single-line worker start command from the project runtime profile is required.",
    );
  }
  const path = healthPath(spec.healthCheckPath);
  if (!path) {
    return failure("missing_command", "The worker health check path is invalid.");
  }

  try {
    await verifyRailwayAccess(railway);
  } catch (error) {
    return failure(
      "provider_unavailable",
      safeInfraError(error, "Railway access could not be verified."),
    );
  }

  let serviceId = spec.serviceId ?? null;
  let deploymentId: string | null = null;
  let healthUrl: string | null = null;

  try {
    if (!serviceId) {
      const service = await createServiceFromRepository(railway, {
        projectId: spec.railwayProjectId,
        name: spec.workerName,
        repo: spec.repository,
        branch: spec.branch || "main",
      });
      serviceId = service.id;
    }

    const configured = await serviceInstanceUpdateSafe(railway, {
      serviceId,
      environmentId: spec.railwayEnvironmentId,
      startCommand: spec.startCommand,
      buildCommand: spec.buildCommand ?? undefined,
      healthcheckPath: path,
      restartPolicyType: "ON_FAILURE",
      numReplicas: 1,
    });
    if (!configured) {
      throw new RailwayError("invalid_response", "Railway did not accept the worker service configuration.");
    }

    if (spec.variables && Object.keys(spec.variables).length > 0) {
      const { upsertServiceVariables } = await import("@/lib/hosting/railway/client");
      const accepted = await upsertServiceVariables(railway, {
        projectId: spec.railwayProjectId,
        environmentId: spec.railwayEnvironmentId,
        serviceId,
        variables: spec.variables,
      });
      if (!accepted) {
        throw new RailwayError("invalid_response", "Railway did not accept the worker variables.");
      }
    }

    const deployment = await deployServiceAtCommit(railway, {
      serviceId,
      environmentId: spec.railwayEnvironmentId,
      commitSha: spec.commitSha,
    });
    deploymentId = deployment.deploymentId;

    /** Bounded wait for the provider's own deployment state. */
    const deadline = Date.now() + 90_000;
    let providerStatus: string | null = null;
    while (Date.now() < deadline) {
      const deployments = await listServiceDeployments(railway, {
        projectId: spec.railwayProjectId,
        serviceId,
        limit: 1,
      });
      providerStatus = deployments[0]?.status ?? null;
      if (providerStatus && /^success$/i.test(providerStatus)) break;
      if (providerStatus && /^(failed|crash|removed)$/i.test(providerStatus)) break;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }

    if (!providerStatus || !/^success$/i.test(providerStatus)) {
      await writeWorker({
        projectId: spec.projectId,
        userId: spec.userId,
        workerName: spec.workerName,
        railwayProjectId: spec.railwayProjectId,
        serviceId,
        environmentId: spec.railwayEnvironmentId,
        deploymentId,
        repository: spec.repository,
        branch: spec.branch || "main",
        startCommand: spec.startCommand,
        buildCommand: spec.buildCommand,
        sourceCommitSha: spec.commitSha,
        status: "failed",
        deploymentStatus: providerStatus,
        healthCheckPath: path,
        healthUrl: null,
        queueEnabled: false,
        lastError: `Railway reported ${providerStatus ?? "no deployment"}.`,
      });
      return failure(
        "deployment_failed",
        `The worker deployment did not reach SUCCESS (Railway reported ${providerStatus ?? "nothing"}).`,
      );
    }

    healthUrl = await resolveHealthUrl(railway, {
      railwayProjectId: spec.railwayProjectId,
      railwayEnvironmentId: spec.railwayEnvironmentId,
      serviceId,
      path,
    }).catch(() => null);

    if (!healthUrl) {
      await writeWorker({
        projectId: spec.projectId,
        userId: spec.userId,
        workerName: spec.workerName,
        railwayProjectId: spec.railwayProjectId,
        serviceId,
        environmentId: spec.railwayEnvironmentId,
        deploymentId,
        repository: spec.repository,
        branch: spec.branch || "main",
        startCommand: spec.startCommand,
        buildCommand: spec.buildCommand,
        sourceCommitSha: spec.commitSha,
        status: "degraded",
        deploymentStatus: providerStatus,
        healthCheckPath: path,
        healthUrl: null,
        queueEnabled: false,
        lastError:
          "Railway reported a successful deployment, but no public service domain exists to health-check.",
      });
      return {
        ok: true,
        data: {
          workerName: spec.workerName,
          serviceId,
          deploymentId,
          health: "unknown",
          healthUrl: null,
          status: "degraded",
          databaseReachable: null,
        },
      };
    }

    const probe = await probeWorkerHealth(healthUrl, config.workers.healthTimeoutMs);
    const status: WorkerStatus =
      probe.health === "healthy" ? "healthy" : probe.health === "unreachable" ? "failed" : "degraded";

    await writeWorker({
      projectId: spec.projectId,
      userId: spec.userId,
      workerName: spec.workerName,
      railwayProjectId: spec.railwayProjectId,
      serviceId,
      environmentId: spec.railwayEnvironmentId,
      deploymentId,
      repository: spec.repository,
      branch: spec.branch || "main",
      startCommand: spec.startCommand,
      buildCommand: spec.buildCommand,
      sourceCommitSha: spec.commitSha,
      status,
      deploymentStatus: providerStatus,
      healthCheckPath: path,
      healthUrl,
      queueEnabled: probe.health === "healthy",
      lastError: probe.health === "healthy" ? null : probe.detail,
    });
    await writeWorkerHealth({
      projectId: spec.projectId,
      workerName: spec.workerName,
      healthStatus: probe.health,
      status,
      detail: { path, detail: probe.detail.slice(0, 200) },
    });

    if (probe.health !== "healthy") {
      return failure("health_failed", probe.detail);
    }

    return {
      ok: true,
      data: {
        workerName: spec.workerName,
        serviceId,
        deploymentId,
        health: probe.health,
        healthUrl,
        status,
        databaseReachable: probe.databaseReachable,
      },
    };
  } catch (error) {
    const message = safeInfraError(error, "Railway rejected the worker deployment request.");
    await writeWorker({
      projectId: spec.projectId,
      userId: spec.userId,
      workerName: spec.workerName,
      railwayProjectId: spec.railwayProjectId,
      serviceId: serviceId ?? null,
      environmentId: spec.railwayEnvironmentId,
      deploymentId,
      repository: spec.repository,
      branch: spec.branch || "main",
      startCommand: spec.startCommand,
      buildCommand: spec.buildCommand,
      sourceCommitSha: spec.commitSha,
      status: "failed",
      deploymentStatus: null,
      healthCheckPath: path,
      healthUrl,
      queueEnabled: false,
      lastError: message,
    });
    return failure(
      error instanceof RailwayError && error.code === "timeout" ? "provider_timeout" : "provider_rejected",
      message,
    );
  }
}

/** Re-probe every deployed worker for one project and persist the result. */
export async function reconcileCustomerWorkerHealth(input: {
  projectId: string;
  userId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<CustomerWorkerResult<{ checked: number; healthy: number }>> {
  const env = input.env ?? process.env;
  const config = readCustomerInfraConfig(env);
  const workers = await listWorkers(input.projectId);
  if (isStoreFailure(workers)) {
    return failure("provider_unavailable", workers.error);
  }

  let checked = 0;
  let healthy = 0;
  for (const worker of workers.data) {
    if (!worker.healthUrl || worker.status === "deleted" || worker.status === "stopped") continue;
    const probe = await probeWorkerHealth(worker.healthUrl, config.workers.healthTimeoutMs);
    checked += 1;
    if (probe.health === "healthy") healthy += 1;
    const status: WorkerStatus =
      probe.health === "healthy" ? "healthy" : probe.health === "unreachable" ? "degraded" : "degraded";
    await writeWorkerHealth({
      projectId: input.projectId,
      workerName: worker.workerName,
      healthStatus: probe.health,
      status,
      detail: { detail: probe.detail.slice(0, 200) },
    });
  }
  return { ok: true, data: { checked, healthy } };
}

/**
 * Stop a worker by scaling it to zero replicas. The service and its variables are
 * preserved so a restart does not need a re-provision.
 */
export async function stopCustomerWorker(input: {
  projectId: string;
  userId: string;
  workerName: string;
  env?: NodeJS.ProcessEnv;
}): Promise<CustomerWorkerResult<{ stopped: true }>> {
  const env = input.env ?? process.env;
  const railway = readRailwayConfig(env);
  const stored = await readResource({
    projectId: input.projectId,
    resourceKind: "worker",
    resourceName: input.workerName,
  });
  if (isStoreFailure(stored) || !stored.data) {
    return failure("ownership_mismatch", "That worker does not belong to this project.");
  }

  const workers = await listWorkers(input.projectId);
  const record = workers.ok
    ? workers.data.find((entry) => entry.workerName === input.workerName) ?? null
    : null;
  if (!record?.railwayProjectId || !record.environmentId || !record.serviceId) {
    return failure("missing_environment", "The worker has no provider identifiers to stop.");
  }

  try {
    const accepted = await serviceInstanceUpdateSafe(railway, {
      serviceId: record.serviceId,
      environmentId: record.environmentId,
      numReplicas: 0,
    });
    if (!accepted) {
      return failure("provider_rejected", "Railway did not accept the worker scale-down.");
    }
  } catch (error) {
    return failure(
      error instanceof RailwayError && error.code === "timeout" ? "provider_timeout" : "provider_unavailable",
      safeInfraError(error, "Railway did not accept the worker scale-down."),
    );
  }

  await writeWorkerHealth({
    projectId: input.projectId,
    workerName: input.workerName,
    healthStatus: "unknown",
    status: "stopped",
    detail: { stoppedBy: "owner" },
  });

  return { ok: true, data: { stopped: true } };
}

export const WORKER_LOG_LINE_LIMIT = MAX_LOG_LINES;
