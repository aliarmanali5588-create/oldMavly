/**
 * ═══ ENGINE TELEMETRY — ONE LINE PER STAGE, SAME ALLOWLIST ══════════════════
 *
 * The engine is a separate service, so its timings must arrive in the SAME
 * event stream the worker already writes; otherwise a run that moves to the
 * engine becomes invisible to every existing report. Rather than add a new
 * event family (and a new allowlist surface), this module emits the existing
 * `generation.stage_timing` event with a bounded `engine.` stage prefix.
 *
 * ⚠️ NO FIELD HERE CAN CARRY A PROMPT, A FILE BODY, A PATH, A TOKEN OR A
 * BUILD LOG. Only closed-vocabulary stage names, durations and counts.
 *
 * ⚠️ A TELEMETRY FAILURE IS NEVER A GENERATION FAILURE. Emission is wrapped so
 * a transport problem cannot change the run's outcome.
 */

import { emitGenerationEvent } from "@/lib/observability/events";

/**
 * The engine stages Mavly measures. Adding a stage is additive; renaming one is
 * a reporting break, so the list is deliberately explicit.
 */
export const ENGINE_STAGES = [
  "engine.submit",
  "engine.queue_wait",
  "engine.init",
  "engine.agent",
  "engine.install",
  "engine.build",
  "engine.runtime",
  "engine.health",
  "engine.files",
  "engine.cleanup",
  "engine.total",
] as const;
export type EngineStage = (typeof ENGINE_STAGES)[number];

export interface EngineTelemetryFields {
  traceId?: string | null;
  runId?: string | null;
  projectId?: string | null;
  /** The engine's own run id, when one exists. Never a URL. */
  providerRequestId?: string | null;
  status?: string | null;
  reason?: string | null;
  errorClass?: string | null;
  model?: string | null;
  durationMs?: number | null;
  providerRequests?: number | null;
  exitCode?: number | null;
  cleanupComplete?: boolean | null;
}

function boundedDuration(value: number | null | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  // A single stage longer than an hour is a clock bug, not a measurement.
  return Math.min(Math.trunc(value), 3_600_000);
}

/** Emit one measured engine stage. Unknown durations stay absent, never zero. */
export function recordEngineStage(
  stage: EngineStage,
  fields: EngineTelemetryFields = {},
): void {
  if (!(ENGINE_STAGES as readonly string[]).includes(stage)) return;
  try {
    emitGenerationEvent("generation.stage_timing", {
      traceId: fields.traceId ?? null,
      runId: fields.runId ?? null,
      projectId: fields.projectId ?? null,
      providerRequestId: fields.providerRequestId ?? null,
      stage,
      status: fields.status ?? null,
      reason: fields.reason ?? null,
      errorClass: fields.errorClass ?? null,
      model: fields.model ?? null,
      durationMs: boundedDuration(fields.durationMs),
      providerRequests: fields.providerRequests ?? null,
      exitCode: fields.exitCode ?? null,
      cleanupComplete: fields.cleanupComplete ?? null,
    });
  } catch {
    // Telemetry must never fail a run.
  }
}

/**
 * A tiny monotonic stopwatch. `stop()` returns elapsed milliseconds exactly
 * once; a second call returns `null` rather than a duplicated or negative
 * duration, so a stage cannot be double-counted.
 */
export function startEngineStage(now: () => number = Date.now): () => number | null {
  const startedAt = now();
  let stopped = false;
  return () => {
    if (stopped) return null;
    stopped = true;
    const elapsed = now() - startedAt;
    return elapsed >= 0 ? elapsed : null;
  };
}
