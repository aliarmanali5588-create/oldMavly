/**
 * ═══ DEPLOYMENT ROLLBACK ELIGIBILITY ════════════════════════════════════════
 *
 * Decides whether a specific historical deployment can actually be restored.
 *
 * ── THE MISTAKE THIS MODULE PREVENTS ────────────────────────────────────────
 *
 * Mavly's history lists every attempt it ever made. Railway retains a bounded
 * number of previous images. Those two sets are NOT the same, and the difference is
 * invisible until a user clicks Rollback and gets a provider error.
 *
 * So eligibility is never inferred from "it is in our history". It comes from the
 * provider's own `canRollback` flag on that exact deployment, and the answer is
 * cached on the attempt row so the UI can grey out an ineligible target before the
 * user clicks it.
 *
 * ── THE THREE OPERATIONS ARE NOT INTERCHANGEABLE ────────────────────────────
 *
 *   rollback  restores an OLDER image. No build. Requires provider eligibility.
 *   redeploy  rebuilds the SAME source. Runs the build again; can fail anew.
 *   restart   reuses the CURRENT image. No build. Cannot fix a build failure.
 *
 * Presenting them as one "retry" button is how a user rebuilds a broken source
 * when they meant to restore a working one.
 */

import type { RailwayConfig } from "@/lib/hosting/railway/config";
import {
  isProviderFailure,
  type DeploymentProvider,
  type NormalizedDeployment,
} from "./deployment-provider";
import { deploymentErrorResponse, type DeploymentErrorResponse } from "./deployment-errors";

export type DeploymentOperation = "rollback" | "redeploy" | "restart";

export interface RollbackCandidate {
  deploymentId: string;
  providerDeploymentId: string;
  createdAt: string | null;
  state: string;
  /** Provider's own answer. `null` = not yet asked. */
  canRollback: boolean | null;
  /** Why it cannot be rolled back, when it cannot. */
  reason: string | null;
}

export interface RollbackEligibility {
  eligible: boolean;
  /** The deployment that would be restored. */
  targetDeploymentId: string | null;
  /** The deployment currently serving, which a rollback would replace. */
  currentDeploymentId: string | null;
  /** Populated when `eligible` is false. */
  reason: string | null;
  /** True when eligibility was read from the provider rather than assumed. */
  providerVerified: boolean;
}

/**
 * Ask the provider whether one deployment can be rolled back to.
 *
 * ⚠️ `canRollback === null` is NOT `false`. It means the provider did not answer,
 * and the caller must not present the target as eligible on that basis.
 */
export async function checkRollbackEligibility(input: {
  provider: DeploymentProvider;
  railway: RailwayConfig;
  targetProviderDeploymentId: string;
  currentProviderDeploymentId: string | null;
}): Promise<{ ok: true; data: RollbackEligibility } | DeploymentErrorResponse> {
  const capability = input.provider.capabilities.rollback;
  if (capability.state === "unsupported") {
    return deploymentErrorResponse(503, "CAPABILITY_UNSUPPORTED", {
      message:
        capability.reason ?? "This hosting provider does not support rollback.",
    });
  }

  const result = await input.provider.getDeployment(
    { railway: input.railway },
    input.targetProviderDeploymentId,
  );

  if (isProviderFailure(result)) {
    /**
     * A provider read failure is reported as such. It does NOT become "not
     * eligible" — that would tell the user the deployment is gone when it may be
     * perfectly fine and Railway is merely unreachable.
     */
    return deploymentErrorResponse(result.status, result.code, {
      message: result.message,
    });
  }

  const target: NormalizedDeployment = result.data;

  if (target.canRollback === null) {
    return {
      ok: true,
      data: {
        eligible: false,
        targetDeploymentId: target.providerDeploymentId,
        currentDeploymentId: input.currentProviderDeploymentId,
        reason:
          "Railway did not report rollback eligibility for that deployment, so it cannot be offered as a rollback target.",
        providerVerified: false,
      },
    };
  }

  if (target.canRollback === false) {
    return {
      ok: true,
      data: {
        eligible: false,
        targetDeploymentId: target.providerDeploymentId,
        currentDeploymentId: input.currentProviderDeploymentId,
        reason:
          "Railway no longer retains the image for that deployment. Railway keeps a limited number of previous images, so older deployments expire.",
        providerVerified: true,
      },
    };
  }

  return {
    ok: true,
    data: {
      eligible: true,
      targetDeploymentId: target.providerDeploymentId,
      currentDeploymentId: input.currentProviderDeploymentId,
      reason: null,
      providerVerified: true,
    },
  };
}

/**
 * Which operations are possible for one deployment right now.
 *
 * This is what the UI renders as buttons. Every `false` carries a reason, so a
 * disabled control can explain itself instead of being a mystery.
 */
export interface OperationAvailability {
  operation: DeploymentOperation;
  available: boolean;
  reason: string | null;
}

export function availableOperations(input: {
  state: string;
  canRollback: boolean | null;
  canRedeploy: boolean | null;
  /** A rollback target exists in Mavly's history. */
  hasRollbackTarget: boolean;
}): OperationAvailability[] {
  const inFlight = ["queued", "preparing", "building", "deploying", "health_check", "rolling_back"].includes(
    input.state,
  );

  const rollback: OperationAvailability = (() => {
    if (inFlight) {
      return {
        operation: "rollback",
        available: false,
        reason: "Wait for the current deployment to finish before rolling back.",
      };
    }
    if (!input.hasRollbackTarget) {
      return {
        operation: "rollback",
        available: false,
        reason: "There is no previous deployment to roll back to.",
      };
    }
    if (input.canRollback === false) {
      return {
        operation: "rollback",
        available: false,
        reason: "Railway no longer retains the image for the previous deployment.",
      };
    }
    if (input.canRollback === null) {
      return {
        operation: "rollback",
        available: false,
        reason: "Rollback eligibility has not been confirmed by Railway yet.",
      };
    }
    return { operation: "rollback", available: true, reason: null };
  })();

  const redeploy: OperationAvailability = (() => {
    if (inFlight) {
      return {
        operation: "redeploy",
        available: false,
        reason: "Wait for the current deployment to finish before redeploying.",
      };
    }
    if (input.canRedeploy === false) {
      return {
        operation: "redeploy",
        available: false,
        reason: "Railway will not redeploy this deployment.",
      };
    }
    return { operation: "redeploy", available: true, reason: null };
  })();

  const restart: OperationAvailability = (() => {
    if (inFlight) {
      return {
        operation: "restart",
        available: false,
        reason: "Wait for the current deployment to finish before restarting.",
      };
    }
    if (input.state !== "active" && input.state !== "stopped") {
      return {
        operation: "restart",
        available: false,
        reason: "Only a deployment that is running or stopped can be restarted.",
      };
    }
    return { operation: "restart", available: true, reason: null };
  })();

  return [rollback, redeploy, restart];
}

/**
 * The user-facing difference between the three operations.
 *
 * Returned by the API so the UI never has to hard-code the explanation, and so the
 * wording stays in one place.
 */
export function operationExplanation(operation: DeploymentOperation): string {
  switch (operation) {
    case "rollback":
      return "Restores a previous deployment's image. Nothing is rebuilt, so it cannot introduce a new build failure — but Railway must still retain that image.";
    case "redeploy":
      return "Rebuilds this deployment's source and deploys the result. The build runs again, so it can fail where the original succeeded.";
    case "restart":
      return "Restarts the currently deployed image without rebuilding. This fixes a crashed process, not a broken build.";
  }
}
