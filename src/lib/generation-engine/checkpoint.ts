/**
 * ═══ ENGINE RUN CHECKPOINT — DURABLE HANDLE, PURE ═══════════════════════════
 *
 * Once Mavly has POSTed a run to the engine it must never POST that logical run
 * again: a submit that timed out may already have started a paid execution. The
 * `idempotencyKey` protects a deliberate retry, but it is only as durable as the
 * engine's own store, and this project does not assume that store survives a
 * restart.
 *
 * The platform therefore persists the engine's run handle in the durable run
 * row the moment it is received, and every later attempt (inline recovery,
 * worker retry, resumed run) POLLS that handle instead of submitting again.
 *
 * The handle lives under a dedicated `engine` key. A platform manifest is never
 * written for an engine run, and `parseManifest` correctly treats this envelope
 * as "no platform plan", so the two shapes cannot be confused.
 */

export interface EngineRunCheckpoint {
  /** The engine's own run id. Never a URL, never a token. */
  runId: string;
  /** The idempotency key used for the original submission. */
  idempotencyKey: string;
  /** ISO timestamp of the submission that produced this handle. */
  submittedAt: string;
}

const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_KEY_LENGTH = 200;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read a persisted handle. Anything malformed is treated as absent. */
export function readEngineCheckpoint(manifest: unknown): EngineRunCheckpoint | null {
  if (!isRecord(manifest)) return null;
  const engine = manifest.engine;
  if (!isRecord(engine)) return null;
  const runId = engine.runId;
  const idempotencyKey = engine.idempotencyKey;
  const submittedAt = engine.submittedAt;
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) return null;
  if (
    typeof idempotencyKey !== "string" ||
    idempotencyKey.length === 0 ||
    idempotencyKey.length > MAX_KEY_LENGTH
  ) {
    return null;
  }
  if (typeof submittedAt !== "string" || !Number.isFinite(Date.parse(submittedAt))) {
    return null;
  }
  return { runId, idempotencyKey, submittedAt };
}

/** Build the envelope written to `project_runs.generation_manifest`. */
export function engineCheckpointManifest(
  checkpoint: EngineRunCheckpoint,
): { engine: EngineRunCheckpoint } {
  return { engine: checkpoint };
}

/** The stable idempotency key for one logical Mavly run. */
export function engineIdempotencyKey(runId: string): string {
  return `mavly-run:${runId}`.slice(0, MAX_KEY_LENGTH);
}
