/**
 * ═══ LAYER D — DURABILITY SEAM (LAYER A INTEGRATION) ═════════════════════════
 *
 * How a quality cycle survives a worker restart without becoming a second run
 * lifecycle.
 *
 * ═══⚠️ LAYER D OWNS NO LEASES AND NO RETRIES ════════════════════════════════
 *
 * The verification sandbox already has a durable lifecycle: migration 19's
 * verification row, a lease token, fenced RPCs, `VERIFICATION_MAX_ATTEMPTS = 2`,
 * and a repair counter with a hard ceiling. Layer A owns run state, recovery and
 * dead-lettering.
 *
 * This module does not add a queue, a lease or a retry. It maps a quality summary
 * onto the states that already exist, and it answers the one question Layer A
 * cannot: "given this durable verification record, may a quality cycle proceed?"
 *
 * ═══⚠️ A LATE RESULT MUST NOT RESURRECT CANCELLED WORK ══════════════════════
 *
 * The specific bug: a worker finishes a long build after the user cancelled. It
 * writes `passed`. The run is cancelled, the project is deleted, and a green check
 * appears on something that no longer exists. `mayRecordResult` refuses that write,
 * and it refuses it on the durable record rather than on in-memory state.
 *
 * Pure. No I/O. The caller supplies the durable facts.
 */

import type { QualityState, QualityCheckResult } from "./contracts";
import { isTerminalQualityState } from "./contracts";
import type { QualitySummary } from "./aggregate";

export const QUALITY_DURABILITY_VERSION = 1 as const;

/* ═══════════════════════════════════════════════════════════════════════════
 * DURABLE RECORD — THE FACTS, NOT THE DECISION
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * The subset of the durable verification record Layer D needs. Deliberately a
 * projection: Layer D reads these fields and never writes the row itself.
 */
export interface DurableVerificationFacts {
  verificationId: string;
  runId: string;
  projectId: string;
  /** The sandbox stage, from `state.ts`'s `VerificationStage`. */
  stage: string;
  /** The lease token the current worker holds, when it holds one. */
  leaseToken: string | null;
  /** The worker attempting the write. */
  workerId: string;
  /** The revision the verification was created against. */
  sourceHash: string;
  /** Repairs already applied. */
  repairAttempts: number;
  /** The hard ceiling from policy. */
  maxRepairs: number;
  /** True when the run was cancelled. */
  runCancelled: boolean;
  /** True when the project still exists. */
  projectExists: boolean;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * WRITE ADMISSION
 * ═══════════════════════════════════════════════════════════════════════════ */

export const WRITE_REFUSALS = [
  "run_cancelled",
  "project_deleted",
  "lease_not_held",
  "wrong_worker",
  "revision_superseded",
  "verification_terminal",
  "repair_budget_exhausted",
] as const;

export type WriteRefusal = (typeof WRITE_REFUSALS)[number];

export interface WriteAdmission {
  allowed: boolean;
  refusal: WriteRefusal | null;
  reason: string;
}

/** Stages after which no further result may be written. */
const TERMINAL_SANDBOX_STAGES: readonly string[] = [
  "passed",
  "failed",
  "timed_out",
  "cancelled",
  "unsupported_runtime",
  "configuration_error",
  "infrastructure_error",
];

/**
 * ⚠️ THE ORDER OF THESE CHECKS IS THE ORDER OF HOW BADLY THEY MATTER.
 *
 * Cancellation first: a cancelled run must never accumulate results, no matter
 * what else is true. Then ownership, then revision, then budget. A worker that
 * lost its lease is not allowed to write even if everything else looks fine,
 * because another worker may already be writing the same row.
 */
export function mayRecordResult(input: {
  facts: DurableVerificationFacts;
  /** The worker attempting the write. */
  workerId: string;
  /** The lease token it believes it holds. */
  leaseToken: string | null;
  /** The revision the result describes. */
  projectRevision: string;
}): WriteAdmission {
  const { facts } = input;

  if (facts.runCancelled) {
    return {
      allowed: false,
      refusal: "run_cancelled",
      reason: "The run was cancelled; a late result must not revive it.",
    };
  }

  if (!facts.projectExists) {
    return {
      allowed: false,
      refusal: "project_deleted",
      reason: "The project no longer exists.",
    };
  }

  if (TERMINAL_SANDBOX_STAGES.includes(facts.stage)) {
    return {
      allowed: false,
      refusal: "verification_terminal",
      reason: `Verification is already terminal (${facts.stage}).`,
    };
  }

  if (!input.leaseToken || input.leaseToken !== facts.leaseToken) {
    return {
      allowed: false,
      refusal: "lease_not_held",
      reason: "This worker does not hold the current lease.",
    };
  }

  if (input.workerId !== facts.workerId) {
    return {
      allowed: false,
      refusal: "wrong_worker",
      reason: "The lease belongs to a different worker.",
    };
  }

  /**
   * ⚠️ A RESULT ABOUT A DIFFERENT REVISION IS NOT A RESULT ABOUT THIS ONE. If the
   * source moved while the check ran, the check describes code that is gone.
   */
  if (input.projectRevision !== facts.sourceHash) {
    return {
      allowed: false,
      refusal: "revision_superseded",
      reason: "The project changed after this verification started.",
    };
  }

  if (facts.repairAttempts >= facts.maxRepairs) {
    return {
      allowed: false,
      refusal: "repair_budget_exhausted",
      reason: `Repair budget spent (${facts.repairAttempts}/${facts.maxRepairs}).`,
    };
  }

  return { allowed: true, refusal: null, reason: "admitted" };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * RESUME
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface ResumeDecision {
  /** Checks that already have a valid result for this revision. */
  reusable: string[];
  /** Checks that must run. */
  pending: string[];
  reason: string;
}

/**
 * ⚠️ RESUME REUSES RESULTS, IT DOES NOT RE-RUN THEM.
 *
 * A worker that restarts mid-cycle should not re-run the build it already ran.
 * A result is reusable only when it passed validation, describes the same
 * revision, and is not itself inconclusive. A `NOT_RUN` result is not reusable
 * evidence — it is a check that still needs to happen.
 */
export function planResume(input: {
  projectRevision: string;
  plannedChecks: readonly string[];
  existingResults: readonly QualityCheckResult[];
}): ResumeDecision {
  const reusable: string[] = [];
  const pending: string[] = [];

  const byType = new Map<string, QualityCheckResult>();
  for (const result of input.existingResults) {
    if (result.projectRevision !== input.projectRevision) continue;
    byType.set(result.checkType, result);
  }

  for (const checkType of input.plannedChecks) {
    const existing = byType.get(checkType);
    if (
      existing &&
      (existing.status === "PASSED" || existing.status === "FAILED") &&
      existing.projectRevision === input.projectRevision
    ) {
      reusable.push(checkType);
    } else {
      pending.push(checkType);
    }
  }

  return {
    reusable,
    pending,
    reason: `reusable=${reusable.length};pending=${pending.length}`,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * STATE MAPPING
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ THE QUALITY STATE MAPS ONTO THE EXISTING RUN STATE. It does not replace it.
 *
 * A run is `completed` when generation finished. Its quality state is a separate
 * axis. This function exists so a caller can ask "is this run finished?" and
 * "is this project verified?" and get two different, correct answers.
 */
export function qualityStateToRunOutcome(state: QualityState): {
  runTerminal: boolean;
  /** True only when the run itself should be considered failed. */
  runFailed: boolean;
  note: string;
} {
  switch (state) {
    case "verified":
      return { runTerminal: true, runFailed: false, note: "generated_and_verified" };
    case "verified_with_warnings":
      return { runTerminal: true, runFailed: false, note: "generated_verified_with_limitations" };
    case "failed":
      return { runTerminal: true, runFailed: false, note: "generated_quality_failed" };
    case "blocked":
      return { runTerminal: true, runFailed: false, note: "generated_quality_blocked" };
    case "not_verified":
      return { runTerminal: true, runFailed: false, note: "generated_not_verified" };
    case "cancelled":
      return { runTerminal: true, runFailed: true, note: "cancelled" };
    default:
      return { runTerminal: false, runFailed: false, note: "quality_in_progress" };
  }
}

/**
 * ⚠️ A FAILED QUALITY CHECK IS NOT A FAILED GENERATION.
 *
 * The files were written. The user has an app. It has a defect. Marking the run
 * `failed` would tell the user nothing was produced, which is false and destroys
 * the repair path. Only cancellation fails the run.
 */
export function shouldFailRun(state: QualityState): boolean {
  return qualityStateToRunOutcome(state).runFailed;
}

/** True when the cycle is done and no further automatic work will happen. */
export function isFinal(summary: QualitySummary): boolean {
  return isTerminalQualityState(summary.state);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * REPAIR BUDGET
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface RepairBudget {
  allowed: boolean;
  remaining: number;
  reason: string;
}

/**
 * ⚠️ THE BUDGET COMES FROM THE DURABLE RECORD, NOT FROM MEMORY. A worker that
 * restarts must not get a fresh repair budget; that is how a two-repair ceiling
 * becomes an infinite loop across restarts.
 */
export function repairBudget(facts: DurableVerificationFacts): RepairBudget {
  const remaining = Math.max(0, facts.maxRepairs - facts.repairAttempts);
  if (remaining === 0) {
    return {
      allowed: false,
      remaining: 0,
      reason: `repair_budget_exhausted=${facts.repairAttempts}/${facts.maxRepairs}`,
    };
  }
  return { allowed: true, remaining, reason: `repair_budget_remaining=${remaining}` };
}
