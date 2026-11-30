/**
 * ═══ RUNTIME STATE MACHINE (PURE) ═══════════════════════════════════════════
 *
 * `healthy` is never reachable from an accepted deployment response. It requires
 * a provider `SUCCESS` deployment AND a successful health probe. Invalid
 * transitions are refused rather than coerced, so an owner-visible status cannot
 * silently jump from `failed` to `healthy`.
 */

import { RUNTIME_STATUSES, type RuntimeStatus } from "./types";

const TRANSITIONS: Readonly<Record<RuntimeStatus, readonly RuntimeStatus[]>> = {
  not_created: ["provisioning", "deploying", "failed"],
  provisioning: ["building", "deploying", "starting", "failed", "unhealthy"],
  building: ["deploying", "starting", "failed", "unhealthy", "stopped"],
  deploying: ["starting", "healthy", "unhealthy", "failed", "stopped"],
  starting: ["healthy", "unhealthy", "failed", "stopped"],
  healthy: ["unhealthy", "deploying", "stopped", "failed", "deleting"],
  unhealthy: ["deploying", "starting", "healthy", "failed", "stopped", "deleting"],
  stopped: ["deploying", "starting", "healthy", "failed", "deleting"],
  failed: ["deploying", "provisioning", "stopped", "deleting"],
  deleting: ["stopped", "failed"],
};

export function isRuntimeStatus(value: unknown): value is RuntimeStatus {
  return typeof value === "string" && (RUNTIME_STATUSES as readonly string[]).includes(value);
}

export function canTransition(from: RuntimeStatus, to: RuntimeStatus): boolean {
  if (from === to) return true;
  return TRANSITIONS[from]?.includes(to) ?? false;
}

export function assertTransition(from: RuntimeStatus, to: RuntimeStatus): void {
  if (!canTransition(from, to)) {
    throw new Error(`RUNTIME_TRANSITION_INVALID:${from}->${to}`);
  }
}

/**
 * Project the durable hosting/deployment facts onto a runtime status. Provider
 * `SUCCESS` is not healthy: a successful deployment can still fail its health
 * probe or be waiting for a public hostname.
 */
export function projectRuntimeStatus(input: {
  stored: RuntimeStatus | null;
  deploymentProvider: string | null;
  deploymentStatus: string | null;
  healthStatus: string | null;
}): RuntimeStatus {
  const provider = (input.deploymentProvider ?? "").toLowerCase();
  if (provider !== "railway") return input.stored ?? "not_created";

  const deployment = (input.deploymentStatus ?? "").toLowerCase();
  if (!deployment) return input.stored ?? "not_created";

  if (["failed", "crashed", "removed", "skipped"].includes(deployment)) return "failed";
  if (["queued", "waiting", "initializing"].includes(deployment)) {
    return input.stored === "healthy" ? "deploying" : "deploying";
  }
  if (["building", "deploying", "deploy"].includes(deployment)) return "deploying";

  if (deployment === "success") {
    if (input.healthStatus === "healthy") return "healthy";
    if (input.healthStatus === "unhealthy") return "unhealthy";
    return "starting";
  }

  return input.stored ?? "deploying";
}

/** A status an owner may see while no provider row exists yet. */
export function initialRuntimeStatus(): RuntimeStatus {
  return "not_created";
}
