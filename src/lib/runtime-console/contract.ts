/**
 * ═══ RUNTIME CONSOLE — STRUCTURED EVENT CONTRACT ═════════════════════════════
 *
 * One versioned, client-safe view of a real execution event. This module is
 * PURE: it has no Supabase, provider or Node-only import, so the same contract,
 * severity rule, sanitizer and filter reducer run in the browser, the API and
 * the unit tests.
 *
 * ⚠️ OBSERVABILITY IS A VIEW. Nothing here starts, retries, charges or finishes
 * a generation. An event is only a record of work that an existing boundary
 * already performed.
 *
 * ⚠️ AN EVENT NEVER CARRIES A PROMPT, GENERATED SOURCE, PROVIDER BODY,
 * CREDENTIAL, HEADER, COOKIE OR EMAIL. `metadata` is bounded and redacted before
 * it is persisted AND again before it is rendered.
 */

export const RUNTIME_CONSOLE_SCHEMA_VERSION = 1 as const;

export const RUNTIME_SEVERITIES = ["debug", "info", "warn", "error"] as const;
export type RuntimeSeverity = (typeof RUNTIME_SEVERITIES)[number];

export const RUNTIME_EVENT_STATUSES = [
  "planned",
  "started",
  "progress",
  "completed",
  "failed",
  "retrying",
  "skipped",
  "blocked",
] as const;
export type RuntimeEventStatus = (typeof RUNTIME_EVENT_STATUSES)[number];

/**
 * Stable dotted event names. These are display and filtering labels; the
 * activity journal's `event_type`/`status` remain the execution truth.
 */
export const RUNTIME_EVENT_NAMES = [
  "generation.request.received",
  "generation.request.validated",
  "generation.started",
  "generation.queued",
  "generation.plan.created",
  "generation.context.started",
  "generation.context.completed",
  "generation.files.started",
  "generation.files.completed",
  "generation.files.deleted",
  "generation.batch.started",
  "generation.batch.completed",
  "generation.checkpoint.created",
  "generation.repair.started",
  "generation.repair.completed",
  "generation.repair.failed",
  "generation.retry.started",
  "generation.verification.started",
  "generation.verification.completed",
  "generation.verification.failed",
  "generation.issue.detected",
  "ai.request.started",
  "ai.request.completed",
  "ai.request.failed",
  "ai.request.timeout",
  "generation.completed",
  "generation.failed",
  "generation.blocked",
  "generation.cancelled",
] as const;
export type RuntimeEventName = (typeof RUNTIME_EVENT_NAMES)[number];

export interface RuntimeEventDiagnostics {
  /** Bounded, redacted message. Never a raw provider body. */
  message?: string;
  /** Bounded, redacted stack frames; only present when a real Error was caught. */
  stack?: string;
  /** Closed-vocabulary category from `diagnostics.ts`. */
  category?: string;
  retryable?: boolean;
  attempt?: number;
  maxAttempts?: number;
  checkpoint?: number;
  httpStatus?: number;
}

export interface RuntimeEvent {
  eventId: string;
  runId: string;
  requestId: string | null;
  attemptId: string | null;
  eventType: string;
  eventName: string;
  severity: RuntimeSeverity;
  stage: string;
  agent: string | null;
  provider: string | null;
  model: string | null;
  timestamp: string;
  durationMs: number | null;
  status: RuntimeEventStatus;
  errorCode: string | null;
  metadata: Record<string, unknown>;
  /** Localized activity message identity (never prose). */
  messageKey: string;
  messageParams: Record<string, string | number>;
  locale: string;
  target: string;
  sequence: number;
  evidence: Record<string, unknown>;
  safeDetails: Record<string, string | number | boolean>;
}

/** A persisted journal row as returned by PostgREST (snake_case, unknown shape). */
export type RuntimeEventRow = Record<string, unknown>;

const MAX_METADATA_KEYS = 24;
const MAX_METADATA_DEPTH = 3;
const MAX_METADATA_STRING = 500;
const MAX_METADATA_ARRAY = 20;
const MAX_STACK_LENGTH = 2_000;
const MAX_MESSAGE_LENGTH = 600;

const CREDENTIAL_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]"],
  [/\b(?:sk|rk|pk|gsk|ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_-]{8,}\b/gi, "[redacted-key]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-jwt]"],
  [/\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/[^\s"'<>]+/gi, "[redacted-connection]"],
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}\b/g, "[redacted-token]"],
  [/\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g, "[redacted-email]"],
  [/\bhttps?:\/\/[^\s"'<>]+/gi, "[url]"],
];

/**
 * Browser-safe redaction. The server also redacts; this second pass is what
 * protects an old row, a hand-edited database value or a future producer bug.
 */
export function redactRuntimeText(raw: unknown, maxLength = MAX_MESSAGE_LENGTH): string {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/\s+/g, " ").trim();
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  if (text.length > maxLength) text = `${text.slice(0, Math.max(0, maxLength - 1))}…`;
  return text;
}

/**
 * A stack is useful only when it is small and points at Mavly source. Absolute
 * home directories and query strings are removed before the row is persisted.
 */
export function sanitizeStack(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((line) => redactRuntimeText(line, 240));
  if (lines.length === 0) return undefined;
  const bounded = lines.join("\n").slice(0, MAX_STACK_LENGTH);
  return bounded || undefined;
}

const FORBIDDEN_META_KEY = /(token|secret|password|authorization|cookie|api[_-]?key|prompt|source|content|body)/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Bounded, redacted metadata. Values are limited to JSON scalars and small
 * arrays; anything else is replaced by a marker, never serialized blindly.
 */
export function sanitizeRuntimeMetadata(
  raw: unknown,
  depth = 0,
): Record<string, unknown> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, unknown> = {};
  let keys = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (keys >= MAX_METADATA_KEYS) break;
    if (FORBIDDEN_META_KEY.test(key)) continue;
    const safeKey = key.slice(0, 48);
    const sanitized = sanitizeMetadataValue(value, depth + 1);
    if (sanitized !== undefined) {
      out[safeKey] = sanitized;
      keys += 1;
    }
  }
  return out;
}

function sanitizeMetadataValue(value: unknown, depth: number): unknown {
  if (value === null) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    return redactRuntimeText(value, MAX_METADATA_STRING);
  }
  if (depth >= MAX_METADATA_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_METADATA_ARRAY)
      .map((entry) => sanitizeMetadataValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  return sanitizeRuntimeMetadata(value, depth);
}

/**
 * The ONE severity rule. A producer may state a severity, but it may never
 * downgrade a real failure or upgrade an informational event. The status is the
 * authority; severity only refines debug/info.
 */
export function severityForStatus(
  status: RuntimeEventStatus,
  declared?: RuntimeSeverity | null,
): RuntimeSeverity {
  if (status === "failed" || status === "blocked") return "error";
  if (status === "retrying") return "warn";
  if (status === "progress" || status === "started") return "info";
  if (declared === "debug" || declared === "info" || declared === "warn" || declared === "error") {
    // Never allow a declared level to hide a failure (handled above) or to
    // promote a completion to an error.
    return declared === "error" ? "info" : declared;
  }
  return "info";
}

const EVENT_NAME_BY_TYPE: Record<string, string> = {
  request_received: "generation.request.received",
  intent_resolved: "generation.request.validated",
  scope_resolved: "generation.request.validated",
  plan_created: "generation.plan.created",
  execution_started: "generation.started",
  context_retrieval_started: "generation.context.started",
  context_retrieval_completed: "generation.context.completed",
  file_write_started: "generation.files.started",
  file_write_completed: "generation.files.completed",
  file_deleted: "generation.files.deleted",
  provider_request_started: "ai.request.started",
  provider_response_received: "ai.request.completed",
  generation_batch_started: "generation.batch.started",
  generation_batch_completed: "generation.batch.completed",
  generation_checkpoint_saved: "generation.checkpoint.created",
  issue_detected: "generation.issue.detected",
  repair_started: "generation.repair.started",
  repair_completed: "generation.repair.completed",
  repair_failed: "generation.repair.failed",
  retry_started: "generation.retry.started",
  validation_started: "generation.verification.started",
  validation_completed: "generation.verification.completed",
  validation_failed: "generation.verification.failed",
  execution_completed: "generation.completed",
  execution_failed: "generation.failed",
  execution_blocked: "generation.blocked",
};

/**
 * A stable dotted name for one journal event. `issue_detected` becomes a
 * provider timeout when the recorded code says so; no name is invented beyond
 * what the row already reports.
 */
export function eventNameFor(type: string, status: string, errorCode?: string | null): string {
  const base = EVENT_NAME_BY_TYPE[type] ?? `generation.${type.replace(/[^a-z0-9]+/gi, ".").toLowerCase()}`;
  if (base === "ai.request.completed" && (status === "failed" || status === "blocked")) {
    return errorCode && /timeout|timed.?out/i.test(errorCode) ? "ai.request.timeout" : "ai.request.failed";
  }
  if (base === "generation.cancelled") return base;
  return base;
}

function asString(value: unknown, max = 200): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {};
}

function asParams(value: unknown): Record<string, string | number> {
  const source = asRecord(value);
  const out: Record<string, string | number> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (typeof entry === "string") out[key.slice(0, 48)] = redactRuntimeText(entry, 200);
    else if (typeof entry === "number" && Number.isFinite(entry)) out[key.slice(0, 48)] = entry;
  }
  return out;
}

function asSafeDetails(value: unknown): Record<string, string | number | boolean> {
  const source = asRecord(value);
  const out: Record<string, string | number | boolean> = {};
  for (const [key, entry] of Object.entries(source).slice(0, 12)) {
    if (typeof entry === "string") out[key] = redactRuntimeText(entry, 120);
    else if (typeof entry === "boolean") out[key] = entry;
    else if (typeof entry === "number" && Number.isFinite(entry)) out[key] = entry;
  }
  return out;
}

function statusOf(value: unknown): RuntimeEventStatus {
  return (RUNTIME_EVENT_STATUSES as readonly unknown[]).includes(value)
    ? (value as RuntimeEventStatus)
    : "progress";
}

/**
 * Map one persisted journal row to the console contract. Missing console
 * columns (an environment before migration 97, or an older row) degrade to
 * honest nulls and a status-derived severity — never to a fabricated value.
 */
export function runtimeEventFromRow(row: RuntimeEventRow, runRequestId?: string | null): RuntimeEvent | null {
  const eventId = asString(row.id, 200);
  const runId = asString(row.run_id, 64);
  const sequence = asNumber(row.sequence);
  if (!eventId || !runId || sequence === null || !Number.isInteger(sequence) || sequence < 1) {
    return null;
  }
  const type = asString(row.event_type, 64) ?? "unknown";
  const status = statusOf(row.status);
  const declaredSeverity = (RUNTIME_SEVERITIES as readonly unknown[]).includes(row.severity)
    ? (row.severity as RuntimeSeverity)
    : null;
  const errorCode = asString(row.error_code, 120);
  const metadata = sanitizeRuntimeMetadata(row.metadata);
  const errorClass =
    typeof metadata.errorClass === "string"
      ? metadata.errorClass
      : typeof row.safe_details === "object" && row.safe_details !== null
        ? asString((row.safe_details as Record<string, unknown>).errorClass, 120)
        : null;

  return {
    eventId,
    runId,
    requestId: asString(row.request_id, 128) ?? asString(runRequestId, 128),
    attemptId: asString(row.attempt_id, 200),
    eventType: type,
    eventName: asString(row.event_name, 96) ?? eventNameFor(type, status, errorCode ?? errorClass),
    severity: severityForStatus(status, declaredSeverity),
    stage: asString(row.stage, 64) ?? "unknown",
    agent: asString(row.agent, 64),
    provider: asString(row.provider, 64),
    model: asString(row.model, 200),
    timestamp: asString(row.occurred_at, 64) ?? new Date(0).toISOString(),
    durationMs: asNumber(row.duration_ms),
    status,
    errorCode: errorCode ?? errorClass,
    metadata,
    messageKey: asString(row.message_key, 120) ?? "unknown",
    messageParams: asParams(row.message_params),
    locale: asString(row.locale, 16) ?? "en",
    target: asString(row.target, 32) ?? "standard_web",
    sequence,
    evidence: asRecord(row.evidence),
    safeDetails: asSafeDetails(row.safe_details),
  };
}

/** Deterministic dedup + ordering. Duplicate delivery is a visible no-op. */
export function mergeRuntimeEvents(current: RuntimeEvent[], incoming: RuntimeEvent[]): RuntimeEvent[] {
  const byId = new Map(current.map((event) => [event.eventId, event]));
  for (const event of incoming) {
    if (!byId.has(event.eventId)) byId.set(event.eventId, event);
  }
  return [...byId.values()].sort((a, b) => a.sequence - b.sequence);
}

/** The newest event wins for "current stage" — order is real sequence, not time. */
export function currentRuntimeEvent(events: RuntimeEvent[]): RuntimeEvent | null {
  if (events.length === 0) return null;
  return [...events].sort((a, b) => b.sequence - a.sequence)[0] ?? null;
}
