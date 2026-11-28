/**
 * ═══ GENERATION STAGE TIMINGS ════════════════════════════════════════════════
 *
 * One place that names the stages of a generation run and turns two measured
 * timestamps into a bounded duration. The run engine owns the clock; nothing
 * here reads it, so a test can prove the arithmetic without a fake timer.
 *
 * ⚠️ THESE ARE MEASUREMENTS, NOT ESTIMATES. A stage that did not run produces no
 * sample at all — never a zero that would read as "instant" or a guess that
 * would read as "slow".
 *
 * ⚠️ QUEUE WAIT IS NOT EXECUTION TIME. `queueWaitMs` is derived from the durable
 * row's own timestamps (`enqueued_at`/`started_at` → `claimed_at`), so time spent
 * waiting for a worker is reported separately from time spent generating.
 *
 * Pure: no Supabase, no provider, no clock.
 */

export const GENERATION_STAGES = [
  /** Time between the durable admission and the worker's claim. */
  "queue_wait",
  /** Project row, source files, rules and checkpoints loaded. */
  "project_state",
  /** Memory/context assembly before planning. */
  "context_prep",
  /** The planner request. */
  "planning",
  /**
   * Everything after the planner returns but before code batches start: manifest
   * persistence, managed-backend preparation and image-stage preparation. This
   * was previously invisible, folded into neither `planning` nor `batch`.
   */
  "manifest_persistence",
  /** One code batch (request through validation). */
  "batch",
  /** One validated batch persisted as an atomic checkpoint. */
  "checkpoint",
  /** The planning-driven image stage. */
  "image_stage",
  /** Static structural verification after generation. */
  "static_verification",
  /** The terminal run write, snapshot and message. */
  "completion",
] as const;

export type GenerationStage = (typeof GENERATION_STAGES)[number];

/**
 * `cold` is the first execution for a source state; `warm` is a resume, a retry
 * or a continuation that reuses verified checkpoints. They have different cost
 * profiles, so they are never averaged together.
 */
export type ExecutionTemperature = "cold" | "warm";

export interface StageTiming {
  stage: GenerationStage;
  durationMs: number;
  temperature: ExecutionTemperature;
}

/** A non-negative, rounded duration. Non-finite input is 0, never NaN. */
export function elapsedMs(startedAtMs: number, endedAtMs: number): number {
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(endedAtMs)) return 0;
  return Math.max(0, Math.round(endedAtMs - startedAtMs));
}

/**
 * Time between two durable timestamps, or `null` when either is unreadable.
 *
 * `null` is deliberate: a run admitted before the queue columns existed has no
 * measurable queue wait, and reporting 0 would claim the worker claimed it
 * instantly.
 */
export function queueWaitMs(
  enqueuedAt: string | null | undefined,
  claimedAt: string | null | undefined,
): number | null {
  if (!enqueuedAt || !claimedAt) return null;
  const started = Date.parse(enqueuedAt);
  const claimed = Date.parse(claimedAt);
  if (!Number.isFinite(started) || !Number.isFinite(claimed)) return null;
  return Math.max(0, Math.round(claimed - started));
}

/**
 * Whether this invocation starts from nothing or reuses earlier work.
 *
 * A resume flag alone is not proof of warm state (a resume of a run with no
 * checkpoint re-plans from scratch), so the checkpoint progress decides.
 */
export function executionTemperature(input: {
  resume?: boolean;
  completedPathCount: number;
  nextBatchIndex?: number;
}): ExecutionTemperature {
  if (input.completedPathCount > 0) return "warm";
  if ((input.nextBatchIndex ?? 0) > 0) return "warm";
  return input.resume === true ? "warm" : "cold";
}

export function stageTiming(
  stage: GenerationStage,
  startedAtMs: number,
  endedAtMs: number,
  temperature: ExecutionTemperature,
): StageTiming {
  return { stage, durationMs: elapsedMs(startedAtMs, endedAtMs), temperature };
}

/**
 * ═══ RUN ELAPSED TIME ACROSS INVOCATIONS ═════════════════════════════════════
 *
 * A durable run may be executed by several worker ticks. Each tick's own
 * `durationMs` is measured from a clock that starts at that tick, so no single
 * event can answer "how long did this run actually take". This helper derives
 * that answer from two durable timestamps that are written once at admission
 * and once at the terminal write: `enqueued_at` and `finished_at`.
 *
 * ⚠️ THIS IS WALL CLOCK, NOT EXECUTION TIME. It includes queue wait and the gap
 * between invocations. It is deliberately paired with per-invocation samples
 * (`generation.invocation.invocationMs`) so an operator can separate waiting
 * from work. It returns `null` when either timestamp is missing or unreadable:
 * reporting zero would claim the run finished instantly.
 */
export function runElapsedMs(
  enqueuedAt: string | null | undefined,
  finishedAt: string | null | undefined,
): number | null {
  if (!enqueuedAt || !finishedAt) return null;
  const admitted = Date.parse(enqueuedAt);
  const finished = Date.parse(finishedAt);
  if (!Number.isFinite(admitted) || !Number.isFinite(finished)) return null;
  return Math.max(0, Math.round(finished - admitted));
}
