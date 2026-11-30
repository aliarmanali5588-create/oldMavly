/**
 * ═══ ERROR INTELLIGENCE — GROUNDED DIAGNOSTICS ═══════════════════════════════
 *
 * The console must answer "what actually failed, where, and with what evidence"
 * without inventing a cause. Everything here is derived from a persisted run
 * row, a persisted event and the provider attempts the run recorded.
 *
 * ⚠️ The original message is preserved (redacted and bounded), never replaced by
 * a generic string. The category is a CLOSED vocabulary mapping of an existing
 * error class/code — it is a navigation aid, not a root-cause claim.
 *
 * Pure: no Supabase, provider or Node-only import.
 */

import type { RuntimeEvent } from "./contract";
import { redactRuntimeText, sanitizeStack } from "./contract";

export const RUNTIME_FAILURE_CATEGORIES = [
  "provider_auth",
  "rate_limit",
  "provider_timeout",
  "network",
  "invalid_response",
  "json_parse",
  "agent_execution",
  "queue",
  "worker",
  "database",
  "build",
  "deployment",
  "cancelled",
  "internal",
  "unknown",
] as const;

export type RuntimeFailureCategory = (typeof RUNTIME_FAILURE_CATEGORIES)[number];

const CATEGORY_LABELS: Record<RuntimeFailureCategory, string> = {
  provider_auth: "Provider authentication",
  rate_limit: "Provider rate limit",
  provider_timeout: "Provider timeout",
  network: "Network failure",
  invalid_response: "Invalid model response",
  json_parse: "Response parsing",
  agent_execution: "Agent execution",
  queue: "Queue / admission",
  worker: "Worker execution",
  database: "Database / persistence",
  build: "Build / verification",
  deployment: "Deployment",
  cancelled: "Cancelled by user",
  internal: "Internal application error",
  unknown: "Unclassified failure",
};

export function runtimeFailureCategoryLabel(category: RuntimeFailureCategory): string {
  return CATEGORY_LABELS[category];
}

/**
 * Map an existing error class/code to a category. The mapping is intentionally
 * conservative: an unrecognised class is `unknown`, never guessed.
 */
export function classifyRuntimeFailure(errorCode: string | null | undefined): RuntimeFailureCategory {
  const code = (errorCode ?? "").trim().toLowerCase();
  if (!code) return "unknown";

  if (code === "cancelled" || code.includes("cancel")) return "cancelled";
  if (code.includes("rate") && (code.includes("limit") || code.includes("limited"))) return "rate_limit";
  if (code.includes("auth") || code.includes("401") || code.includes("403") || code.includes("permission")) {
    return "provider_auth";
  }
  if (code.includes("timeout") || code.includes("timed_out") || code.includes("timedout")) {
    return "provider_timeout";
  }
  if (
    code.includes("connection") ||
    code.includes("network") ||
    code.includes("transient") ||
    code.includes("econn") ||
    code.includes("socket")
  ) {
    return "network";
  }
  if (code.includes("json") || code.includes("parse") || code.includes("malformed")) {
    return "json_parse";
  }
  if (
    code.includes("contract") ||
    code.includes("incomplete") ||
    code.includes("truncated") ||
    code.includes("no_files") ||
    code.includes("source") ||
    code.includes("unsafe") ||
    code.includes("too_large") ||
    code.includes("too_many")
  ) {
    return "agent_execution";
  }
  if (code.includes("content_filter") || code.includes("spend_limit") || code.includes("provider_rejected")) {
    return "invalid_response";
  }
  if (code.includes("persist") || code.includes("database") || code.includes("store")) return "database";
  if (code.includes("lease") || code.includes("queue") || code.includes("claim")) return "queue";
  if (code.includes("worker") || code.includes("dead_letter")) return "worker";
  if (code.includes("build") || code.includes("verification")) return "build";
  if (code.includes("deploy")) return "deployment";
  return "unknown";
}

/** One provider attempt, normalised from the run's bounded JSON history. */
export interface RuntimeAttemptRecord {
  attempt: number | null;
  phase: string | null;
  role: string | null;
  model: string | null;
  provider: string | null;
  status: number | null;
  errorCode: string | null;
  errorClass: string | null;
  startedAt: string | null;
  endedAt: string | null;
  latencyMs: number | null;
  retryReason: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  providerRequestId: string | null;
  providerAttemptId: string | null;
}

function str(value: unknown, max = 200): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Parse the run row's bounded `provider_attempts` without trusting its shape. */
export function parseRuntimeAttempts(raw: unknown): RuntimeAttemptRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: RuntimeAttemptRecord[] = [];
  for (const entry of raw.slice(-60)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    out.push({
      attempt: num(record.attempt) ?? num(record.runAttempt) ?? num(record.attemptIndex),
      phase: str(record.phase, 32),
      role: str(record.role, 64),
      model: str(record.model ?? record.requestedModel),
      provider: str(record.provider, 64),
      status: num(record.status),
      errorCode: str(record.errorCode, 120),
      errorClass: str(record.failureClass, 120),
      startedAt: str(record.startedAt, 64),
      endedAt: str(record.endedAt, 64),
      latencyMs: num(record.latencyMs),
      retryReason: str(record.retryReason, 120),
      promptTokens: num(record.promptTokens),
      completionTokens: num(record.completionTokens),
      totalTokens: num(record.totalTokens),
      costUsd: num(record.costUsd),
      providerRequestId: str(record.providerRequestId, 200),
      providerAttemptId: str(record.providerAttemptId, 64),
    });
  }
  return out;
}

export interface RuntimeFailureDiagnostics {
  failed: boolean;
  stage: string | null;
  agent: string | null;
  provider: string | null;
  model: string | null;
  errorCode: string | null;
  errorClass: string | null;
  category: RuntimeFailureCategory;
  categoryLabel: string;
  message: string | null;
  failureTimestamp: string | null;
  attemptNumber: number | null;
  retryHistory: RuntimeAttemptRecord[];
  requestDurationMs: number | null;
  checkpoint: number | null;
  /** Present only when a real Error object was caught at the boundary. */
  stack: string | null;
  requestId: string | null;
  retryable: boolean | null;
}

export interface RuntimeRunFailureInput {
  errorCode: string | null;
  errorMessage: string | null;
  errorClass: string | null;
  errorSummary: string | null;
  stage: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  attemptCount: number | null;
  jobAttempt: number | null;
  checkpointCount: number | null;
  providerAttempts: unknown;
  traceId: string | null;
  status: string | null;
}

/**
 * Build the error inspector from the authoritative run row plus the terminal
 * failed event (when one exists). The event supplies agent/provider/model and a
 * sanitized stack that the run row does not store; the row supplies the durable
 * error code/message and timestamps.
 */
export function buildRuntimeFailure(
  run: RuntimeRunFailureInput,
  terminalEvent?: RuntimeEvent | null,
): RuntimeFailureDiagnostics {
  const attempts = parseRuntimeAttempts(run.providerAttempts);
  const lastFailedAttempt = [...attempts].reverse().find((attempt) => attempt.errorCode || attempt.status === null);
  const errorCode = run.errorCode ?? terminalEvent?.errorCode ?? lastFailedAttempt?.errorCode ?? null;
  const errorClass = run.errorClass ?? lastFailedAttempt?.errorClass ?? null;

  const failureTimestamp =
    terminalEvent?.timestamp && (terminalEvent.status === "failed" || terminalEvent.status === "blocked")
      ? terminalEvent.timestamp
      : lastFailedAttempt?.endedAt ?? run.finishedAt ?? null;

  const stackFromEvent =
    typeof terminalEvent?.metadata?.stack === "string"
      ? sanitizeStack(terminalEvent.metadata.stack)
      : undefined;

  const startedMs = run.startedAt ? Date.parse(run.startedAt) : Number.NaN;
  const finishedMs = run.finishedAt ? Date.parse(run.finishedAt) : Number.NaN;
  const duration =
    Number.isFinite(startedMs) && Number.isFinite(finishedMs) && finishedMs >= startedMs
      ? finishedMs - startedMs
      : null;

  const failed =
    run.status === "error" ||
    run.stage === "failed" ||
    !!run.errorCode ||
    !!terminalEvent && (terminalEvent.status === "failed" || terminalEvent.status === "blocked");

  const category = classifyRuntimeFailure(errorCode ?? errorClass);
  const metadataRetryable =
    typeof terminalEvent?.metadata?.retryable === "boolean" ? terminalEvent.metadata.retryable : null;

  return {
    failed,
    stage: run.stage ?? terminalEvent?.stage ?? null,
    agent: terminalEvent?.agent ?? lastFailedAttempt?.role ?? null,
    provider: terminalEvent?.provider ?? lastFailedAttempt?.provider ?? null,
    model: terminalEvent?.model ?? lastFailedAttempt?.model ?? null,
    errorCode,
    errorClass,
    category,
    categoryLabel: runtimeFailureCategoryLabel(category),
    message: redactRuntimeText(run.errorMessage ?? run.errorSummary ?? terminalEvent?.safeDetails?.reason ?? ""),
    failureTimestamp,
    attemptNumber: run.jobAttempt ?? run.attemptCount ?? lastFailedAttempt?.attempt ?? null,
    retryHistory: attempts,
    requestDurationMs: duration,
    checkpoint: run.checkpointCount,
    stack: stackFromEvent ?? null,
    requestId: terminalEvent?.requestId ?? run.traceId ?? null,
    retryable: metadataRetryable,
  };
}
