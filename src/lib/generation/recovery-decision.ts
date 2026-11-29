/**
 * ═══ THE RUN RECOVERY DECISION ═══════════════════════════════════════════════
 *
 * One durable run, one deterministic verdict about what a recovery pass may do
 * with it. This module answers a QUESTION; it never acts. Every state change is
 * still made by the existing service-role RPCs (`recover_expired_generation_leases`,
 * `recover_orphaned_queued_runs`, `schedule_generation_retry`,
 * `resume_generation_job`), so the coordinator cannot become a second worker and
 * cannot invent a transition the database would reject.
 *
 * ═══ WHY THIS EXISTS AT ALL ═════════════════════════════════════════════════
 *
 * The two existing sweeps are narrow and correct but each answers exactly one
 * question:
 *
 *   · `recover_expired_generation_leases` — "does this run hold an EXPIRED lease?"
 *   · `recover_orphaned_queued_runs`     — "was this run never claimed at all?"
 *
 * Neither can explain a run that is neither: a `retry_wait` row whose
 * `next_attempt_at` passed hours ago and was never claimed again, a run whose
 * attempt budget is spent but which is still sitting in a ready stage, or a run
 * whose cancellation was requested while a worker still holds the lease. Those
 * are RECOVERY BACKLOG, and before this module nothing counted them, so an
 * operator could not tell "the queue is empty" from "the queue is stuck".
 *
 * ═══ WHAT IT DELIBERATELY DOES NOT DO ═══════════════════════════════════════
 *
 *   · It does not revive a cancelled run. Cancellation is an owner decision and
 *     is never a recovery outcome.
 *   · It does not settle or release credits. `maintain_credit_reservations`
 *     owns that sweep; a second releaser would double-release.
 *   · It does not retry an uncertain paid provider call. A run whose last
 *     provider attempt has no recorded outcome is `manual_intervention_required`,
 *     never a blind retry — the mission's rule that an interrupted external call
 *     is not proof of failure.
 *   · It does not decide anything with a model. Every branch is a comparison.
 *
 * Pure: no Supabase, no provider, no clock of its own. `nowMs` is supplied.
 */

import { isTerminalStage, type GenerationStage } from "./state-machine";

/**
 * The recovery verdict. These are the mission's decisions, narrowed to the ones
 * the existing contracts can actually execute. `resume_existing_run` and
 * `retry_existing_stage` are both expressed through the existing queue: a run is
 * put back in a READY stage and the existing worker claims it. Nothing here
 * executes `generateApp`.
 */
export const RECOVERY_DECISIONS = [
  /** A ready run is claimable now; the existing claim RPC will take it. */
  "resume_existing_run",
  /** An expired/absent lease with attempt budget left: the existing sweep retries it. */
  "retry_existing_stage",
  /** The owner asked to stop; wait for the existing cancellation path to settle. */
  "await_cancellation",
  /** Attempt budget spent, or an unrecoverable state: the existing path dead-letters it. */
  "mark_terminal_failure",
  /** The last paid provider call has no recorded outcome. Do not retry blindly. */
  "manual_intervention_required",
  /** Nothing to do: healthy, scheduled, or already terminal. */
  "no_action",
] as const;

export type RecoveryDecision = (typeof RECOVERY_DECISIONS)[number];

/**
 * Why the decision was reached. A closed vocabulary so the operator can group
 * and alert on it; never free text, never a prompt, never a file body.
 */
export const RECOVERY_REASONS = [
  "terminal",
  "cancelled",
  "cancellation_pending",
  "leased_and_healthy",
  "lease_expired_with_budget",
  "lease_expired_budget_spent",
  "never_claimed_with_budget",
  "never_claimed_budget_spent",
  "retry_wait_due",
  "retry_wait_not_due",
  "ready_and_claimable",
  "attempt_budget_spent",
  "provider_outcome_uncertain",
  "ownership_unverified",
  "state_inconsistent",
] as const;

export type RecoveryReason = (typeof RECOVERY_REASONS)[number];

/**
 * The exact subset of a `project_runs` row this decision needs. Every field is
 * one the durable schema already stores (migration 16); nothing is inferred.
 */
export interface RecoveryCandidate {
  id: string;
  project_id: string;
  stage: string | null;
  dispatch_mode: string | null;
  finished_at: string | null;
  lease_token: string | null;
  lease_expires_at: string | null;
  claimed_at: string | null;
  worker_id: string | null;
  heartbeat_at: string | null;
  last_progress_at: string | null;
  started_at: string | null;
  next_attempt_at: string | null;
  cancellation_requested_at: string | null;
  dead_lettered_at: string | null;
  job_attempt: number | null;
  max_job_attempts: number | null;
  error_code: string | null;
  last_error_class: string | null;
}

export interface RecoveryVerdict {
  decision: RecoveryDecision;
  reason: RecoveryReason;
  /**
   * True when the decision is already carried out by an existing sweep, so the
   * coordinator must NOT also act. This is the idempotency guard: two recovery
   * passes, or two worker replicas, reach the same verdict and neither schedules
   * a duplicate action.
   */
  delegatedToExistingSweep: boolean;
  /** True when a human must look. Never set for a healthy or terminal run. */
  requiresManualIntervention: boolean;
  /** The run is still recoverable by the existing queue without human input. */
  recoverable: boolean;
  /** Bounded, log-safe explanation. Never contains a prompt or a file body. */
  detail: string;
}

/**
 * Provider failure classes whose outcome is genuinely UNKNOWN rather than
 * failed. A timeout or a dropped connection may hide a completion the provider
 * already produced and billed; retrying it is how a run pays twice.
 *
 * ⚠️ `provider_rate_limited` is NOT here. A 429 means the request was refused
 * before generation, so its outcome is known: nothing was produced.
 */
const UNCERTAIN_PROVIDER_OUTCOMES = new Set([
  "provider_timeout",
  "provider_transient",
]);

/** Failure classes that mean the run's own accounting is inconsistent. */
const ACCOUNTING_INCONSISTENCY = new Set([
  "persistence_failed",
  "internal_error",
]);

function parseMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * ⚠️ A MISSING OR UNPARSEABLE TIMESTAMP FAILS CLOSED: it is never treated as
 * "long ago". Recovery is only justified by positive evidence that time passed,
 * so a malformed row is left alone rather than swept out from under a worker.
 */
function olderThan(iso: string | null | undefined, nowMs: number, ms: number): boolean {
  const parsed = parseMs(iso);
  if (parsed === null) return false;
  return nowMs - parsed >= ms;
}

function attemptBudgetSpent(run: RecoveryCandidate): boolean {
  const attempt = typeof run.job_attempt === "number" ? run.job_attempt : 0;
  const max = typeof run.max_job_attempts === "number" ? run.max_job_attempts : 0;
  /** An unreadable budget is not proof that it is spent. */
  if (max <= 0) return false;
  return attempt >= max;
}

/**
 * ═══ THE DECISION ═══════════════════════════════════════════════════════════
 *
 * Ordered from most authoritative to least. The order matters: a terminal row
 * is never reconsidered, and a cancellation outranks every recovery action
 * because reviving a cancelled run would contradict the owner.
 *
 * @param run        the durable row, or the subset read for it
 * @param nowMs      the pass's clock, supplied so the decision is testable
 * @param staleMs    how long a worker-dispatched run may sit unclaimed before
 *                   it is recovery backlog. Mirrors `ORPHANED_RUN_STALE_SECONDS`.
 */
export function decideRunRecovery(
  run: RecoveryCandidate | null | undefined,
  nowMs: number,
  staleMs: number,
): RecoveryVerdict {
  const noAction = (
    reason: RecoveryReason,
    detail: string,
  ): RecoveryVerdict => ({
    decision: "no_action",
    reason,
    delegatedToExistingSweep: false,
    requiresManualIntervention: false,
    recoverable: false,
    detail,
  });

  if (!run) {
    return noAction("state_inconsistent", "No run row was supplied.");
  }
  if (!run.id || !run.project_id) {
    return noAction("state_inconsistent", "The run row has no identity.");
  }

  const stage = run.stage as GenerationStage | null;

  // ── 1. Terminal is terminal ───────────────────────────────────────────────
  /**
   * ⚠️ A TERMINAL ROW IS NEVER REVIVED BY RECOVERY. `failed` and `interrupted`
   * leave only through the owner's explicit `resume_generation_job`, which is an
   * authenticated action with its own attempt-budget reset. A sweep that moved a
   * terminal run back into the queue would silently restart work the owner may
   * have abandoned.
   */
  if (run.finished_at || (stage && isTerminalStage(stage))) {
    return {
      decision: "no_action",
      reason: "terminal",
      delegatedToExistingSweep: false,
      requiresManualIntervention: false,
      recoverable: false,
      detail: `The run is terminal (${stage ?? "unknown"}).`,
    };
  }

  // ── 2. Cancellation outranks recovery ─────────────────────────────────────
  if (stage === "cancelled") {
    return {
      decision: "no_action",
      reason: "cancelled",
      delegatedToExistingSweep: false,
      requiresManualIntervention: false,
      recoverable: false,
      detail: "The run is cancelled. Recovery never revives a cancelled run.",
    };
  }
  if (run.cancellation_requested_at) {
    /**
     * The owner asked to stop. The existing cancellation path settles the run
     * (and releases the credit hold); a recovery pass must not race it by
     * scheduling a retry. This is `await_cancellation`, not `no_action`, so the
     * backlog count can show a run that is waiting on a stop to complete.
     */
    return {
      decision: "await_cancellation",
      reason: "cancellation_pending",
      delegatedToExistingSweep: true,
      requiresManualIntervention: false,
      recoverable: false,
      detail: "Cancellation was requested; the existing cancellation path settles this run.",
    };
  }

  // ── 3. Accounting inconsistency stops execution ───────────────────────────
  /**
   * A persistence failure or an internal error leaves the run's own record in a
   * state that cannot be trusted. Retrying it would spend money on top of an
   * unknown ledger position, so it is escalated rather than swept.
   */
  const errorClass = (run.last_error_class ?? "").trim();
  if (ACCOUNTING_INCONSISTENCY.has(errorClass)) {
    return {
      decision: "manual_intervention_required",
      reason: "state_inconsistent",
      delegatedToExistingSweep: false,
      requiresManualIntervention: true,
      recoverable: false,
      detail: `The run stopped with an accounting-relevant failure (${errorClass}).`,
    };
  }

  const leased =
    Boolean(run.lease_token) || Boolean(run.lease_expires_at) || Boolean(run.claimed_at);
  const leaseExpiryMs = parseMs(run.lease_expires_at);
  const leaseExpired = leaseExpiryMs !== null && leaseExpiryMs <= nowMs;
  const budgetSpent = attemptBudgetSpent(run);

  // ── 4. A live lease is ownership, not backlog ─────────────────────────────
  /**
   * ⚠️ A LEASED RUN WITH TIME LEFT IS HEALTHY, WHATEVER THE CLOCK SAYS ABOUT ITS
   * PROGRESS. The worker renews every 120 s inside a 420 s lease, and one
   * provider call may legitimately take 120 s, so "no progress for a while" is
   * not evidence of a crash. Only the lease's own expiry is.
   */
  if (leased && !leaseExpired) {
    return noAction(
      "leased_and_healthy",
      "A worker holds an unexpired lease on this run.",
    );
  }

  // ── 5. Expired lease ──────────────────────────────────────────────────────
  if (leased && leaseExpired) {
    /**
     * ⚠️ AN EXPIRED LEASE IS NOT PROOF THE PAID CALL FAILED. If the last
     * provider attempt timed out or dropped, the provider may have completed and
     * billed it. Retrying is then a second charge for the same work, so the run
     * is escalated instead of swept. The existing lease sweep still advances the
     * row — this verdict only says the coordinator must not add a retry on top.
     */
    if (UNCERTAIN_PROVIDER_OUTCOMES.has(errorClass)) {
      return {
        decision: "manual_intervention_required",
        reason: "provider_outcome_uncertain",
        delegatedToExistingSweep: true,
        requiresManualIntervention: true,
        recoverable: false,
        detail: `The lease expired after an uncertain provider outcome (${errorClass}).`,
      };
    }
    if (budgetSpent) {
      return {
        decision: "mark_terminal_failure",
        reason: "lease_expired_budget_spent",
        delegatedToExistingSweep: true,
        requiresManualIntervention: false,
        recoverable: false,
        detail: "The lease expired and the attempt budget is spent.",
      };
    }
    return {
      decision: "retry_existing_stage",
      reason: "lease_expired_with_budget",
      delegatedToExistingSweep: true,
      requiresManualIntervention: false,
      recoverable: true,
      detail: "The lease expired with attempt budget remaining.",
    };
  }

  // ── 6. Ready stages with no lease ─────────────────────────────────────────
  if (stage === "retry_wait") {
    const dueMs = parseMs(run.next_attempt_at);
    /**
     * A future `next_attempt_at` means "waiting on purpose". Recovering it would
     * defeat the backoff the retry policy deliberately applied.
     */
    if (dueMs !== null && dueMs > nowMs) {
      return noAction("retry_wait_not_due", "The scheduled retry is not due yet.");
    }
    if (budgetSpent) {
      return {
        decision: "mark_terminal_failure",
        reason: "attempt_budget_spent",
        delegatedToExistingSweep: false,
        requiresManualIntervention: false,
        recoverable: false,
        detail: "The retry is due but the attempt budget is spent.",
      };
    }
    /**
     * ⚠️ A DUE `retry_wait` ROW IS CLAIMABLE BY THE EXISTING CLAIM RPC. It is
     * reported as recoverable backlog so an operator can see a stalled queue,
     * but the coordinator schedules nothing: the next tick's ordinary claim is
     * the action. Duplicating it would risk two claims for one job.
     */
    return {
      decision: "resume_existing_run",
      reason: "retry_wait_due",
      delegatedToExistingSweep: true,
      requiresManualIntervention: false,
      recoverable: true,
      detail: "The scheduled retry is due and claimable by the existing queue.",
    };
  }

  if (stage === "queued") {
    /**
     * ⚠️ ONLY A WORKER-DISPATCHED RUN IS QUEUE BACKLOG. An inline run in
     * `queued` is owned by the request that admitted it and has its own
     * heartbeat heuristic in the user path; sweeping it here would race that.
     */
    if (run.dispatch_mode !== "worker") {
      return noAction(
        "ready_and_claimable",
        "The run is inline-dispatched and is not worker queue backlog.",
      );
    }
    const stale = Math.max(1, staleMs);
    const idle =
      olderThan(run.started_at, nowMs, stale) &&
      olderThan(run.heartbeat_at ?? run.started_at, nowMs, stale) &&
      olderThan(run.last_progress_at ?? run.started_at, nowMs, stale);
    if (!idle) {
      return noAction(
        "ready_and_claimable",
        "The queued run is within the normal claim window.",
      );
    }
    if (budgetSpent) {
      return {
        decision: "mark_terminal_failure",
        reason: "never_claimed_budget_spent",
        delegatedToExistingSweep: true,
        requiresManualIntervention: false,
        recoverable: false,
        detail: "The run was never claimed and the attempt budget is spent.",
      };
    }
    return {
      decision: "retry_existing_stage",
      reason: "never_claimed_with_budget",
      delegatedToExistingSweep: true,
      requiresManualIntervention: false,
      recoverable: true,
      detail: "The run was never claimed; the existing orphan sweep recovers it.",
    };
  }

  // ── 7. Anything left is an execution stage with no lease ──────────────────
  /**
   * `validating`/`generating`/`retrying` with no lease is the one genuinely
   * inconsistent combination: a run claims to be executing but nothing owns it.
   * It is not swept automatically because the truthful action depends on whether
   * the last paid call produced anything, which this row cannot prove.
   */
  return {
    decision: "manual_intervention_required",
    reason: "state_inconsistent",
    delegatedToExistingSweep: false,
    requiresManualIntervention: true,
    recoverable: false,
    detail: `The run is in ${stage ?? "an unknown stage"} with no lease.`,
  };
}

/** Counts for one bounded recovery scan. Every number is derived, never estimated. */
export interface RecoveryScanSummary {
  scanned: number;
  byDecision: Record<RecoveryDecision, number>;
  byReason: Partial<Record<RecoveryReason, number>>;
  /** Runs a human must look at. */
  manualIntervention: number;
  /** Runs the existing queue can still recover with no human input. */
  recoverable: number;
  /** Runs whose action is already owned by an existing sweep (no duplicate work). */
  delegated: number;
}

export function summarizeRecovery(
  verdicts: readonly RecoveryVerdict[],
): RecoveryScanSummary {
  const byDecision = Object.fromEntries(
    RECOVERY_DECISIONS.map((decision) => [decision, 0]),
  ) as Record<RecoveryDecision, number>;
  const byReason: Partial<Record<RecoveryReason, number>> = {};
  let manualIntervention = 0;
  let recoverable = 0;
  let delegated = 0;

  for (const verdict of verdicts) {
    byDecision[verdict.decision] += 1;
    byReason[verdict.reason] = (byReason[verdict.reason] ?? 0) + 1;
    if (verdict.requiresManualIntervention) manualIntervention += 1;
    if (verdict.recoverable) recoverable += 1;
    if (verdict.delegatedToExistingSweep) delegated += 1;
  }

  return {
    scanned: verdicts.length,
    byDecision,
    byReason,
    manualIntervention,
    recoverable,
    delegated,
  };
}
