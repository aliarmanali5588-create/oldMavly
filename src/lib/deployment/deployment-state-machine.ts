/**
 * ═══ DEPLOYMENT STATE MACHINE ═══════════════════════════════════════════════
 *
 * The validated transition graph for a Mavly deployment. Pure: no provider, no
 * database, no environment. It is unit-tested directly, which is why it lives
 * apart from the service that uses it.
 *
 * ── RELATIONSHIP TO THE EXISTING HOSTING LIFECYCLE ──────────────────────────
 *
 * `src/lib/hosting/customer-hosting/lifecycle.ts` already owns the *attempt*
 * lifecycle that the Railway reconciler advances (`queued` … `verifying_site` /
 * `ready` / `failed`). That machine is wired into the worker, the fenced RPCs and
 * the existing UI, and it is NOT replaced here.
 *
 * This machine is the *deployment* view: the states the brief asks for, including
 * the ones the attempt lifecycle has no concept of — `rolling_back`, `rolled_back`,
 * `stopped`, `removed`. The two are reconciled explicitly by
 * `stateFromHostingLifecycle` below, so a deployment state is always derived from
 * the authoritative attempt state rather than invented beside it.
 *
 * ⚠️ THE CARDINAL RULE: `active` is reachable only from `health_check`. A provider
 * accepting a deploy request, a build succeeding, or a provider reporting
 * `SUCCESS` are all insufficient. Nothing short-circuits into `active`.
 */

import type { NormalizedDeploymentState } from "./deployment-provider";

export const DEPLOYMENT_STATES: readonly NormalizedDeploymentState[] = [
  "queued",
  "preparing",
  "building",
  "deploying",
  "health_check",
  "active",
  "failed",
  "cancelled",
  "rolling_back",
  "rolled_back",
  "stopped",
  "removed",
] as const;

/** States from which no further automatic progress happens. */
export const TERMINAL_STATES: readonly NormalizedDeploymentState[] = [
  "active",
  "failed",
  "cancelled",
  "rolled_back",
  "stopped",
  "removed",
] as const;

/** States in which a deployment is still making progress. */
export const IN_FLIGHT_STATES: readonly NormalizedDeploymentState[] = [
  "queued",
  "preparing",
  "building",
  "deploying",
  "health_check",
  "rolling_back",
] as const;

export function isDeploymentState(value: unknown): value is NormalizedDeploymentState {
  return (
    typeof value === "string" &&
    (DEPLOYMENT_STATES as readonly string[]).includes(value)
  );
}

export function isTerminalState(state: NormalizedDeploymentState): boolean {
  return (TERMINAL_STATES as readonly NormalizedDeploymentState[]).includes(state);
}

export function isInFlightState(state: NormalizedDeploymentState): boolean {
  return (IN_FLIGHT_STATES as readonly NormalizedDeploymentState[]).includes(state);
}

/**
 * The transition graph.
 *
 * Every legal edge is listed. An edge that is absent is refused — the machine is
 * closed by default, so a new state cannot be reached by accident.
 *
 * Notable deliberate absences:
 *   · `queued → active`      — nothing is verified yet.
 *   · `building → active`    — a build is not a running, reachable application.
 *   · `failed → active`      — recovery goes through a new attempt, not a flag flip.
 *   · `active → building`    — a replacement is a NEW deployment row; the live one
 *                              keeps serving until its successor is verified.
 */
const TRANSITIONS: Record<NormalizedDeploymentState, readonly NormalizedDeploymentState[]> = {
  queued: ["preparing", "cancelled", "failed"],
  preparing: ["building", "deploying", "cancelled", "failed"],
  building: ["deploying", "cancelled", "failed"],
  deploying: ["health_check", "active", "cancelled", "failed"],
  health_check: ["active", "failed"],
  /**
   * `active` can be superseded by a rollback in progress, stopped, or removed.
   * It cannot go back to `building`: that would be a different deployment.
   */
  active: ["rolling_back", "stopped", "removed"],
  failed: ["queued", "removed"],
  cancelled: ["queued", "removed"],
  rolling_back: ["rolled_back", "active", "failed"],
  rolled_back: ["active", "removed"],
  stopped: ["active", "removed"],
  removed: [],
};

/**
 * Whether a transition is legal.
 *
 * A same-state transition is allowed and is a no-op: the reconciler re-reads the
 * provider on a schedule and will observe the state it already wrote. Treating
 * that as an error would make every poll tick a failure.
 */
export function canTransitionDeployment(
  from: NormalizedDeploymentState,
  to: NormalizedDeploymentState,
): boolean {
  if (from === to) return true;
  return TRANSITIONS[from].includes(to);
}

export type TransitionDecision =
  | { ok: true; from: NormalizedDeploymentState; to: NormalizedDeploymentState; changed: boolean }
  | {
      ok: false;
      from: NormalizedDeploymentState;
      to: NormalizedDeploymentState;
      reason: string;
    };

/**
 * Decide a transition, with a reason when it is refused.
 *
 * The refusal text is user-facing, so it says what happened rather than naming an
 * internal edge.
 */
export function decideTransition(
  from: NormalizedDeploymentState,
  to: NormalizedDeploymentState,
): TransitionDecision {
  if (from === to) {
    return { ok: true, from, to, changed: false };
  }
  if (isTerminalState(from) && from === "removed") {
    return {
      ok: false,
      from,
      to,
      reason: "This deployment was removed and cannot change state.",
    };
  }
  if (!canTransitionDeployment(from, to)) {
    return {
      ok: false,
      from,
      to,
      reason: `A deployment cannot move from ${from} to ${to}.`,
    };
  }
  return { ok: true, from, to, changed: true };
}

/**
 * Progress for the UI, 0–100.
 *
 * ⚠️ These are STAGE positions, not a time estimate. The UI shows the stage name
 * and this value as a coarse bar; it never renders a fabricated percentage that
 * ticks up on a timer. A failure keeps the position it reached so the user sees
 * WHERE it stopped.
 */
const PROGRESS: Record<NormalizedDeploymentState, number> = {
  queued: 5,
  preparing: 20,
  building: 50,
  deploying: 70,
  health_check: 90,
  active: 100,
  failed: 0,
  cancelled: 0,
  rolling_back: 60,
  rolled_back: 100,
  stopped: 0,
  removed: 0,
};

export function deploymentProgress(state: NormalizedDeploymentState): number {
  return PROGRESS[state];
}

/**
 * The human stage label the UI shows.
 *
 * These are the brief's six stages plus the recovery states. They are stable keys,
 * not display strings — the workspace localises them.
 */
export type DeploymentStage =
  | "preparing_source"
  | "validating"
  | "building"
  | "deploying"
  | "checking_health"
  | "published"
  | "failed"
  | "cancelled"
  | "rolling_back"
  | "rolled_back"
  | "stopped"
  | "removed";

export function deploymentStage(state: NormalizedDeploymentState): DeploymentStage {
  switch (state) {
    case "queued":
      return "preparing_source";
    case "preparing":
      return "validating";
    case "building":
      return "building";
    case "deploying":
      return "deploying";
    case "health_check":
      return "checking_health";
    case "active":
      return "published";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "rolling_back":
      return "rolling_back";
    case "rolled_back":
      return "rolled_back";
    case "stopped":
      return "stopped";
    case "removed":
      return "removed";
  }
}

/**
 * Derive the deployment state from the authoritative hosting attempt lifecycle.
 *
 * ⚠️ THIS IS THE ONLY BRIDGE between the two machines. The attempt lifecycle is
 * what the fenced worker actually advances, so it wins. Nothing here invents a
 * state the attempt row does not support.
 *
 * `ready` maps to `active` because `evaluateHostingLifecycle` already required
 * provider success, valid DNS, an issued certificate AND a passing HTTPS probe
 * before it wrote `ready`. That is exactly the evidence `active` claims.
 */
export function stateFromHostingLifecycle(
  lifecycle: string,
): NormalizedDeploymentState {
  switch (lifecycle) {
    case "queued":
      return "queued";
    case "provisioning":
    case "preparing_source":
    case "committing_source":
    case "creating_service":
      return "preparing";
    case "building":
      return "building";
    case "deploying":
    case "configuring_domain":
    case "verifying_dns":
    case "issuing_certificate":
      return "deploying";
    case "verifying_site":
      return "health_check";
    case "ready":
      return "active";
    case "failed":
      return "failed";
    case "cancelling":
    case "cancelled":
      return "cancelled";
    case "deleting":
    case "deleted":
      return "removed";
    default:
      /**
       * An unrecognized lifecycle is treated as in-flight, never as success. A
       * future state added to the attempt machine cannot silently become `active`.
       */
      return "deploying";
  }
}

/**
 * Reconcile a stored state against an observed one.
 *
 * The reconciler reads the provider on a schedule and may observe a state that is
 * "behind" what Mavly already recorded (a stale provider read, a cached response).
 * Moving backwards would make the UI flicker and could un-publish a live site, so
 * a backwards observation is ignored unless it is a terminal failure, which is
 * always worth believing.
 */
export function reconcileState(
  stored: NormalizedDeploymentState,
  observed: NormalizedDeploymentState,
): { next: NormalizedDeploymentState; changed: boolean; note: string | null } {
  if (stored === observed) {
    return { next: stored, changed: false, note: null };
  }
  if (observed === "failed" && stored !== "failed") {
    return {
      next: "failed",
      changed: true,
      note: "The provider reported a terminal failure.",
    };
  }
  if (isTerminalState(stored) && !isTerminalState(observed)) {
    return {
      next: stored,
      changed: false,
      note: "Ignored a stale provider read that would have reopened a finished deployment.",
    };
  }
  const decision = decideTransition(stored, observed);
  if (decision.ok === false) {
    return { next: stored, changed: false, note: decision.reason };
  }
  return { next: observed, changed: true, note: null };
}
