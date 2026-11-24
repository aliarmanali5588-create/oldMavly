import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isOrphanedQueuedRun,
  type OrphanCandidate,
} from "../src/lib/generation/run-recovery";
import { ORPHANED_RUN_STALE_SECONDS, WORKER_LEASE_SECONDS } from "../src/lib/generation/leases";

/**
 * ═══ THE RESUME DEADLOCK, AS A TEST ══════════════════════════════════════════
 *
 * These are pure tests over the recovery predicate. They prove the two things
 * that matter and that a database is not needed to prove:
 *
 *   1. A run no worker ever claimed IS recoverable (the old rule said it was
 *      active forever, so resume answered 409 CONFLICT).
 *   2. A run a worker owns is NEVER recoverable — no healthy worker, no live
 *      lease, no scheduled retry and no cancelled run is ever touched.
 *
 * The state transition itself is made by the service-role-only
 * `recover_orphaned_queued_runs` RPC; `tests/orphaned-run-recovery-migration.test.ts`
 * asserts its guards statically.
 */

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const STALE_MS = ORPHANED_RUN_STALE_SECONDS * 1_000;

function iso(msAgo: number): string {
  return new Date(NOW - msAgo).toISOString();
}

/** A worker-dispatched run that was admitted and then never touched again. */
function orphaned(overrides: Partial<OrphanCandidate> = {}): OrphanCandidate {
  return {
    stage: "queued",
    dispatch_mode: "worker",
    finished_at: null,
    lease_token: null,
    lease_expires_at: null,
    claimed_at: null,
    started_at: iso(STALE_MS + 60_000),
    heartbeat_at: iso(STALE_MS + 60_000),
    last_progress_at: iso(STALE_MS + 60_000),
    next_attempt_at: null,
    cancellation_requested_at: null,
    ...overrides,
  };
}

// ── The defect ─────────────────────────────────────────────────────────────

test("a queued worker run no worker ever claimed is recoverable", () => {
  assert.equal(isOrphanedQueuedRun(orphaned(), NOW), true);
});

test("the staleness bound is comfortably longer than a worker lease", () => {
  // A run that IS leased must never be mistaken for an orphan by the clock.
  assert.ok(
    ORPHANED_RUN_STALE_SECONDS > WORKER_LEASE_SECONDS,
    `stale bound ${ORPHANED_RUN_STALE_SECONDS}s must exceed lease ${WORKER_LEASE_SECONDS}s`,
  );
});

// ── A healthy worker is never interrupted ──────────────────────────────────

test("a run with a live lease is never orphaned, however old", () => {
  assert.equal(
    isOrphanedQueuedRun(
      orphaned({
        lease_token: "11111111-1111-1111-1111-111111111111",
        lease_expires_at: new Date(NOW + 300_000).toISOString(),
      }),
      NOW,
    ),
    false,
  );
});

test("a run with any lease token is never orphaned, even an expired one", () => {
  // Expired leases are a DIFFERENT condition, handled by
  // recover_expired_generation_leases. This predicate must not overlap it.
  assert.equal(
    isOrphanedQueuedRun(
      orphaned({
        lease_token: "22222222-2222-2222-2222-222222222222",
        lease_expires_at: iso(60_000),
      }),
      NOW,
    ),
    false,
  );
});

test("a claimed run is never orphaned", () => {
  assert.equal(isOrphanedQueuedRun(orphaned({ claimed_at: iso(60_000) }), NOW), false);
});

test("a recent heartbeat keeps a queued run active", () => {
  assert.equal(
    isOrphanedQueuedRun(orphaned({ heartbeat_at: iso(5_000) }), NOW),
    false,
  );
});

test("recent progress keeps a queued run active", () => {
  assert.equal(
    isOrphanedQueuedRun(orphaned({ last_progress_at: iso(1_000) }), NOW),
    false,
  );
});

test("a recently started run is not yet an orphan", () => {
  assert.equal(
    isOrphanedQueuedRun(
      orphaned({ started_at: iso(1_000), heartbeat_at: iso(1_000), last_progress_at: iso(1_000) }),
      NOW,
    ),
    false,
  );
});

// ── Other states are not orphans ───────────────────────────────────────────

test("a scheduled retry is waiting on purpose, not orphaned", () => {
  assert.equal(
    isOrphanedQueuedRun(
      orphaned({ next_attempt_at: new Date(NOW + 60_000).toISOString() }),
      NOW,
    ),
    false,
  );
});

test("a retry whose time has arrived is eligible again", () => {
  assert.equal(
    isOrphanedQueuedRun(orphaned({ next_attempt_at: iso(1_000) }), NOW),
    true,
  );
});

test("a cancellation request is the owner's business, not the sweep's", () => {
  assert.equal(
    isOrphanedQueuedRun(orphaned({ cancellation_requested_at: iso(60_000) }), NOW),
    false,
  );
});

test("a finished run is never orphaned", () => {
  assert.equal(isOrphanedQueuedRun(orphaned({ finished_at: iso(1_000) }), NOW), false);
});

test("a non-queued stage is never an orphan", () => {
  for (const stage of ["validating", "generating", "retrying", "retry_wait", "completed", "failed"]) {
    assert.equal(
      isOrphanedQueuedRun(orphaned({ stage }), NOW),
      false,
      `stage ${stage} must not be treated as an orphan`,
    );
  }
});

test("an inline run is not this predicate's business", () => {
  // Inline runs have no lease and already use the heartbeat heuristic.
  assert.equal(isOrphanedQueuedRun(orphaned({ dispatch_mode: "inline" }), NOW), false);
});

test("a null or missing run is not an orphan", () => {
  assert.equal(isOrphanedQueuedRun(null, NOW), false);
  assert.equal(isOrphanedQueuedRun(undefined, NOW), false);
});

// ── Duplicate recovery is harmless ─────────────────────────────────────────

test("recovery is idempotent: a recovered run is no longer an orphan", () => {
  const recovered = orphaned({
    stage: "interrupted",
    finished_at: iso(1_000),
  });
  assert.equal(isOrphanedQueuedRun(recovered, NOW), false);
});

test("a malformed timestamp fails closed (not treated as orphaned)", () => {
  // An unparseable timestamp must not become "ancient" and trigger recovery of
  // a run that might be perfectly healthy.
  assert.equal(
    isOrphanedQueuedRun(orphaned({ heartbeat_at: "not-a-date" }), NOW),
    false,
  );
});
