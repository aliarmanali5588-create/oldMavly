/**
 * ═══ DEPLOYMENT SERVICE ═════════════════════════════════════════════════════
 *
 * The single entry point the deployment API calls. It composes the provider
 * abstraction, the state machine, validation, logs, history and health — and
 * delegates every mutating publish/rollback to the EXISTING fenced pipeline.
 *
 * ── THE DIVISION OF LABOUR, STATED ONCE ─────────────────────────────────────
 *
 *   publishRailwayProject   owns publishing. Immutable commit, deterministic
 *                           names, durable attempt, Cloudflare hostname.
 *   rollbackRailwayProject  owns rollback. Attempt admission, stale-evidence
 *                           rules, provider rollback.
 *   this service            owns the *deployment view*: normalized state, logs,
 *                           history, health, eligibility, environments, and the
 *                           distinct redeploy/restart/cancel/stop operations that
 *                           the pipeline never had.
 *
 * ⚠️ THIS SERVICE NEVER CREATES A RAILWAY SERVICE OR DEPLOYS SOURCE ITSELF. Doing so
 * would be the second deployment engine the brief forbids. The only provider
 * mutations it makes are the ones the pipeline does not own: redeploy, restart,
 * cancel, stop, and environment create/delete.
 *
 * ── OWNERSHIP IS PROVEN ABOVE THIS LAYER ────────────────────────────────────
 *
 * Every function takes a `projectId` that the route has ALREADY proven belongs to
 * the caller. Provider identifiers are read from the stored deployment row, never
 * from a request body — a client cannot name a Railway deployment id.
 */

import type { RailwayConfig } from "@/lib/hosting/railway/config";
import { readRailwayConfig } from "@/lib/hosting/railway/config";
import {
  getRailwayDeploymentStatus,
  publishRailwayProject,
  rollbackRailwayProject,
  isRailwayProjectRow,
  type CustomerHostingResult,
} from "@/lib/hosting/customer-hosting/service";
import { getDeploymentRow, isDeploymentStoreFailure, type DeploymentRow } from "@/lib/deployments/store";
import { listHostingAttempts, isHostingStoreFailure } from "@/lib/hosting/customer-hosting/store";
import type { DeploymentStatus, DeploymentAttemptView } from "@/lib/vcaas-types";

import { readDeploymentConfig, type DeploymentEnvironmentType } from "./deployment-config";
import {
  isProviderFailure,
  type DeploymentProvider,
  type NormalizedDeploymentState,
} from "./deployment-provider";
import { railwayDeploymentProvider } from "./railway-deployment-provider";
import { deploymentErrorResponse, type DeploymentErrorResponse } from "./deployment-errors";
import { buildHistoryPage, type DeploymentHistoryPage, type DeploymentHistoryQuery } from "./deployment-history";
import { availableOperations, checkRollbackEligibility, type OperationAvailability } from "./deployment-rollback";
import { probeDeploymentHealth, type HealthCheckResult } from "./deployment-health";
import { toDeploymentDomains, type DeploymentDomain } from "./deployment-domains";
import { stateFromHostingLifecycle } from "./deployment-state-machine";

/** The provider this deployment uses. Railway is the only implemented one. */
export function deploymentProvider(): DeploymentProvider {
  return railwayDeploymentProvider;
}

/**
 * Resolve the provider context, or the exact reason it is unavailable.
 *
 * A caller must never receive a provider object with a null token — the adapter
 * would fail later with a confusing error instead of a clear one now.
 */
export function providerContext():
  | { ok: true; railway: RailwayConfig }
  | (DeploymentErrorResponse & { ok: false }) {
  const railway = readRailwayConfig();
  if (!railway.enabled || railway.problem !== null) {
    return deploymentErrorResponse(503, "PROVIDER_NOT_CONFIGURED", {
      message:
        railway.problem === "disabled"
          ? "Railway customer publishing is not enabled on this deployment."
          : "Railway customer publishing is missing its server-only configuration.",
    });
  }
  return { ok: true, railway };
}

/** The stored deployment row, or a truthful refusal. */
async function readRow(
  projectId: string,
): Promise<{ ok: true; row: DeploymentRow } | DeploymentErrorResponse> {
  const result = await getDeploymentRow(projectId);
  if (isDeploymentStoreFailure(result)) {
    return deploymentErrorResponse(500, "UNKNOWN", {
      message: "Could not read this project's deployment.",
    });
  }
  if (!result.data) {
    return deploymentErrorResponse(404, "DEPLOYMENT_NOT_FOUND", {
      message: "This project has not been deployed yet.",
    });
  }
  return { ok: true, row: result.data };
}

/** The project's attempt history, bounded by the store. */
async function readAttempts(
  projectId: string,
): Promise<{ ok: true; attempts: DeploymentAttemptView[] } | DeploymentErrorResponse> {
  const result = await listHostingAttempts(projectId, 50);
  if (isHostingStoreFailure(result)) {
    return deploymentErrorResponse(500, "UNKNOWN", {
      message: "Could not read this project's deployment history.",
    });
  }
  return {
    ok: true,
    attempts: result.data.map((attempt) => ({
      id: attempt.id,
      lifecycle: attempt.lifecycle,
      attempt: attempt.attempt,
      sourceCommitSha: attempt.sourceCommitSha,
      startedAt: attempt.startedAt,
      finishedAt: attempt.finishedAt,
      errorCode: attempt.errorCode,
      errorSummary: attempt.errorSummary,
      dnsStatus: attempt.dnsStatus,
      certificateStatus: attempt.certificateStatus,
    })),
  };
}

// ── The deployment view ─────────────────────────────────────────────────────

export interface DeploymentView {
  projectId: string;
  provider: string;
  /** Mavly's deployment state, derived from the authoritative attempt lifecycle. */
  state: NormalizedDeploymentState;
  /** The provider's raw status, for diagnostics only. */
  providerStatus: string | null;
  /** The coarse wire status the existing UI already reads. */
  wireStatus: string | null;
  /** The durable hosting lifecycle phase, when known. */
  phase: string | null;
  environment: DeploymentEnvironmentType;
  /** The public URL this project serves, when it is live. */
  url: string | null;
  /** The last known good URL while a replacement is in flight or failed. */
  previousUrl: string | null;
  /** Provider deployment id. Never accepted from a client. */
  deploymentId: string | null;
  /** The previous provider deployment a rollback would restore. */
  previousDeploymentId: string | null;
  sourceRevision: string | null;
  domains: DeploymentDomain[];
  /** Which of rollback / redeploy / restart are possible right now. */
  operations: OperationAvailability[];
  /** Whether a new publish may start, and why not when it may not. */
  canPublish: boolean;
  publishBlockedReason: string | null;
  /** The most recent failure, when the current state is failed. */
  failure: { code: string | null; summary: string | null } | null;
  updatedAt: string;
}

/**
 * Build the deployment view for one project.
 *
 * This is a READ. It performs no provider mutation and never promotes a state: the
 * authoritative state comes from the attempt row, which only the fenced worker
 * advances.
 */
export async function getDeploymentView(
  projectId: string,
): Promise<{ ok: true; data: DeploymentView } | DeploymentErrorResponse> {
  const read = await readRow(projectId);
  if (read.ok === false) return read;
  const row = read.row;

  const attempts = await readAttempts(projectId);
  const attemptList = attempts.ok ? attempts.attempts : [];
  const latest = attemptList[0] ?? null;

  /**
   * ⚠️ THE ATTEMPT ROW WINS. `row.status` is the latest publish attempt's coarse
   * outcome; the attempt lifecycle is what the worker actually advanced. When both
   * exist, the attempt is the more precise and more recent answer.
   */
  const state: NormalizedDeploymentState = latest
    ? stateFromHostingLifecycle(latest.lifecycle)
    : row.status === "ready"
      ? "active"
      : row.status === "error"
        ? "failed"
        : row.status === "unpublished" || row.status === "unpublishing"
          ? "removed"
          : "queued";

  const status = await getRailwayDeploymentStatus(projectId);
  const wire: DeploymentStatus | null =
    status && status.ok === true ? status.data : null;

  const domains = toDeploymentDomains(wire?.domains ?? [], null);

  const operations = availableOperations({
    state,
    canRollback: wire?.canRollback ?? null,
    canRedeploy: null,
    hasRollbackTarget: Boolean(row.railway_previous_deployment_id),
  });

  const inFlight = ["queued", "preparing", "building", "deploying", "health_check", "rolling_back"].includes(
    state,
  );

  return {
    ok: true,
    data: {
      projectId,
      provider: row.provider,
      state,
      providerStatus: null,
      wireStatus: wire?.status ?? null,
      phase: wire?.phase ?? null,
      environment: "production",
      url: wire?.liveUrl ?? (state === "active" ? row.url : null),
      previousUrl: wire?.previousLiveUrl ?? null,
      deploymentId: row.railway_deployment_id ?? null,
      previousDeploymentId: row.railway_previous_deployment_id ?? null,
      sourceRevision: row.source_commit_sha ?? null,
      domains,
      operations,
      canPublish: !inFlight,
      publishBlockedReason: inFlight
        ? "A deployment is already running for this project."
        : null,
      failure:
        state === "failed"
          ? {
              code: latest?.errorCode ?? row.error_code ?? null,
              summary: latest?.errorSummary ?? row.error_message ?? null,
            }
          : null,
      updatedAt: row.updated_at,
    },
  };
}

// ── Publish (delegates to the existing pipeline) ─────────────────────────────

/**
 * Start a publish.
 *
 * ⚠️ DELEGATION, NOT REIMPLEMENTATION. `publishRailwayProject` owns the immutable
 * commit, the deterministic provider names, the durable attempt row and the
 * Cloudflare hostname. This function adds no provider behaviour; it only refuses
 * early when the deployment surface is disabled.
 *
 * The result is the same `DeploymentStatus` the existing UI already consumes, so a
 * caller can use either route interchangeably during rollout.
 */
export async function startDeployment(input: {
  userId: string;
  projectId: string;
}): Promise<CustomerHostingResult<DeploymentStatus> | DeploymentErrorResponse> {
  const config = readDeploymentConfig();
  if (!config.unifiedApiEnabled) {
    return deploymentErrorResponse(503, "CAPABILITY_UNSUPPORTED", {
      message: "The unified deployment API is not enabled on this deployment.",
    });
  }
  return publishRailwayProject(input.userId, input.projectId);
}

/**
 * Roll back to the previous deployment.
 *
 * Delegates to `rollbackRailwayProject`, which owns attempt admission and the
 * stale-evidence rules. The eligibility pre-check here exists so an ineligible
 * target produces a clear refusal BEFORE an attempt row is opened.
 */
export async function startRollback(
  projectId: string,
): Promise<CustomerHostingResult<DeploymentStatus> | DeploymentErrorResponse> {
  const read = await readRow(projectId);
  if (read.ok === false) return read;
  const row = read.row;

  if (!row.railway_previous_deployment_id) {
    return deploymentErrorResponse(409, "NO_ROLLBACK_TARGET", {
      message: "There is no previous deployment to roll back to.",
    });
  }

  const context = providerContext();
  if (context.ok === false) return context;

  /**
   * Ask the provider whether the target is still restorable. Railway retains a
   * bounded number of images, so a deployment in Mavly's history may be gone.
   */
  const result = await checkRollbackEligibility({
    provider: deploymentProvider(),
    railway: context.railway,
    targetProviderDeploymentId: row.railway_previous_deployment_id,
    currentProviderDeploymentId: row.railway_deployment_id ?? null,
  });

  /**
   * Only a DEFINITIVE ineligibility blocks the rollback. A provider read failure
   * returns an error envelope, and the pipeline is allowed to proceed: it makes its
   * own provider call and reports the real outcome. Refusing here on a transient
   * read error would block a rollback that would have worked.
   */
  if (result.ok === true && result.data.eligible === false) {
    return deploymentErrorResponse(409, "ROLLBACK_NOT_ELIGIBLE", {
      message: result.data.reason ?? "That deployment can no longer be rolled back to.",
    });
  }

  return rollbackRailwayProject(projectId);
}

// ── Redeploy / restart / cancel / stop (new operations) ─────────────────────

export interface DeploymentControlResult {
  operation: "redeploy" | "restart" | "cancel" | "stop";
  accepted: true;
  /** The provider deployment the operation acted on. */
  deploymentId: string;
  /** For redeploy: the NEW provider deployment id that must be tracked. */
  newDeploymentId?: string;
  /** What the user should expect next. */
  note: string;
}

/**
 * Redeploy: rebuild the same source.
 *
 * ⚠️ NOT A ROLLBACK. The build runs again and can fail where the original succeeded.
 * The provider returns a NEW deployment id, which is returned to the caller so it
 * can be tracked — continuing to poll the old id would report a stale state.
 */
export async function redeployDeployment(
  projectId: string,
): Promise<{ ok: true; data: DeploymentControlResult } | DeploymentErrorResponse> {
  const config = readDeploymentConfig();
  if (!config.controlsEnabled) {
    return deploymentErrorResponse(503, "CAPABILITY_UNSUPPORTED", {
      message: "Deployment controls are not enabled on this deployment.",
    });
  }

  const read = await readRow(projectId);
  if (read.ok === false) return read;
  const row = read.row;

  if (!row.railway_deployment_id) {
    return deploymentErrorResponse(409, "INVALID_STATE", {
      message: "This project has no deployment to redeploy.",
    });
  }

  const context = providerContext();
  if (context.ok === false) return context;

  const result = await deploymentProvider().redeploy(
    { railway: context.railway },
    row.railway_deployment_id,
  );
  if (isProviderFailure(result)) {
    return deploymentErrorResponse(result.status, result.code, { message: result.message });
  }

  return {
    ok: true,
    data: {
      operation: "redeploy",
      accepted: true,
      deploymentId: row.railway_deployment_id,
      newDeploymentId: result.data.providerDeploymentId,
      note: "Railway is rebuilding this deployment's source. The build runs again, so it can fail where the original succeeded.",
    },
  };
}

/**
 * Restart: reuse the current image.
 *
 * ⚠️ NOT A REDEPLOY. No build runs. This fixes a crashed process, not a broken build.
 */
export async function restartDeployment(
  projectId: string,
): Promise<{ ok: true; data: DeploymentControlResult } | DeploymentErrorResponse> {
  const config = readDeploymentConfig();
  if (!config.controlsEnabled) {
    return deploymentErrorResponse(503, "CAPABILITY_UNSUPPORTED", {
      message: "Deployment controls are not enabled on this deployment.",
    });
  }

  const read = await readRow(projectId);
  if (read.ok === false) return read;
  const row = read.row;

  if (!row.railway_deployment_id) {
    return deploymentErrorResponse(409, "INVALID_STATE", {
      message: "This project has no deployment to restart.",
    });
  }

  const context = providerContext();
  if (context.ok === false) return context;

  const result = await deploymentProvider().restart(
    { railway: context.railway },
    row.railway_deployment_id,
  );
  if (isProviderFailure(result)) {
    return deploymentErrorResponse(result.status, result.code, { message: result.message });
  }

  return {
    ok: true,
    data: {
      operation: "restart",
      accepted: true,
      deploymentId: row.railway_deployment_id,
      note: "Railway is restarting the running image without rebuilding. This fixes a crashed process, not a broken build.",
    },
  };
}

/**
 * Cancel a queued or building deployment.
 *
 * ⚠️ A CANCEL IS NOT A TAKEDOWN. It stops a deployment that has not finished. If the
 * deployment already succeeded, Railway refuses and this reports that refusal rather
 * than claiming the site went down.
 */
export async function cancelDeployment(
  projectId: string,
): Promise<{ ok: true; data: DeploymentControlResult } | DeploymentErrorResponse> {
  const config = readDeploymentConfig();
  if (!config.controlsEnabled) {
    return deploymentErrorResponse(503, "CAPABILITY_UNSUPPORTED", {
      message: "Deployment controls are not enabled on this deployment.",
    });
  }

  const read = await readRow(projectId);
  if (read.ok === false) return read;
  const row = read.row;

  if (!row.railway_deployment_id) {
    return deploymentErrorResponse(409, "INVALID_STATE", {
      message: "This project has no deployment to cancel.",
    });
  }

  const context = providerContext();
  if (context.ok === false) return context;

  const result = await deploymentProvider().cancel(
    { railway: context.railway },
    row.railway_deployment_id,
  );
  if (isProviderFailure(result)) {
    return deploymentErrorResponse(result.status, result.code, { message: result.message });
  }

  return {
    ok: true,
    data: {
      operation: "cancel",
      accepted: true,
      deploymentId: row.railway_deployment_id,
      note: "Railway accepted the cancellation. The previous live deployment is unaffected.",
    },
  };
}

/**
 * Stop a running deployment.
 *
 * The image and the deployment record survive; the service stops serving. Distinct
 * from unpublish, which detaches the public hostname.
 */
export async function stopDeployment(
  projectId: string,
): Promise<{ ok: true; data: DeploymentControlResult } | DeploymentErrorResponse> {
  const config = readDeploymentConfig();
  if (!config.controlsEnabled) {
    return deploymentErrorResponse(503, "CAPABILITY_UNSUPPORTED", {
      message: "Deployment controls are not enabled on this deployment.",
    });
  }

  const read = await readRow(projectId);
  if (read.ok === false) return read;
  const row = read.row;

  if (!row.railway_deployment_id) {
    return deploymentErrorResponse(409, "INVALID_STATE", {
      message: "This project has no deployment to stop.",
    });
  }

  const context = providerContext();
  if (context.ok === false) return context;

  const result = await deploymentProvider().stop(
    { railway: context.railway },
    row.railway_deployment_id,
  );
  if (isProviderFailure(result)) {
    return deploymentErrorResponse(result.status, result.code, { message: result.message });
  }

  return {
    ok: true,
    data: {
      operation: "stop",
      accepted: true,
      deploymentId: row.railway_deployment_id,
      note: "Railway stopped the service. The deployment and its image are preserved.",
    },
  };
}

// ── History ─────────────────────────────────────────────────────────────────

/**
 * Paginated deployment history.
 *
 * Reads Mavly's own attempt rows, which survive provider artifact removal. The
 * provider is not consulted, so history works during a Railway outage.
 */
export async function getDeploymentHistory(
  projectId: string,
  query: DeploymentHistoryQuery,
): Promise<{ ok: true; data: DeploymentHistoryPage } | DeploymentErrorResponse> {
  const read = await readRow(projectId);
  if (read.ok === false) return read;

  const attempts = await readAttempts(projectId);
  if (attempts.ok === false) return attempts;

  return {
    ok: true,
    data: buildHistoryPage(attempts.attempts, query, {
      environment: "production",
      provider: read.row.provider,
      deploymentUrl: read.row.url,
    }),
  };
}

// ── Health ──────────────────────────────────────────────────────────────────

/**
 * Verify the live application's health.
 *
 * ⚠️ THIS IS A PROBE, NOT A STATE WRITE. It reports what it observed. It does not
 * promote the deployment to `active` — only the fenced worker's attempt write can
 * do that, because a probe from an owner request must not mutate deployment state.
 */
export async function checkDeploymentHealth(
  projectId: string,
): Promise<{ ok: true; data: HealthCheckResult } | DeploymentErrorResponse> {
  const read = await readRow(projectId);
  if (read.ok === false) return read;

  const hostname = read.row.mavly_hostname;
  if (!hostname) {
    return deploymentErrorResponse(409, "INVALID_STATE", {
      message: "This project has no public hostname to check.",
    });
  }

  return { ok: true, data: await probeDeploymentHealth({ hostname }) };
}

// ── Capabilities ────────────────────────────────────────────────────────────

/**
 * What this provider can do, for the UI to render truthfully.
 *
 * Exposed so the deployment screen disables a control with a reason instead of
 * offering a button that fails.
 */
export function deploymentCapabilities() {
  return deploymentProvider().capabilities;
}

/** True when this project's deployment is owned by the Railway contract. */
export async function usesRailwayProvider(projectId: string): Promise<boolean> {
  return isRailwayProjectRow(projectId);
}
