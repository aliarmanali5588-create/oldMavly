/**
 * ═══ ONE WORKER TURN: GENERATION FIRST, VERIFICATION BEFORE STARVATION ═══════
 *
 * Every worker tick advances at most ONE job. Today the order is:
 *
 *   1. claim one generation job;
 *   2. only when the generation claim is empty, advance one verification.
 *
 * Under sustained generation traffic the second step can never run: every tick
 * finds a claimable run, so an enqueued verification can wait until its
 * 26-minute deadline expires. Verification is durable, not optional — a
 * generation that is never verified is exactly the state this product must not
 * report as verified.
 *
 * The policy here is deliberately small and durable:
 *
 *   · generation keeps priority while verification is progressing;
 *   · a verification turn is taken only when the oldest claimable verification
 *     row has gone `VERIFICATION_STARVATION_BOUND_MS` without progress;
 *   · the signal is a TIMESTAMP already written by every claim/renew/release/
 *     stage note (`updated_at`), so it survives worker restarts and needs no
 *     in-memory counter and no new scheduling table;
 *   · the decision is a read-only hint. The claim itself stays the existing
 *     atomic `claim_verification` / `claim_generation_job` RPC, so two workers
 *     can never claim the same row, and a worker still claims only one job;
 *   · a missing/unreadable scheduling signal falls back to the current
 *     generation-first behavior rather than guessing.
 *
 * ⚠️ `updated_at`, NOT `enqueued_at`. A verification row normally lives across
 * many ticks (install → build → runtime → health, each detached). Its
 * `enqueued_at` would look ancient forever, so using it would give verification
 * every tick and starve generation — the opposite failure.
 *
 * ⚠️ THIS DOES NOT INCREASE CONCURRENCY. It only changes which side queue a
 * single tick advances. Generation's execution caps (2/user, 8/global) and the
 * verification caps (1/project, 2/user, 8/global) are untouched.
 *
 * Pure: no database, no environment, no clock. `worker.ts` supplies the facts.
 */

/**
 * How long the oldest claimable verification may go without progress before a
 * tick advances it even though generation work is waiting.
 *
 * Derivation: a verification must survive install (5 min), build (8 min),
 * runtime (4 min) and a health check inside a 26-minute deadline, and needs a
 * separate tick per observation. At 120 s per turn, even a slow pipeline gets
 * roughly a dozen turns inside its deadline, while a busy generation queue still
 * receives the large majority of ticks (the Railway supervisor starts four
 * ticks a minute). Raising this delays detection, not a stage's own timeout.
 */
export const VERIFICATION_STARVATION_BOUND_MS = 120_000;

export type WorkerTurn = "generation" | "verification";

export type WorkerTurnReason =
  /** The verification head waited past the bound; give it this tick. */
  | "verification_starvation"
  /** Verification is not configured in this deployment. */
  | "verification_disabled"
  /** The bounded queue-head read failed; keep the generation-first behavior. */
  | "verification_queue_unavailable"
  /** No claimable verification row exists. */
  | "no_verification_work"
  /** Verification work exists but has progressed recently: generation keeps the tick. */
  | "verification_recent";

export interface WorkerTurnInput {
  /** Flag, provider, credentials and cohort are all present. */
  verificationEnabled: boolean;
  /** The bounded queue-head read completed. */
  verificationLookupOk: boolean;
  /** Milliseconds since the claimable verification head last progressed. */
  verificationWaitMs: number | null;
}

export interface WorkerTurnDecision {
  turn: WorkerTurn;
  reason: WorkerTurnReason;
}

export function planWorkerTurn(input: WorkerTurnInput): WorkerTurnDecision {
  if (!input.verificationEnabled) {
    return { turn: "generation", reason: "verification_disabled" };
  }
  if (!input.verificationLookupOk) {
    return { turn: "generation", reason: "verification_queue_unavailable" };
  }

  const wait = input.verificationWaitMs;
  if (typeof wait !== "number" || !Number.isFinite(wait) || wait < 0) {
    return { turn: "generation", reason: "no_verification_work" };
  }
  if (wait >= VERIFICATION_STARVATION_BOUND_MS) {
    return { turn: "verification", reason: "verification_starvation" };
  }
  return { turn: "generation", reason: "verification_recent" };
}
