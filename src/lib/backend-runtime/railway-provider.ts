/**
 * ═══ RAILWAY RUNTIME PROVIDER ADAPTER ═══════════════════════════════════════
 *
 * The runtime layer does not own a second deployment engine. This adapter calls
 * the existing, fenced Railway customer-hosting service:
 *
 *   publish  → publishRailwayProject (private GitHub repo + immutable commit +
 *              Railway service + Cloudflare hostname + durable reconciler)
 *   status   → getRailwayDeploymentStatus (a projection, never a provider call)
 *   rollback → rollbackRailwayProject (stored previous deployment)
 *
 * No provider API call is invented here, and no generated code is executed.
 */

import {
  getRailwayDeploymentStatus,
  publishRailwayProject,
  rollbackRailwayProject,
  type CustomerHostingResult,
} from "@/lib/hosting/customer-hosting/service";
import type { RailwayConfig } from "@/lib/hosting/railway/config";
import {
  syncRailwayRuntimeEnvironment,
  type RuntimeEnvSyncResult,
} from "@/lib/hosting/customer-hosting/runtime-env-sync";
import type { DeploymentStatus } from "@/lib/vcaas-types";

export interface RuntimeProviderStatus {
  status: string | null;
  phase: string | null;
  liveUrl: string | null;
  deploymentId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
}

export interface RuntimeProvider {
  publish(userId: string, projectId: string): Promise<CustomerHostingResult<DeploymentStatus>>;
  status(projectId: string): Promise<CustomerHostingResult<DeploymentStatus> | null>;
  rollback(projectId: string): Promise<CustomerHostingResult<DeploymentStatus> | null>;
  syncEnvironment(
    config: RailwayConfig,
    input: {
      projectId: string;
      environmentId: string;
      serviceId: string;
      variables: Record<string, string>;
    },
  ): Promise<RuntimeEnvSyncResult>;
}

export const railwayRuntimeProvider: RuntimeProvider = {
  publish: publishRailwayProject,
  status: getRailwayDeploymentStatus,
  rollback: rollbackRailwayProject,
  syncEnvironment: syncRailwayRuntimeEnvironment,
};

export function projectProviderStatus(result: DeploymentStatus): RuntimeProviderStatus {
  return {
    status: result.status ?? null,
    phase: result.phase ?? null,
    liveUrl: result.liveUrl ?? null,
    deploymentId: result.deploymentId ?? null,
    errorCode: result.errorDetails?.stage ?? null,
    errorMessage: result.errorDetails?.message ?? null,
  };
}
