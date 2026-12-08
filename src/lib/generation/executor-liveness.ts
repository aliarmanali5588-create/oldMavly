/**
 * ═══ IS ANYTHING ACTUALLY DRAINING THE QUEUE? ════════════════════════════════
 *
 * Production admission writes a run with `dispatch_mode = 'worker'` and then
 * deliberately does NOT start it inline (`src/lib/mavly/api.ts`, "A WORKER JOB IS
 * NOT STARTED INLINE"). That is correct — two executors on one job is worse — but
 * it means a production deployment whose Railway worker is absent, misconfigured
 * or refusing to claim will accept a run and never execute it.
 *
 * The user sees a spinner, then an orphan, then a "resume" button that re-queues
 * into the same empty queue. That loop is the single worst failure mode in this
 * product: it is silent, it is unbounded, and it looks like the AI is thinking.
 *
 * This module answers one question with evidence from `project_runs` itself:
 * has ANY worker-dispatched run made progress recently? A live worker leaves a
 * trail — a claim, a lease, a heartbeat, a stage advance. A dead one leaves
 * nothing, and the queue is a graveyard with a nice UI on top.
 *
 * ⚠️ IT IS A PREDICATE, NOT AN ACTION. It never writes and never claims. The
 * caller decides whether to refuse honestly or fall back to inline.
 *
 * ⚠️ IT IS DELIBERATELY FORGIVING. One recent claim anywhere in the queue proves
 * the executor exists, even if THIS run has not been claimed yet — a backlog is
 * not a dead worker. The probe only reports absence when the whole queue has been
 * untouched for the full window.
 */

/**
 * How long the queue may go without a single worker trace before the executor is
 * declared absent.
 *
 * The worker claims within one tick and renews its lease every 120 s
 * (`LEASE_RENEW_INTERVAL_MS`), so 10 minutes of total silence across every
 * unfinished worker run is far beyond any legitimate backlog or restart.
 */
export const EXECUTOR_SILENCE_WINDOW_MS = 10 * 60_000;

/** The subset of a run row this decision needs. */
export interface ExecutorTraceRow {
  dispatch_mode: string | null;
  stage: string | null;
  finished_at: string | null;
  claimed_at: string | null;
  lease_token: string | null;
  heartbeat_at: string | null;
  last_progress_at: string | null;
  started_at: string | null;
}

export type ExecutorLiveness =
  | { alive: true; reason: "recent_worker_trace" }
  | { alive: true; reason: "no_worker_history" }
  | { alive: true; reason: "fresh_worker_verification" }
  | { alive: false; reason: "worker_silent"; silentForMs: number };

function newestTrace(row: ExecutorTraceRow): number | null {
  const candidates = [
    row.claimed_at,
    row.heartbeat_at,
    row.last_progress_at,
    row.started_at,
  ];
  let newest: number | null = null;
  for (const value of candidates) {
    if (!value) continue;
    const parsed = Date.parse(value);
    if (!Number.isFinite(parsed)) continue;
    if (newest === null || parsed > newest) newest = parsed;
  }
  return newest;
}

/**
 * Decide whether a worker executor is demonstrably alive.
 *
 * `rows` is a recent page of `project_runs` (any status). Two independent facts
 * are read from it:
 *
 *   1. A run that is CURRENTLY leased or claimed proves a worker is running.
 *   2. A run whose newest trace is inside the window proves a worker ran recently.
 *
 * If neither holds, and there IS worker-dispatched history to judge, the executor
 * is absent. With no worker history at all the answer is `no_worker_history`:
 * a brand-new deployment has no evidence either way, and refusing the very first
 * launch on a fresh install would be wrong.
 */
export function assessExecutorLiveness(
  rows: readonly ExecutorTraceRow[],
  nowMs = Date.now(),
  silenceWindowMs = EXECUTOR_SILENCE_WINDOW_MS,
): ExecutorLiveness {
  const workerRows = rows.filter((row) => row.dispatch_mode === "worker");
  if (workerRows.length === 0) return { alive: true, reason: "no_worker_history" };

  /** A live lease is proof, whatever the clock says. */
  const leased = workerRows.some(
    (row) =>
      !row.finished_at &&
      (Boolean(row.lease_token) || Boolean(row.claimed_at)),
  );
  if (leased) return { alive: true, reason: "recent_worker_trace" };

  let newestOverall: number | null = null;
  for (const row of workerRows) {
    const trace = newestTrace(row);
    if (trace === null) continue;
    if (newestOverall === null || trace > newestOverall) newestOverall = trace;
  }

  if (newestOverall === null) {
    /**
     * Worker-dispatched rows exist but none carries a usable timestamp. That is a
     * malformed-history case, not proof of a dead worker: fail OPEN so a data
     * defect cannot block every launch on the deployment.
     */
    return { alive: true, reason: "no_worker_history" };
  }

  const silentForMs = nowMs - newestOverall;
  if (silentForMs <= silenceWindowMs) {
    return { alive: true, reason: "recent_worker_trace" };
  }
  return { alive: false, reason: "worker_silent", silentForMs };
}

/**
 * The operator sentence for an absent executor.
 *
 * ⚠️ IT SAYS WHAT TO DO. "Generation is unavailable" is the kind of message that
 * generates a support ticket instead of a fix.
 */
export function executorUnavailableMessage(silentForMs: number): string {
  const minutes = Math.max(1, Math.round(silentForMs / 60_000));
  return (
    `No generation worker has claimed or progressed a run in ${minutes} minutes, so this build would be queued for a process that is not running. ` +
    "Nothing was charged and no run was created. Start the Railway generation-worker service (or enable the documented inline fallback) and retry."
  );
}

/**
 * ═══ THE LIVENESS PROBE MUST NOT DEADLOCK ON AN IDLE QUEUE ═══════════════════
 *
 * `assessExecutorLiveness` proves liveness from `project_runs` progress. That
 * evidence only exists while runs keep arriving, which makes it self-locking on
 * a quiet deployment: admission is refused for lack of a recent trace, the
 * refusal creates no trace, and the refusal repeats forever even though the
 * worker is healthy and polling.
 *
 * The worker already writes a trace that does not depend on the queue: the
 * canonical engineering-model verification record (migrations 68/86), refreshed
 * on every tick before a claim with a 90-second TTL and written only by the
 * Railway worker. Fresh, verified evidence is therefore independent proof that
 * the executor is alive and ticking with an empty queue.
 *
 * It is an OR, not a replacement: a long job can let the 90-second record age
 * out while its claim/heartbeat is still fresh, so the run trace remains a
 * second, independent signal.
 */
export function assessExecutorAvailability(
  input: {
    readonly verificationFresh: boolean;
    readonly traces: readonly ExecutorTraceRow[];
  },
  nowMs = Date.now(),
  silenceWindowMs = EXECUTOR_SILENCE_WINDOW_MS,
): ExecutorLiveness {
  if (input.verificationFresh) {
    return { alive: true, reason: "fresh_worker_verification" };
  }
  return assessExecutorLiveness(input.traces, nowMs, silenceWindowMs);
}

