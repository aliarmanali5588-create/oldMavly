/**
 * ═══ LIVE RUNTIME — BOUNDED AUTOMATIC RECOVERY ══════════════════════════════
 *
 * The live preview is provisioned by Mavly, not by the user, so a failed start
 * must not become a dead end the user has to fix by hand. It also must never
 * become an infinite loop that burns provider quota.
 *
 * This module is PURE: it reads a terminal durable row and decides whether one
 * more automatic attempt is justified. It performs no I/O, holds no provider
 * knowledge and cannot start anything by itself.
 *
 * ⚠️ A RETRY RE-RUNS THE SAME SOURCE. It can recover an expired provider
 * sandbox, a transient install/network failure or a provider capacity blip. It
 * can NEVER repair wrong generated code, because nothing about the code changes
 * between attempts — that is why two identical failures stop the loop instead
 * of spending a third sandbox on a deterministic error.
 *
 * ⚠️ THE BUDGET IS PER SOURCE STATE. A new generation changes `sourceHash`, so
 * a genuinely repaired project starts with a fresh budget; an unchanged project
 * that keeps failing does not.
 */

import type { RuntimeSandboxRecord, RuntimeSandboxState } from "./types";

/** Automatic attempts allowed for one source state, excluding the first one. */
export const MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS = 3;
/** Two failures with the same code and the same first error line is a pattern. */
export const MAX_IDENTICAL_RUNTIME_FAILURES = 2;

/** Delay before attempt N (index = attempts already spent). */
const RETRY_BACKOFF_MS: readonly number[] = [0, 5_000, 30_000, 120_000];

/** Scheduling pressure is not a code defect; wait instead of spending budget. */
const SCHEDULING_FAILURE_CODES: readonly string[] = [
  "RUNTIME_SANDBOX_QUOTA",
  "RUNTIME_SANDBOX_RATE_LIMITED",
  "RUNTIME_PLATFORM_CAPACITY",
  "PROVIDER_RATE_LIMITED",
  "RUNTIME_CLEANUP_PENDING",
  "RUNTIME_SANDBOX_BUSY",
];

export interface RuntimeRecoveryState {
  /** Automatic attempts already spent on `sourceHash`. */
  attempts: number;
  /** The source state those attempts belong to. */
  sourceHash: string | null;
  /** Last observed failure signature (`code|first line`). */
  fingerprint: string | null;
  /** How many times that exact signature has been observed in a row. */
  repeatedFailures: number;
  lastFailureAt: string | null;
}

export type RuntimeRecoveryAction = "start" | "wait" | "exhausted";

export type RuntimeRecoveryReason =
  | "first_start"
  | "expired"
  | "stopped"
  | "failed_retry"
  | "backoff"
  | "scheduling_pressure"
  | "attempts_exhausted"
  | "identical_failure_repeated";

export interface RuntimeRecoveryDecision {
  action: RuntimeRecoveryAction;
  reason: RuntimeRecoveryReason;
  /** Attempts already spent BEFORE this decision. */
  attempts: number;
  maxAttempts: number;
  /** Milliseconds until the next attempt may run; `null` when not waiting. */
  retryAfterMs: number | null;
  /** Plain-language, provider-free explanation safe for the workspace. */
  message: string | null;
  /**
   * The budget carried INTO the next attempt. Its fingerprint/repetition count
   * describe the last OBSERVED failure; `stateAfterRuntimeAttempt` folds the
   * result of the attempt into it.
   */
  next: RuntimeRecoveryState;
}

export const EMPTY_RUNTIME_RECOVERY_STATE: RuntimeRecoveryState = {
  attempts: 0,
  sourceHash: null,
  fingerprint: null,
  repeatedFailures: 0,
  lastFailureAt: null,
};

function boundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function boundedCount(value: unknown, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) return 0;
  return Math.min(value, max);
}

/** Tolerates a missing or hand-edited diagnostics object; never throws. */
export function readRuntimeRecoveryState(
  diagnostics: Record<string, unknown> | null | undefined,
): RuntimeRecoveryState {
  const raw = diagnostics?.recovery;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...EMPTY_RUNTIME_RECOVERY_STATE };
  }
  const record = raw as Record<string, unknown>;
  return {
    attempts: boundedCount(record.attempts, 50),
    sourceHash: boundedString(record.sourceHash, 128),
    fingerprint: boundedString(record.fingerprint, 220),
    repeatedFailures: boundedCount(record.repeatedFailures, 50),
    lastFailureAt: boundedString(record.lastFailureAt, 40),
  };
}

/**
 * Normalize terminal output into one stable signature line. Install logs are
 * long and start with timing noise, so the searched copy is bounded and the
 * signature keeps only the first error-ish line.
 */
function errorLine(logs: string): string | null {
  if (!logs) return null;
  const lines = logs
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const errorLine = lines.find((line) => /error|not found|failed|cannot|denied/i.test(line));
  const chosen = errorLine ?? lines[0] ?? null;
  return chosen ? chosen.slice(0, 160) : null;
}

export function runtimeFailureFingerprint(
  record: Pick<RuntimeSandboxRecord, "failureCode" | "logs">,
): string {
  const code = (record.failureCode ?? "UNKNOWN").toUpperCase().slice(0, 64);
  const line = errorLine(record.logs ?? "");
  return line ? `${code}|${line}` : code;
}

/** Persistable diagnostics payload. It merges nothing: callers pass the base object. */
export function recoveryDiagnostics(
  base: Record<string, unknown> | null | undefined,
  state: RuntimeRecoveryState,
): Record<string, unknown> {
  return {
    ...(base ?? {}),
    recovery: {
      attempts: state.attempts,
      sourceHash: state.sourceHash,
      fingerprint: state.fingerprint,
      repeatedFailures: state.repeatedFailures,
      lastFailureAt: state.lastFailureAt,
    },
  };
}

export function isSchedulingFailureCode(code: string | null | undefined): boolean {
  return typeof code === "string" && SCHEDULING_FAILURE_CODES.includes(code);
}

function backoffFor(attempts: number): number {
  const index = Math.min(Math.max(attempts, 0), RETRY_BACKOFF_MS.length - 1);
  return RETRY_BACKOFF_MS[index] ?? 0;
}

/**
 * Decide what to do about a terminal (or absent) session for `sourceHash`.
 *
 * `record` must be the latest durable row. A missing row means "never started",
 * which is always allowed.
 */
export function decideRuntimeRecovery(input: {
  record: RuntimeSandboxRecord | null;
  sourceHash: string;
  nowMs: number;
  /**
   * An owner explicitly asked once more. It restarts the budget for this same
   * source; every other control (quota, active ceiling, rate limit) still
   * applies, so this cannot be used to spin up unlimited sandboxes.
   */
  resetBudget?: boolean;
}): RuntimeRecoveryDecision {
  const { record, sourceHash, nowMs } = input;
  const stored = readRuntimeRecoveryState(record?.diagnostics ?? null);

  /**
   * A new source state invalidates the previous budget. Anything else carries
   * the attempts forward, so a project that keeps failing cannot loop forever.
   */
  const sourceChanged = input.resetBudget === true || stored.sourceHash !== sourceHash;
  const attempts = sourceChanged ? 0 : stored.attempts;
  const previousRepeated = sourceChanged ? 0 : stored.repeatedFailures;
  const previousFingerprint = sourceChanged ? null : stored.fingerprint;

  const state = record?.state ?? null;
  const base: RuntimeRecoveryState = {
    attempts,
    sourceHash,
    fingerprint: previousFingerprint,
    repeatedFailures: previousRepeated,
    lastFailureAt: stored.lastFailureAt,
  };

  if (!record) {
    return {
      action: "start",
      reason: "first_start",
      attempts: 0,
      maxAttempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
      retryAfterMs: null,
      message: null,
      next: base,
    };
  }

  /** An explicit stop is a terminal choice, not a defect: start cleanly. */
  if (state === "stopped") {
    return {
      action: "start",
      reason: "stopped",
      attempts: 0,
      maxAttempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
      retryAfterMs: null,
      message: null,
      next: { ...base, attempts: 0, repeatedFailures: 0, fingerprint: null },
    };
  }

  if (state !== "failed" && state !== "expired") {
    /**
     * A non-terminal row is in flight; the caller handles it before asking for
     * this decision. Refusing here keeps the policy honest if it is misused.
     */
    return {
      action: "wait",
      reason: "scheduling_pressure",
      attempts,
      maxAttempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
      retryAfterMs: 5_000,
      message: "The live preview is still starting.",
      next: base,
    };
  }

  const fingerprint = runtimeFailureFingerprint(record);
  /**
   * ⚠️ A FAILURE MAY ALREADY BE COUNTED. The row's stored fingerprint describes
   * the most recent observed failure; comparing it to the row's own failure
   * again would increment on every read and stop a healthy retry chain, or let
   * an unchanged defect run the whole budget. The increment happens exactly
   * once, in `stateAfterRuntimeAttempt`, when an attempt actually failed.
   */
  const alreadyCounted = previousFingerprint !== null && previousFingerprint === fingerprint;
  const repeatedFailures = alreadyCounted ? Math.max(previousRepeated, 1) : 1;

  const failureCode = (record.failureCode ?? "").toUpperCase();
  /** A provider-capacity or quota refusal is not a defect of this project. */
  if (isSchedulingFailureCode(failureCode)) {
    return {
      action: "wait",
      reason: "scheduling_pressure",
      attempts,
      maxAttempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
      retryAfterMs: 30_000,
      message: "The live preview is waiting for capacity and will retry automatically.",
      next: { ...base, fingerprint, repeatedFailures },
    };
  }

  if (attempts >= MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS) {
    return {
      action: "exhausted",
      reason: "attempts_exhausted",
      attempts,
      maxAttempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
      retryAfterMs: null,
      message: "The live preview did not start after repeated attempts.",
      next: { ...base, fingerprint, repeatedFailures },
    };
  }

  /**
   * The same code failed the same way twice on unchanged source. A third
   * sandbox would produce the same result, so stop and ask for a code change.
   */
  if (attempts >= 1 && repeatedFailures >= MAX_IDENTICAL_RUNTIME_FAILURES) {
    return {
      action: "exhausted",
      reason: "identical_failure_repeated",
      attempts,
      maxAttempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
      retryAfterMs: null,
      message: "The live preview failed the same way twice and needs a code change.",
      next: { ...base, fingerprint, repeatedFailures },
    };
  }

  const wait = backoffFor(attempts);
  const lastFailureMs = base.lastFailureAt ? Date.parse(base.lastFailureAt) : Number.NaN;
  const elapsed = Number.isFinite(lastFailureMs) ? Math.max(0, nowMs - lastFailureMs) : wait;
  if (wait > 0 && elapsed < wait) {
    return {
      action: "wait",
      reason: "backoff",
      attempts,
      maxAttempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
      retryAfterMs: wait - elapsed,
      message: "The live preview will retry automatically.",
      next: { ...base, fingerprint, repeatedFailures },
    };
  }

  return {
    action: "start",
    reason: state === "expired" ? "expired" : "failed_retry",
    attempts,
    maxAttempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
    retryAfterMs: null,
    message: null,
    next: { ...base, fingerprint, repeatedFailures },
  };
}

/**
 * The state to persist after an automatic attempt ran. `nowMs` is supplied so
 * tests and the service share one clock.
 */
export function stateAfterRuntimeAttempt(input: {
  decision: RuntimeRecoveryDecision;
  failedRecord: Pick<RuntimeSandboxRecord, "failureCode" | "logs">;
  nowMs: number;
}): RuntimeRecoveryState {
  const fingerprint = runtimeFailureFingerprint(input.failedRecord);
  const carried = input.decision.next;
  return {
    ...carried,
    attempts: input.decision.attempts + 1,
    /** This attempt's failure is a NEW observation; count it once, here. */
    repeatedFailures:
      carried.fingerprint !== null && carried.fingerprint === fingerprint
        ? carried.repeatedFailures + 1
        : 1,
    fingerprint,
    lastFailureAt: new Date(input.nowMs).toISOString(),
  };
}

/** True when a terminal state's row should not be reused as-is. */
export function isTerminalRuntimeStateForRecovery(state: RuntimeSandboxState): boolean {
  return state === "failed" || state === "expired" || state === "stopped";
}
