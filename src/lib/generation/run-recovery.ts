/**
 * ═══ IS THIS QUEUED RUN ACTUALLY ORPHANED? ═══════════════════════════════════
 *
 * A worker-dispatched run is normally "active" from the moment it is admitted:
 * the worker owns it, and the user path must never declare it stale, because a
 * queued job has to survive a backlog.
 *
 * There is exactly one state where that reasoning breaks. If the worker refuses
 * to claim — most importantly when model verification fails BEFORE
 * `claimWorkerJob` runs (`src/lib/generation/worker.ts:215-262`) — the run sits
 * in `queued` with no lease, no claim and no heartbeat advance, forever. The old
 * rule then reported it active indefinitely, so every resume answered
 * 409 CONFLICT and the owner had no recovery path.
 *
 * This module is the narrow exception. It answers one question with evidence
 * from the row itself, and it is deliberately conservative: every signal must
 * agree that no worker owns this job.
 *
 * ⚠️ IT IS A PREDICATE, NOT AN ACTION. It never writes. The state change is made
 * by the service-role-only `recover_orphaned_queued_runs` RPC (migration 70), so
 * the user path still cannot move a run's state directly — which is what the
 * credit run-state guard requires.
 *
 * ⚠️ A LEASED RUN IS NEVER ORPHANED. `lease_token`/`lease_expires_at`/`claimed_at`
 * being set means a worker owns it. An expired lease is a DIFFERENT condition,
 * already handled by `recover_expired_generation_leases`.
 */

import { ORPHANED_RUN_STALE_SECONDS } from "./leases";

/** The subset of a run row this decision needs. */
export interface OrphanCandidate {
  stage: string | null;
  dispatch_mode: string | null;
  finished_at: string | null;
  lease_token: string | null;
  lease_expires_at: string | null;
  claimed_at: string | null;
  started_at: string | null;
  heartbeat_at: string | null;
  last_progress_at: string | null;
  next_attempt_at: string | null;
  cancellation_requested_at: string | null;
}

function olderThan(iso: string | null, nowMs: number, ms: number): boolean {
  /**
   * ⚠️ A MISSING OR UNPARSEABLE TIMESTAMP FAILS CLOSED. Treating it as "ancient"
   * would let a malformed row be recovered while a worker might still own it.
   * Recovery is only ever justified by positive evidence that time has passed.
   */
  if (!iso) return false;
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return false;
  return nowMs - parsed >= ms;
}

/**
 * True only when a worker-dispatched run is queued, unowned, unscheduled,
 * uncancelled, and every progress timestamp is older than the staleness bound.
 *
 * ⚠️ A FUTURE `next_attempt_at` MEANS "WAITING ON PURPOSE". A scheduled retry is
 * not an orphan, and recovering it would defeat the backoff.
 */
export function isOrphanedQueuedRun(
  run: OrphanCandidate | null | undefined,
  nowMs = Date.now(),
  staleSeconds = ORPHANED_RUN_STALE_SECONDS,
): boolean {
  if (!run) return false;
  if (run.finished_at) return false;
  if (run.stage !== "queued") return false;
  if (run.dispatch_mode !== "worker") return false;

  /** A worker owns it. Never orphaned, whatever the clock says. */
  if (run.lease_token || run.lease_expires_at || run.claimed_at) return false;

  /** The owner asked to stop it; that is a cancellation, not an orphan. */
  if (run.cancellation_requested_at) return false;

  /** A scheduled retry is waiting deliberately. */
  if (run.next_attempt_at) {
    const next = Date.parse(run.next_attempt_at);
    if (!Number.isFinite(next) || next > nowMs) return false;
  }

  const staleMs = Math.max(1, staleSeconds) * 1_000;
  return (
    olderThan(run.started_at, nowMs, staleMs) &&
    olderThan(run.heartbeat_at ?? run.started_at, nowMs, staleMs) &&
    olderThan(run.last_progress_at ?? run.started_at, nowMs, staleMs)
  );
}
