import { test } from "node:test";
import assert from "node:assert/strict";

import {
  RECOVERY_DECISIONS,
  decideRunRecovery,
  summarizeRecovery,
  type RecoveryCandidate,
} from "../src/lib/generation/recovery-decision";
import {
  RECOVERY_SCAN_LIMIT,
  recoveryBacklog,
} from "../src/lib/generation/recovery-coordinator";
import { authorizeTransition } from "../src/lib/generation/state-machine";

/**
 * ═══ LAYER A: RECOVERY DECISION AND TRANSITION AUTHORIZATION ═════════════════
 *
 * These tests exercise the two pure modules this mission added. They make no
 * database connection, no provider call and start no server, so they prove
 * POLICY only — never that a live recovery pass behaved correctly.
 *
 * ⚠️ TESTS ADDED, NOT RUN. `AGENTS.md` forbids agents from running `npm test`.
 */

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const STALE_MS = 900_000;

function iso(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

/** A healthy, leased, executing run: the baseline every test perturbs. */
function run(overrides: Partial<RecoveryCandidate> = {}): RecoveryCandidate {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    project_id: "proj-1",
    stage: "generating",
    dispatch_mode: "worker",
    finished_at: null,
    lease_token: "22222222-2222-4222-8222-222222222222",
    lease_expires_at: iso(300_000),
    claimed_at: iso(-60_000),
    worker_id: "railway-generation-worker",
    heartbeat_at: iso(-10_000),
    last_progress_at: iso(-10_000),
    started_at: iso(-120_000),
    next_attempt_at: null,
    cancellation_requested_at: null,
    dead_lettered_at: null,
    job_attempt: 1,
    max_job_attempts: 3,
    error_code: null,
    last_error_class: null,
    ...overrides,
  };
}

// ── Terminal protection ────────────────────────────────────────────────────

test("a terminal run is never recovered", () => {
  for (const stage of ["completed", "failed", "cancelled", "interrupted"]) {
    const verdict = decideRunRecovery(run({ stage, finished_at: iso(-1_000) }), NOW, STALE_MS);
    assert.equal(verdict.decision, "no_action", stage);
    assert.equal(verdict.reason, "terminal", stage);
    assert.equal(verdict.recoverable, false, stage);
    assert.equal(verdict.requiresManualIntervention, false, stage);
  }
});

test("a finished_at row is terminal even when its stage looks active", () => {
  const verdict = decideRunRecovery(run({ stage: "generating", finished_at: iso(-1_000) }), NOW, STALE_MS);
  assert.equal(verdict.decision, "no_action");
  assert.equal(verdict.reason, "terminal");
});

// ── Cancellation precedence ────────────────────────────────────────────────

test("a cancelled run is never revived", () => {
  const verdict = decideRunRecovery(run({ stage: "cancelled", lease_token: null }), NOW, STALE_MS);
  assert.equal(verdict.decision, "no_action");
  assert.equal(verdict.reason, "cancelled");
  assert.equal(verdict.recoverable, false);
});

test("a pending cancellation outranks every recovery action", () => {
  const verdict = decideRunRecovery(
    run({ lease_token: null, lease_expires_at: null, claimed_at: null, cancellation_requested_at: iso(-5_000) }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "await_cancellation");
  assert.equal(verdict.reason, "cancellation_pending");
  assert.equal(verdict.recoverable, false);
  assert.equal(verdict.requiresManualIntervention, false);
});

// ── Live lease is ownership, not backlog ───────────────────────────────────

test("a leased run with time left is healthy regardless of progress age", () => {
  const verdict = decideRunRecovery(
    run({ heartbeat_at: iso(-600_000), last_progress_at: iso(-600_000) }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "no_action");
  assert.equal(verdict.reason, "leased_and_healthy");
  assert.equal(verdict.recoverable, false);
});

test("a lease expiring exactly now is expired", () => {
  const verdict = decideRunRecovery(run({ lease_expires_at: iso(0) }), NOW, STALE_MS);
  assert.equal(verdict.decision, "retry_existing_stage");
  assert.equal(verdict.reason, "lease_expired_with_budget");
});

// ── Expired lease ──────────────────────────────────────────────────────────

test("an expired lease with budget left is a bounded retry", () => {
  const verdict = decideRunRecovery(run({ lease_expires_at: iso(-1_000), job_attempt: 1 }), NOW, STALE_MS);
  assert.equal(verdict.decision, "retry_existing_stage");
  assert.equal(verdict.reason, "lease_expired_with_budget");
  assert.equal(verdict.recoverable, true);
  assert.equal(verdict.delegatedToExistingSweep, true);
});

test("an expired lease with the budget spent is a terminal failure", () => {
  const verdict = decideRunRecovery(
    run({ lease_expires_at: iso(-1_000), job_attempt: 3, max_job_attempts: 3 }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "mark_terminal_failure");
  assert.equal(verdict.reason, "lease_expired_budget_spent");
  assert.equal(verdict.recoverable, false);
});

test("an expired lease after an uncertain provider outcome needs a human", () => {
  for (const errorClass of ["provider_timeout", "provider_transient"]) {
    const verdict = decideRunRecovery(
      run({ lease_expires_at: iso(-1_000), last_error_class: errorClass }),
      NOW,
      STALE_MS,
    );
    assert.equal(verdict.decision, "manual_intervention_required", errorClass);
    assert.equal(verdict.reason, "provider_outcome_uncertain", errorClass);
    assert.equal(verdict.requiresManualIntervention, true, errorClass);
    assert.equal(verdict.recoverable, false, errorClass);
  }
});

test("a rate limit is a known outcome, not an uncertain one", () => {
  const verdict = decideRunRecovery(
    run({ lease_expires_at: iso(-1_000), last_error_class: "provider_rate_limited" }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "retry_existing_stage");
  assert.equal(verdict.reason, "lease_expired_with_budget");
});

// ── retry_wait ─────────────────────────────────────────────────────────────

test("a retry that is not yet due is left alone", () => {
  const verdict = decideRunRecovery(
    run({ stage: "retry_wait", lease_token: null, lease_expires_at: null, claimed_at: null, next_attempt_at: iso(60_000) }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "no_action");
  assert.equal(verdict.reason, "retry_wait_not_due");
});

test("a due retry is claimable backlog, delegated to the existing claim", () => {
  const verdict = decideRunRecovery(
    run({ stage: "retry_wait", lease_token: null, lease_expires_at: null, claimed_at: null, next_attempt_at: iso(-1_000) }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "resume_existing_run");
  assert.equal(verdict.reason, "retry_wait_due");
  assert.equal(verdict.recoverable, true);
  assert.equal(verdict.delegatedToExistingSweep, true);
});

test("a due retry with the budget spent is terminal", () => {
  const verdict = decideRunRecovery(
    run({
      stage: "retry_wait",
      lease_token: null,
      lease_expires_at: null,
      claimed_at: null,
      next_attempt_at: iso(-1_000),
      job_attempt: 3,
      max_job_attempts: 3,
    }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "mark_terminal_failure");
  assert.equal(verdict.reason, "attempt_budget_spent");
});

// ── Never-claimed queued runs ──────────────────────────────────────────────

test("a fresh queued run is within the claim window", () => {
  const verdict = decideRunRecovery(
    run({
      stage: "queued",
      lease_token: null,
      lease_expires_at: null,
      claimed_at: null,
      started_at: iso(-30_000),
      heartbeat_at: iso(-30_000),
      last_progress_at: iso(-30_000),
    }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "no_action");
  assert.equal(verdict.reason, "ready_and_claimable");
});

test("a stale never-claimed run is recovered by the existing orphan sweep", () => {
  const verdict = decideRunRecovery(
    run({
      stage: "queued",
      lease_token: null,
      lease_expires_at: null,
      claimed_at: null,
      started_at: iso(-2_000_000),
      heartbeat_at: iso(-2_000_000),
      last_progress_at: iso(-2_000_000),
    }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "retry_existing_stage");
  assert.equal(verdict.reason, "never_claimed_with_budget");
  assert.equal(verdict.delegatedToExistingSweep, true);
});

test("a stale never-claimed run with the budget spent is terminal", () => {
  const verdict = decideRunRecovery(
    run({
      stage: "queued",
      lease_token: null,
      lease_expires_at: null,
      claimed_at: null,
      started_at: iso(-2_000_000),
      heartbeat_at: iso(-2_000_000),
      last_progress_at: iso(-2_000_000),
      job_attempt: 3,
      max_job_attempts: 3,
    }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "mark_terminal_failure");
  assert.equal(verdict.reason, "never_claimed_budget_spent");
});

test("an inline queued run is not worker backlog", () => {
  const verdict = decideRunRecovery(
    run({
      stage: "queued",
      dispatch_mode: "inline",
      lease_token: null,
      lease_expires_at: null,
      claimed_at: null,
      started_at: iso(-2_000_000),
      heartbeat_at: iso(-2_000_000),
      last_progress_at: iso(-2_000_000),
    }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "no_action");
  assert.equal(verdict.reason, "ready_and_claimable");
});

// ── Fail-closed behaviour ──────────────────────────────────────────────────

test("a missing timestamp fails closed and is never treated as ancient", () => {
  const verdict = decideRunRecovery(
    run({
      stage: "queued",
      lease_token: null,
      lease_expires_at: null,
      claimed_at: null,
      started_at: null,
      heartbeat_at: null,
      last_progress_at: null,
    }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "no_action");
  assert.equal(verdict.recoverable, false);
});

test("an unparseable lease expiry is not proof of expiry", () => {
  const verdict = decideRunRecovery(run({ lease_expires_at: "not-a-date" }), NOW, STALE_MS);
  assert.equal(verdict.decision, "no_action");
  assert.equal(verdict.reason, "leased_and_healthy");
});

test("an unreadable attempt budget is not proof it is spent", () => {
  const verdict = decideRunRecovery(
    run({ lease_expires_at: iso(-1_000), job_attempt: null, max_job_attempts: null }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "retry_existing_stage");
});

test("an executing stage with no lease needs a human", () => {
  const verdict = decideRunRecovery(
    run({ stage: "generating", lease_token: null, lease_expires_at: null, claimed_at: null }),
    NOW,
    STALE_MS,
  );
  assert.equal(verdict.decision, "manual_intervention_required");
  assert.equal(verdict.reason, "state_inconsistent");
});

test("an accounting-relevant failure is escalated, not swept", () => {
  for (const errorClass of ["persistence_failed", "internal_error"]) {
    const verdict = decideRunRecovery(run({ last_error_class: errorClass }), NOW, STALE_MS);
    assert.equal(verdict.decision, "manual_intervention_required", errorClass);
    assert.equal(verdict.reason, "state_inconsistent", errorClass);
  }
});

test("a null run is a state inconsistency, not a crash", () => {
  const verdict = decideRunRecovery(null, NOW, STALE_MS);
  assert.equal(verdict.decision, "no_action");
  assert.equal(verdict.reason, "state_inconsistent");
});

// ── Idempotency and summary ────────────────────────────────────────────────

test("every verdict is one of the declared decisions", () => {
  const candidates = [
    run(),
    run({ stage: "completed", finished_at: iso(-1) }),
    run({ stage: "cancelled" }),
    run({ cancellation_requested_at: iso(-1) }),
    run({ lease_expires_at: iso(-1) }),
    run({ stage: "retry_wait", lease_token: null, lease_expires_at: null, claimed_at: null }),
  ];
  for (const candidate of candidates) {
    const verdict = decideRunRecovery(candidate, NOW, STALE_MS);
    assert.equal(RECOVERY_DECISIONS.includes(verdict.decision), true, verdict.decision);
  }
});

test("the same run always yields the same verdict", () => {
  const candidate = run({ lease_expires_at: iso(-1_000) });
  const first = decideRunRecovery(candidate, NOW, STALE_MS);
  const second = decideRunRecovery(candidate, NOW, STALE_MS);
  assert.deepEqual(first, second);
});

test("the summary counts decisions, reasons and escalations exactly", () => {
  const verdicts = [
    decideRunRecovery(run(), NOW, STALE_MS),
    decideRunRecovery(run({ lease_expires_at: iso(-1_000) }), NOW, STALE_MS),
    decideRunRecovery(run({ lease_expires_at: iso(-1_000), last_error_class: "provider_timeout" }), NOW, STALE_MS),
    decideRunRecovery(run({ stage: "completed", finished_at: iso(-1) }), NOW, STALE_MS),
  ];
  const summary = summarizeRecovery(verdicts);
  assert.equal(summary.scanned, 4);
  assert.equal(summary.byDecision.no_action, 2);
  assert.equal(summary.byDecision.retry_existing_stage, 1);
  assert.equal(summary.byDecision.manual_intervention_required, 1);
  assert.equal(summary.manualIntervention, 1);
  assert.equal(summary.recoverable, 1);
  assert.equal(summary.delegated, 2);
  assert.equal(summary.byReason.lease_expired_with_budget, 1);
});

test("an empty scan is a clear backlog", () => {
  const backlog = recoveryBacklog(summarizeRecovery([]));
  assert.equal(backlog.clear, true);
  assert.equal(backlog.recoverable, 0);
  assert.equal(backlog.manualIntervention, 0);
});

test("a null summary reports a clear backlog rather than guessing", () => {
  const backlog = recoveryBacklog(null);
  assert.equal(backlog.clear, true);
});

test("the scan limit is bounded", () => {
  assert.equal(RECOVERY_SCAN_LIMIT, 50);
  assert.equal(RECOVERY_SCAN_LIMIT <= 50, true);
});

// ── Transition authorization ───────────────────────────────────────────────

test("an undefined edge is refused", () => {
  const decision = authorizeTransition({ from: "queued", to: "completed", actor: "worker", leaseToken: "a", currentLeaseToken: "a" });
  assert.equal(decision.allowed, false);
  assert.equal(decision.refusal, "unknown_edge");
});

test("a completed run cannot return to processing", () => {
  const decision = authorizeTransition({ from: "completed", to: "queued", actor: "owner" });
  assert.equal(decision.allowed, false);
  assert.equal(decision.refusal, "unknown_edge");
});

test("a cancelled run cannot become completed", () => {
  const decision = authorizeTransition({ from: "cancelled", to: "completed", actor: "system" });
  assert.equal(decision.allowed, false);
  assert.equal(decision.refusal, "unknown_edge");
});

test("only the owner may resume a failed run", () => {
  const worker = authorizeTransition({ from: "failed", to: "queued", actor: "worker", leaseToken: "a", currentLeaseToken: "a" });
  assert.equal(worker.allowed, false);
  assert.equal(worker.refusal, "owner_only");

  const recovery = authorizeTransition({ from: "failed", to: "queued", actor: "recovery" });
  assert.equal(recovery.allowed, false);
  assert.equal(recovery.refusal, "owner_only");

  const owner = authorizeTransition({ from: "failed", to: "queued", actor: "owner" });
  assert.equal(owner.allowed, true);
});

test("a stale worker cannot write a newer worker's run", () => {
  const decision = authorizeTransition({
    from: "generating",
    to: "completed",
    actor: "worker",
    leaseToken: "old-lease",
    currentLeaseToken: "new-lease",
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.refusal, "lease_mismatch");
});

test("an expired lease authorizes nothing", () => {
  const decision = authorizeTransition({
    from: "generating",
    to: "completed",
    actor: "worker",
    leaseToken: "a",
    currentLeaseToken: "a",
    leaseExpired: true,
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.refusal, "lease_expired");
});

test("a worker transition without a lease is refused", () => {
  const decision = authorizeTransition({ from: "generating", to: "completed", actor: "worker" });
  assert.equal(decision.allowed, false);
  assert.equal(decision.refusal, "lease_required");
});

test("cancellation precedence blocks a forward transition", () => {
  const decision = authorizeTransition({
    from: "generating",
    to: "completed",
    actor: "worker",
    leaseToken: "a",
    currentLeaseToken: "a",
    cancellationRequested: true,
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.refusal, "cancellation_precedence");
});

test("cancellation still permits the settling transition", () => {
  const decision = authorizeTransition({
    from: "generating",
    to: "cancelled",
    actor: "system",
    cancellationRequested: true,
  });
  assert.equal(decision.allowed, true);
});

test("only a lease holder may enter an execution stage", () => {
  const owner = authorizeTransition({ from: "queued", to: "validating", actor: "owner" });
  assert.equal(owner.allowed, false);
  assert.equal(owner.refusal, "lease_required");

  const worker = authorizeTransition({ from: "queued", to: "validating", actor: "worker", leaseToken: "a", currentLeaseToken: "a" });
  assert.equal(worker.allowed, true);
});

test("a valid worker transition is allowed", () => {
  const decision = authorizeTransition({
    from: "generating",
    to: "completed",
    actor: "worker",
    leaseToken: "a",
    currentLeaseToken: "a",
  });
  assert.equal(decision.allowed, true);
  assert.equal(decision.refusal, null);
});
