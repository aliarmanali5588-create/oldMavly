/**
 * ═══ LIVE RUNTIME START BUDGET — PURE ════════════════════════════════════════
 *
 * The stale-start threshold is DERIVED, never a magic three minutes. A start is
 * made of four bounded phases, each with its own limit:
 *
 *   1. provider sandbox creation        `createTimeoutMs`
 *   2. dependency installation          `installTimeoutMs`
 *   3. dev-server start + readiness     `startupTimeoutMs`
 *   4. provider/network latency + DB    `RUNTIME_PROVIDER_LATENCY_ALLOWANCE_MS`
 *
 * plus a safety margin. The sum is the longest a legitimately running start may
 * go without recording progress. Another request may only abandon a start after
 * that window has elapsed AND a fresh read confirms the row did not move.
 *
 * ⚠️ A threshold shorter than the install+startup budgets is the original defect:
 * a slow-but-healthy `npm install` would be marked failed by a second request.
 * This module makes that impossible to express accidentally.
 */

export const RUNTIME_PROVIDER_LATENCY_ALLOWANCE_MS = 15_000;
export const RUNTIME_START_SAFETY_MARGIN_MS = 20_000;

export interface RuntimeStartBudgetInput {
  createTimeoutMs: number;
  installTimeoutMs: number;
  startupTimeoutMs: number;
  providerLatencyAllowanceMs?: number;
  safetyMarginMs?: number;
}

/** The longest a start may run without a recorded heartbeat. */
export function runtimeStartBudgetMs(input: RuntimeStartBudgetInput): number {
  const create = Math.max(0, finite(input.createTimeoutMs));
  const install = Math.max(0, finite(input.installTimeoutMs));
  const startup = Math.max(0, finite(input.startupTimeoutMs));
  const latency = Math.max(
    0,
    finite(input.providerLatencyAllowanceMs ?? RUNTIME_PROVIDER_LATENCY_ALLOWANCE_MS),
  );
  const margin = Math.max(0, finite(input.safetyMarginMs ?? RUNTIME_START_SAFETY_MARGIN_MS));
  return create + install + startup + latency + margin;
}

/**
 * True only when the recorded heartbeat is older than the whole start budget.
 * A missing/invalid timestamp is NEVER stale: the safer answer is to wait for
 * the durable sweep instead of destroying a possibly healthy sandbox.
 */
export function isStaleStart(
  updatedAt: string | null | undefined,
  nowMs: number,
  budgetMs: number,
): boolean {
  if (!updatedAt) return false;
  const updated = Date.parse(updatedAt);
  if (!Number.isFinite(updated)) return false;
  if (!Number.isFinite(nowMs) || !Number.isFinite(budgetMs) || budgetMs <= 0) return false;
  return nowMs - updated >= budgetMs;
}

/**
 * A sandbox whose lifetime cannot contain every bounded phase is an impossible
 * configuration. It is refused before a provider call instead of expiring in
 * the middle of a legitimate install.
 */
export function runtimeLifetimeBudgetIsValid(input: {
  maxLifetimeSeconds: number;
  createTimeoutMs: number;
  installTimeoutMs: number;
  startupTimeoutMs: number;
  safetyMarginMs?: number;
}): boolean {
  const lifetimeMs = Math.max(0, finite(input.maxLifetimeSeconds)) * 1000;
  const required =
    Math.max(0, finite(input.createTimeoutMs)) +
    Math.max(0, finite(input.installTimeoutMs)) +
    Math.max(0, finite(input.startupTimeoutMs)) +
    Math.max(0, finite(input.safetyMarginMs ?? RUNTIME_START_SAFETY_MARGIN_MS));
  return lifetimeMs >= required;
}

/** Seconds form used by the durable stale-row sweep. */
export function runtimeStartBudgetSeconds(input: RuntimeStartBudgetInput): number {
  return Math.ceil(runtimeStartBudgetMs(input) / 1000);
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
