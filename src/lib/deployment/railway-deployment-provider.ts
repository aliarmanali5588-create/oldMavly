/**
 * ═══ RAILWAY DEPLOYMENT PROVIDER ════════════════════════════════════════════
 *
 * The one concrete `DeploymentProvider`. It is a thin, normalizing adapter over
 * `src/lib/hosting/railway/client.ts` — the same transport the existing publish
 * pipeline uses. It adds no provider behaviour of its own.
 *
 * ── WHAT THIS FILE DOES NOT DO ──────────────────────────────────────────────
 *
 * It does not publish. Publishing is `publishRailwayProject` in
 * `src/lib/hosting/customer-hosting/service.ts`, which owns the immutable-commit
 * source snapshot, the deterministic-name idempotency, the durable attempt row and
 * the Cloudflare hostname. Re-implementing that here would create the second
 * deployment engine the brief forbids.
 *
 * It does not roll back by itself either. `rollbackRailwayProject` owns the
 * attempt admission and the stale-evidence rules; this adapter is used for the
 * *eligibility read* and for the low-level provider call the service already makes.
 *
 * ── ERROR NORMALIZATION ─────────────────────────────────────────────────────
 *
 * `RailwayError` carries a failure code that maps cleanly onto `ProviderFailureCode`.
 * The mapping is exhaustive so a new provider code cannot silently become a
 * generic 500.
 */

import {
  RailwayError,
  cancelDeployment,
  createEnvironmentFrom,
  deleteEnvironment,
  getBuildLogs,
  getDeploymentDetail,
  getRuntimeLogs,
  listDeploymentsForService,
  redeployDeployment,
  restartDeployment,
  rollbackDeployment,
  stopDeployment,
  type RailwayLogEntry,
} from "@/lib/hosting/railway/client";
import { redactRuntimeText } from "@/lib/backend-runtime/redaction";
import {
  RAILWAY_CAPABILITIES,
  normalizeRailwayDeployment,
  providerFailure,
  providerOk,
  type DeploymentProvider,
  type NormalizedDeployment,
  type NormalizedDeploymentState,
  type ProviderContext,
  type ProviderLogEntry,
  type ProviderResult,
} from "./deployment-provider";

/**
 * Translate a Railway transport failure into a normalized provider failure.
 *
 * ⚠️ The provider's own message is REDACTED before it leaves this function. A
 * Railway GraphQL error can echo an input value, and an input value can be a
 * variable. `redactRuntimeText` is the same redactor the runtime control plane
 * uses, so there is one definition of "safe provider text" in the codebase.
 */
function normalizeError(error: unknown): ProviderResult<never> {
  if (error instanceof RailwayError) {
    const message = redactRuntimeText(error.message, 300);
    switch (error.code) {
      case "not_configured":
        return providerFailure(
          "PROVIDER_NOT_CONFIGURED",
          "Railway customer hosting is not configured on this deployment.",
          503,
        );
      case "unauthorized":
        return providerFailure(
          "PROVIDER_UNAUTHORIZED",
          "Railway rejected the platform credential. This is an operator issue, not a project issue.",
          503,
        );
      case "rate_limited":
        return providerFailure(
          "PROVIDER_RATE_LIMITED",
          "Railway is rate limiting Mavly. Try again shortly.",
          429,
          true,
        );
      case "timeout":
        return providerFailure(
          "PROVIDER_TIMEOUT",
          "Railway did not answer in time. The operation may still have been accepted.",
          504,
          true,
        );
      case "network_error":
        return providerFailure(
          "PROVIDER_UNAVAILABLE",
          "Railway could not be reached.",
          502,
          true,
        );
      case "upstream_error":
        return providerFailure("PROVIDER_UNAVAILABLE", message, 502, true);
      case "invalid_response":
        /**
         * A GraphQL application error. Railway answered and refused — this is not
         * transient, and retrying the identical request will fail identically.
         */
        return providerFailure("PROVIDER_REJECTED", message, 409);
    }
  }
  return providerFailure(
    "PROVIDER_UNAVAILABLE",
    redactRuntimeText(error, 300),
    502,
    true,
  );
}

/**
 * Logs are the one place raw provider text is large and uncontrolled.
 *
 * Every line is redacted and length-bounded individually, and the entry count is
 * capped, so a chatty or hostile build cannot push an unbounded blob into a
 * response or a database row.
 */
const MAX_LOG_ENTRIES = 500;
const MAX_LOG_MESSAGE = 2_000;

function normalizeLogs(entries: RailwayLogEntry[]): ProviderLogEntry[] {
  return entries.slice(0, MAX_LOG_ENTRIES).map((entry) => ({
    timestamp: entry.timestamp,
    message: redactRuntimeText(entry.message, MAX_LOG_MESSAGE),
    severity: entry.severity,
  }));
}

export const railwayDeploymentProvider: DeploymentProvider = {
  id: "railway",
  capabilities: RAILWAY_CAPABILITIES,

  async getDeployment(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<NormalizedDeployment>> {
    try {
      const detail = await getDeploymentDetail(context.railway, providerDeploymentId);
      return providerOk(normalizeRailwayDeployment(detail));
    } catch (error) {
      return normalizeError(error);
    }
  },

  async listDeployments(
    context: ProviderContext,
    input: {
      providerProjectId: string;
      providerServiceId: string;
      providerEnvironmentId: string;
      limit?: number;
      successfulOnly?: boolean;
    },
  ): Promise<ProviderResult<NormalizedDeployment[]>> {
    try {
      const deployments = await listDeploymentsForService(context.railway, {
        projectId: input.providerProjectId,
        serviceId: input.providerServiceId,
        environmentId: input.providerEnvironmentId,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.successfulOnly !== undefined ? { successfulOnly: input.successfulOnly } : {}),
      });
      return providerOk(deployments.map(normalizeRailwayDeployment));
    } catch (error) {
      return normalizeError(error);
    }
  },

  async getBuildLogs(
    context: ProviderContext,
    input: { providerDeploymentId: string; limit?: number },
  ): Promise<ProviderResult<ProviderLogEntry[]>> {
    try {
      const logs = await getBuildLogs(context.railway, {
        deploymentId: input.providerDeploymentId,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
      return providerOk(normalizeLogs(logs));
    } catch (error) {
      return normalizeError(error);
    }
  },

  async getRuntimeLogs(
    context: ProviderContext,
    input: {
      providerDeploymentId: string;
      limit?: number;
      filter?: string;
      startDate?: string;
      endDate?: string;
    },
  ): Promise<ProviderResult<ProviderLogEntry[]>> {
    try {
      const logs = await getRuntimeLogs(context.railway, {
        deploymentId: input.providerDeploymentId,
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.filter !== undefined ? { filter: input.filter } : {}),
        ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
        ...(input.endDate !== undefined ? { endDate: input.endDate } : {}),
      });
      return providerOk(normalizeLogs(logs));
    } catch (error) {
      return normalizeError(error);
    }
  },

  async redeploy(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<
    ProviderResult<{ providerDeploymentId: string; state: NormalizedDeploymentState }>
  > {
    try {
      const result = await redeployDeployment(context.railway, providerDeploymentId);
      /**
       * Railway returns the NEW deployment id. The caller must persist it: the old
       * id now describes a superseded deployment, and a status read against it
       * would report a stale state.
       */
      return providerOk({
        providerDeploymentId: result.id,
        state: "queued" as NormalizedDeploymentState,
      });
    } catch (error) {
      return normalizeError(error);
    }
  },

  async restart(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<{ accepted: true }>> {
    try {
      const accepted = await restartDeployment(context.railway, providerDeploymentId);
      if (!accepted) {
        return providerFailure(
          "PROVIDER_REJECTED",
          "Railway did not accept the restart request.",
          502,
        );
      }
      return providerOk({ accepted: true });
    } catch (error) {
      return normalizeError(error);
    }
  },

  async rollback(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<{ providerDeploymentId: string }>> {
    try {
      const result = await rollbackDeployment(context.railway, providerDeploymentId);
      return providerOk({ providerDeploymentId: result.id });
    } catch (error) {
      return normalizeError(error);
    }
  },

  async cancel(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<{ accepted: true }>> {
    try {
      const accepted = await cancelDeployment(context.railway, providerDeploymentId);
      if (!accepted) {
        /**
         * Railway refuses to cancel a deployment that already finished. That is a
         * state problem, not a provider outage, and it must not read as "cancelled".
         */
        return providerFailure(
          "INVALID_STATE",
          "Railway can only cancel a deployment that is queued or building. This one has already finished.",
          409,
        );
      }
      return providerOk({ accepted: true });
    } catch (error) {
      return normalizeError(error);
    }
  },

  async stop(
    context: ProviderContext,
    providerDeploymentId: string,
  ): Promise<ProviderResult<{ accepted: true }>> {
    try {
      const accepted = await stopDeployment(context.railway, providerDeploymentId);
      if (!accepted) {
        return providerFailure(
          "PROVIDER_REJECTED",
          "Railway did not accept the stop request.",
          502,
        );
      }
      return providerOk({ accepted: true });
    } catch (error) {
      return normalizeError(error);
    }
  },

  async createEnvironment(
    context: ProviderContext,
    input: {
      providerProjectId: string;
      name: string;
      sourceEnvironmentId?: string;
      ephemeral?: boolean;
    },
  ): Promise<ProviderResult<{ providerEnvironmentId: string; name: string }>> {
    try {
      const created = await createEnvironmentFrom(context.railway, {
        projectId: input.providerProjectId,
        name: input.name,
        ...(input.sourceEnvironmentId
          ? { sourceEnvironmentId: input.sourceEnvironmentId }
          : {}),
        ...(input.ephemeral !== undefined ? { ephemeral: input.ephemeral } : {}),
        /**
         * Creating an environment must not start a build nobody asked for. The
         * preview deploy is a separate, explicit action.
         */
        skipInitialDeploys: true,
      });
      return providerOk({
        providerEnvironmentId: created.id,
        name: created.name,
      });
    } catch (error) {
      return normalizeError(error);
    }
  },

  async deleteEnvironment(
    context: ProviderContext,
    providerEnvironmentId: string,
  ): Promise<ProviderResult<{ deleted: true }>> {
    try {
      const deleted = await deleteEnvironment(context.railway, providerEnvironmentId);
      if (!deleted) {
        return providerFailure(
          "PROVIDER_REJECTED",
          "Railway did not delete the environment.",
          502,
        );
      }
      return providerOk({ deleted: true });
    } catch (error) {
      return normalizeError(error);
    }
  },
};
