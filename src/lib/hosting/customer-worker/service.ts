import {
  createServiceFromRepository,
  deployServiceAtCommit,
  listProjectEnvironments,
  listServiceDeployments,
  updateServiceInstance,
  upsertServiceVariables,
  verifyRailwayAccess,
} from "@/lib/hosting/railway/client";
import { readRailwayConfig } from "@/lib/hosting/railway/config";

export type CustomerWorkerFailureCode =
  | "not_configured"
  | "missing_source"
  | "missing_worker_name"
  | "missing_start_command"
  | "provider_unavailable"
  | "provider_rejected"
  | "provider_timeout";

export type CustomerWorkerProvisionResult =
  | { ok: true; data: { serviceId: string; environmentId: string; deploymentId: string | null; ready: boolean } }
  | { ok: false; code: CustomerWorkerFailureCode; message: string };

export async function deployCustomerWorker(input: {
  projectId: string;
  projectName: string;
  workerName: string;
  repository: string;
  branch: string;
  commitSha: string;
  startCommand: string;
  env?: NodeJS.ProcessEnv;
  environmentName?: string;
  variables?: Record<string, string>;
}): Promise<CustomerWorkerProvisionResult> {
  const env = input.env ?? process.env;
  const config = readRailwayConfig(env);
  if (!config.enabled || config.problem !== null) {
    return { ok: false, code: "not_configured", message: "Railway customer worker deployment is disabled or not configured." };
  }

  if (!input.repository.trim()) {
    return { ok: false, code: "missing_source", message: "A private GitHub repository is required before a customer worker can be created." };
  }
  if (!input.workerName.trim()) {
    return { ok: false, code: "missing_worker_name", message: "A customer worker name is required." };
  }
  if (!input.startCommand.trim()) {
    return { ok: false, code: "missing_start_command", message: "A worker start command is required." };
  }

  try {
    await verifyRailwayAccess(config);
  } catch (error) {
    return {
      ok: false,
      code: "provider_unavailable",
      message: error instanceof Error ? error.message : "Railway access could not be validated.",
    };
  }

  try {
    const project = { id: input.projectId, name: input.projectName };
    const environments = await listProjectEnvironments(config, project.id);
    const environment = environments[0] ?? { id: "default", name: input.environmentName ?? "production" };
    const service = await createServiceFromRepository(config, {
      projectId: project.id,
      name: input.workerName,
      repo: input.repository,
      branch: input.branch || "main",
    });

    await updateServiceInstance(config, {
      serviceId: service.id,
      environmentId: environment.id,
      startCommand: input.startCommand,
      buildCommand: "npm install --ignore-scripts && npm run build",
      healthcheckPath: "/healthz",
      restartPolicyType: "ON_FAILURE",
      numReplicas: 1,
    });

    const variablePayload = {
      ...input.variables,
      PROJECT_ID: input.projectId,
      WORKER_NAME: input.workerName,
      NODE_ENV: "production",
    };
    await upsertServiceVariables(config, {
      projectId: project.id,
      environmentId: environment.id,
      serviceId: service.id,
      variables: variablePayload,
    });

    const deployment = await deployServiceAtCommit(config, {
      serviceId: service.id,
      environmentId: environment.id,
      commitSha: input.commitSha,
    });

    const deployments = await listServiceDeployments(config, {
      projectId: project.id,
      serviceId: service.id,
      limit: 1,
    });
    const current = deployments[0];
    const ready = current ? current.status === "SUCCESS" || current.status === "success" : false;

    return {
      ok: true,
      data: {
        serviceId: service.id,
        environmentId: environment.id,
        deploymentId: deployment.deploymentId,
        ready,
      },
    };
  } catch (error) {
    return {
      ok: false,
      code: "provider_rejected",
      message: error instanceof Error ? error.message : "Railway rejected the worker deployment request.",
    };
  }
}
