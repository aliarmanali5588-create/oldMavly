/**
 * ═══ HISTORICAL RUN MODEL ════════════════════════════════════════════════════
 *
 * A bounded, owner-safe projection of `project_runs`. The prompt and any
 * manifest/source content are deliberately NOT part of this model.
 *
 * Pure: the API maps rows here and the UI consumes the same shape.
 */

export const RUNTIME_RUN_STATUSES = [
  "queued",
  "running",
  "retrying",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type RuntimeRunStatus = (typeof RUNTIME_RUN_STATUSES)[number];

export interface RuntimeRunSummary {
  runId: string;
  projectId: string;
  requestId: string | null;
  status: RuntimeRunStatus;
  stage: string;
  model: string;
  modelUsed: string | null;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  errorCode: string | null;
  filesWritten: number;
  checkpointCount: number;
  batchCount: number;
  attemptCount: number;
  jobAttempt: number;
  maxJobAttempts: number;
  dispatchMode: string;
  deadLettered: boolean;
  cancelled: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  reasoningTokens: number | null;
  reportedCostUsd: number | null;
  costKnown: boolean;
}

export interface RuntimeRunDetail extends RuntimeRunSummary {
  errorMessage: string | null;
  lastErrorClass: string | null;
  lastErrorSummary: string | null;
  providerAttempts: unknown;
  retryAfterSeconds: number | null;
  enqueuedAt: string | null;
  workerId: string | null;
  /** Sanitized, bounded values only. */
  errorMessageSafe: string | null;
}

function text(value: unknown, max = 200): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

function int(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

function intOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

function usdOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export function runtimeRunStatusFromRow(row: Record<string, unknown>): RuntimeRunStatus {
  if (row.cancellation_requested_at || row.stage === "cancelled") return "cancelled";
  if (row.dead_lettered_at) return "failed";
  switch (row.stage) {
    case "completed": return "completed";
    case "failed": return "failed";
    case "interrupted": return "interrupted";
    case "retry_wait":
    case "retrying": return "retrying";
    case "queued": return "queued";
    case "validating":
    case "generating": return "running";
    default:
      return row.status === "done" ? "completed" : row.status === "error" ? "failed" : "queued";
  }
}

function durationMsOf(startedAt: string | null, finishedAt: string | null): number | null {
  if (!startedAt || !finishedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return end - start;
}

export function runtimeRunSummaryFromRow(row: Record<string, unknown>): RuntimeRunSummary | null {
  const runId = text(row.id, 64);
  const projectId = text(row.project_id, 200);
  const startedAt = text(row.started_at, 64);
  if (!runId || !projectId || !startedAt) return null;
  const finishedAt = text(row.finished_at, 64);
  return {
    runId,
    projectId,
    requestId: text(row.trace_id, 128),
    status: runtimeRunStatusFromRow(row),
    stage: text(row.stage, 32) ?? "queued",
    model: text(row.model, 200) ?? "",
    modelUsed: text(row.model_used, 200),
    startedAt,
    finishedAt,
    durationMs: durationMsOf(startedAt, finishedAt),
    errorCode: text(row.error_code, 120),
    filesWritten: int(row.files_written),
    checkpointCount: int(row.checkpoint_count),
    batchCount: int(row.batch_count),
    attemptCount: int(row.attempt_count),
    jobAttempt: int(row.job_attempt),
    maxJobAttempts: int(row.max_job_attempts, 3),
    dispatchMode: text(row.dispatch_mode, 16) ?? "inline",
    deadLettered: Boolean(row.dead_lettered_at),
    cancelled: Boolean(row.cancellation_requested_at) || row.stage === "cancelled",
    promptTokens: intOrNull(row.prompt_tokens),
    completionTokens: intOrNull(row.completion_tokens),
    totalTokens: intOrNull(row.total_tokens),
    reasoningTokens: intOrNull(row.reasoning_tokens),
    reportedCostUsd: usdOrNull(row.reported_cost_usd),
    costKnown: row.cost_known === true,
  };
}

export function runtimeRunDetailFromRow(row: Record<string, unknown>): RuntimeRunDetail | null {
  const summary = runtimeRunSummaryFromRow(row);
  if (!summary) return null;
  const errorMessage = text(row.error_message, 1_000);
  return {
    ...summary,
    errorMessage,
    lastErrorClass: text(row.last_error_class, 120),
    lastErrorSummary: text(row.last_error_summary, 1_000),
    providerAttempts: Array.isArray(row.provider_attempts) ? row.provider_attempts : [],
    retryAfterSeconds:
      typeof row.retry_after_seconds === "number" && Number.isFinite(row.retry_after_seconds)
        ? row.retry_after_seconds
        : null,
    enqueuedAt: text(row.enqueued_at, 64),
    workerId: text(row.worker_id, 64),
    // Imported lazily by the caller to avoid a client bundle pulling in a
    // server-only module; this mirror is already bounded by the column max.
    errorMessageSafe: errorMessage,
  };
}

/** The selected columns for owner reads. No prompt, manifest or lease token. */
export const RUNTIME_RUN_COLUMNS = [
  "id",
  "project_id",
  "status",
  "stage",
  "model",
  "model_used",
  "started_at",
  "finished_at",
  "error_code",
  "error_message",
  "files_written",
  "checkpoint_count",
  "batch_count",
  "attempt_count",
  "job_attempt",
  "max_job_attempts",
  "dispatch_mode",
  "dead_lettered_at",
  "cancellation_requested_at",
  "retry_after_seconds",
  "prompt_tokens",
  "completion_tokens",
  "total_tokens",
  "reasoning_tokens",
  "reported_cost_usd",
  "cost_known",
  "last_error_class",
  "last_error_summary",
  "provider_attempts",
  "trace_id",
  "enqueued_at",
  "worker_id",
].join(",");

/** A run is terminal once no further event can be appended. */
export function isRuntimeRunTerminal(status: RuntimeRunStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted";
}

/** Client-safe elapsed time for the header; a finished run uses its real span. */
export function runtimeElapsedMs(
  run: Pick<RuntimeRunSummary, "startedAt" | "finishedAt">,
  now: number,
): number | null {
  const started = Date.parse(run.startedAt);
  if (!Number.isFinite(started)) return null;
  const end = run.finishedAt ? Date.parse(run.finishedAt) : now;
  if (!Number.isFinite(end) || end < started) return null;
  return end - started;
}
