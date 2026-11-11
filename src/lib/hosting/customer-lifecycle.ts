import { readRailwayConfig } from "@/lib/hosting/railway/config";
import { createCustomerPostgresService } from "@/lib/hosting/railway/postgres";
import { deployCustomerWorker } from "@/lib/hosting/customer-worker/service";

export type CustomerLifecycleErrorCode =
  | "not_required"
  | "not_configured"
  | "provider_unavailable"
  | "provider_unverified"
  | "database_failed"
  | "worker_failed";

export interface CustomerProjectInfrastructureRequirements {
  projectId: string;
  projectName: string;
  requiresDatabase?: boolean;
  requiresWorker?: boolean;
  databaseName?: string;
  roleName?: string;
  region?: string;
  environmentName?: string;
  workerName?: string;
  workerRepository?: string;
  workerBranch?: string;
  workerCommitSha?: string;
  workerStartCommand?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CustomerProjectInfrastructureState {
  projectId: string;
  projectName: string;
  requiresDatabase: boolean;
  requiresWorker: boolean;
  database: {
    ok: boolean;
    code?: string;
    message?: string;
    serviceId?: string;
    databaseName?: string;
    roleName?: string;
  };
  worker: {
    ok: boolean;
    code?: string;
    message?: string;
    serviceId?: string;
    deploymentId?: string;
    ready?: boolean;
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
  if (!railway.enabled || railway.problem !== null) {
    return failure("not_configured", "Railway customer infrastructure is not configured for this project.");
  }

  const projectId = input.projectId.trim();
  const projectName = (input.projectName || input.projectId).trim();
  const requiresDatabase = Boolean(input.requiresDatabase);
  const requiresWorker = Boolean(input.requiresWorker);

  if (!requiresDatabase && !requiresWorker) {
    return {
      ok: true,
      data: {
        projectId,
        projectName,
        requiresDatabase: false,
        requiresWorker: false,
        database: { ok: true },
        worker: { ok: true },
      },
    };
  }

  const state: CustomerProjectInfrastructureState = {
    projectId,
    projectName,
    requiresDatabase,
    requiresWorker,
    database: { ok: !requiresDatabase },
    worker: { ok: !requiresWorker },
  };

  if (requiresDatabase) {
    const db = await createCustomerPostgresService({
      projectId,
      projectName,
      serviceName: `${projectName}-database`,
      region: input.region ?? "us-east-1",
      environmentName: input.environmentName ?? "production",
      databaseName: input.databaseName,
      roleName: input.roleName,
      env,
    });

    if (db.ok === false) {
      return failure(db.code === "unverified_provider" ? "provider_unverified" : "database_failed", db.message);
    }

    state.database = {
      ok: true,
      code: "ready",
      message: "Database service planning accepted by the provider-backed scheduler.",
      serviceId: db.data.serviceId,
      databaseName: db.data.databaseName,
      roleName: db.data.roleName,
    };
  }

  if (requiresWorker) {
    const worker = await deployCustomerWorker({
      projectId,
      projectName,
      workerName: input.workerName ?? `${projectName}-worker`,
      repository: input.workerRepository ?? "",
      branch: input.workerBranch ?? "main",
      commitSha: input.workerCommitSha ?? "",
      startCommand: input.workerStartCommand ?? "node server.js",
      environmentName: input.environmentName ?? "production",
      env,
    });

    if (worker.ok === false) {
      return failure(worker.code === "not_configured" ? "not_configured" : "worker_failed", worker.message);
    }

    state.worker = {
      ok: true,
      code: "ready",
      message: "Worker deployment accepted by the provider-backed scheduler.",
      serviceId: worker.data.serviceId,
      deploymentId: worker.data.deploymentId ?? undefined,
      ready: worker.data.ready,
    };
  }

  return { ok: true, data: state };
}
