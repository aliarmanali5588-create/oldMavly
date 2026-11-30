/**
 * ═══ AGENT ACTIVITY EVENT CONTRACT ═════════════════════════════════════════
 *
 * ONE versioned, strongly typed contract for truthful, user-visible execution
 * activity. Every event corresponds to a real server-side operation: a planner
 * call that returned, a fenced batch write that committed, a provider attempt
 * that was dispatched, a verification that actually ran.
 *
 * ⚠️ THERE IS NO NARRATION MODEL CALL AND NO SECOND PIPELINE. Producers are the
 * existing execution boundaries in `run-agent.ts` / `agent.ts`. This module only
 * describes and validates what those boundaries already know.
 *
 * ⚠️ `messageKey` IS A STABLE IDENTIFIER, NOT ENGLISH PROSE. The renderer maps it
 * through the existing localization layer, so a Hindi or Arabic user reads the
 * same fact in their own language. Never parse `messageKey` to infer state, and
 * never put a file path or command inside it — those travel in `messageParams`
 * and stay untranslated.
 */

export const AGENT_ACTIVITY_SCHEMA_VERSION = 1 as const;

/**
 * Only event types with a real producer are listed. A type that cannot be
 * emitted truthfully in this codebase is deliberately absent.
 */
export const AGENT_ACTIVITY_EVENT_TYPES = [
  // Request and orchestration
  "request_received",
  "intent_resolved",
  "scope_resolved",
  "plan_created",
  "execution_started",
  // Context and files
  "context_retrieval_started",
  "context_retrieval_completed",
  "file_write_started",
  "file_write_completed",
  "file_deleted",
  // AI execution
  "provider_request_started",
  "provider_response_received",
  "generation_batch_started",
  "generation_batch_completed",
  "generation_checkpoint_saved",
  // Error recovery
  "issue_detected",
  "repair_started",
  "repair_completed",
  "repair_failed",
  "retry_started",
  // Verification and completion
  "validation_started",
  "validation_completed",
  "validation_failed",
  "execution_completed",
  "execution_failed",
  "execution_blocked",
] as const;

export type AgentActivityEventType = (typeof AGENT_ACTIVITY_EVENT_TYPES)[number];

export const AGENT_ACTIVITY_STATUSES = [
  "planned",
  "started",
  "progress",
  "completed",
  "failed",
  "retrying",
  "skipped",
  "blocked",
] as const;

export type AgentActivityStatus = (typeof AGENT_ACTIVITY_STATUSES)[number];

/** The generation target that owns the run. Never inferred from the timeline. */
export type AgentActivityTarget = "standard_web" | "immersive_3d_web" | "android_app" | "conversation";

export interface AgentActivityEvidence {
  /** A real provider request id, when the provider returned one. */
  operationId?: string;
  /** A real file path the operation touched. */
  filePath?: string;
  /** The real attempt number for a retry/repair. */
  attempt?: number;
  /** A real verification or checkpoint identifier. */
  verificationId?: string;
}

export interface AgentActivityEvent {
  /** Stable, deterministic id: `${runId}:${sequence}`. Idempotent by construction. */
  id: string;
  schemaVersion: number;

  runId: string;
  conversationId: string | null;
  projectId: string | null;

  /** Monotonic within a run, starting at 1. */
  sequence: number;
  stepId: string | null;
  parentStepId: string | null;

  type: AgentActivityEventType;
  /** Coarse grouping for the UI: planning, context, files, provider, recovery, verification. */
  stage: string;
  status: AgentActivityStatus;

  occurredAt: string;
  /** The conversation language this event is rendered in. */
  locale: string;
  target: AgentActivityTarget;

  /** Stable identifier resolved through the localization layer. */
  messageKey: string;
  /** Interpolation values. Paths, counts and names stay untranslated. */
  messageParams?: Record<string, string | number>;

  /** Bounded, redacted detail safe to show a user. */
  safeDetails?: Record<string, string | number | boolean>;

  evidence?: AgentActivityEvidence;

  // ── Runtime Console dimensions (migration 97) ─────────────────────────────
  // All optional: an existing producer that does not yet know one of these
  // columns emits an honest absence, never a fabricated value.
  /** Console log level. The status still wins for failure visibility. */
  severity?: "debug" | "info" | "warn" | "error";
  /** Stable dotted label, e.g. `ai.request.completed`. */
  eventName?: string | null;
  /** Originating request correlation id (project_runs.trace_id). */
  requestId?: string | null;
  /** Provider-attempt or invocation-attempt identity, when one exists. */
  attemptId?: string | null;
  /** The role that performed the work, when a real role exists. */
  agent?: string | null;
  /** The provider boundary, when a real provider call occurred. */
  provider?: string | null;
  /** The model actually used, when known. */
  model?: string | null;
  /** Measured duration of the operation this event describes. */
  durationMs?: number | null;
  /** Machine-readable failure code, only when this event records a failure. */
  errorCode?: string | null;
  /** Bounded, redacted diagnostic metadata. */
  metadata?: Record<string, unknown>;
}

/** Validation result for one event. Producers must not emit an invalid event. */
export interface AgentActivityValidation {
  ok: boolean;
  errors: string[];
}

const MAX_PARAM_LENGTH = 200;
const MAX_DETAIL_KEYS = 12;

/** Reject anything that could leak a credential or an unbounded blob. */
const FORBIDDEN_DETAIL_KEY = /(token|secret|key|password|authorization|cookie|prompt|stack)/i;
const FORBIDDEN_VALUE = /(bearer\s|sk-[a-z0-9]|service_role|eyJ[a-z0-9_-]{10,})/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Validate one event against the contract. Deterministic and side-effect free.
 * `sequence` must be a positive integer and `id` must match the run/sequence
 * pair so a duplicate delivery can never create a second visible row.
 */
export function validateAgentActivityEvent(event: AgentActivityEvent): AgentActivityValidation {
  const errors: string[] = [];

  if (!isNonEmptyString(event.id)) errors.push("missing id");
  if (!isNonEmptyString(event.runId)) errors.push("missing runId");
  if (!Number.isInteger(event.sequence) || event.sequence < 1) errors.push("sequence must be a positive integer");
  if (event.id !== `${event.runId}:${event.sequence}`) errors.push("id must equal runId:sequence");
  if (!(AGENT_ACTIVITY_EVENT_TYPES as readonly string[]).includes(event.type)) errors.push(`unknown type: ${event.type}`);
  if (!(AGENT_ACTIVITY_STATUSES as readonly string[]).includes(event.status)) errors.push(`unknown status: ${event.status}`);
  if (!isNonEmptyString(event.stage)) errors.push("missing stage");
  if (!isNonEmptyString(event.messageKey)) errors.push("missing messageKey");
  if (!isNonEmptyString(event.locale)) errors.push("missing locale");
  if (!isNonEmptyString(event.occurredAt)) errors.push("missing occurredAt");
  if (event.projectId !== null && !isNonEmptyString(event.projectId)) errors.push("projectId must be null or a string");
  if (event.conversationId !== null && !isNonEmptyString(event.conversationId)) {
    errors.push("conversationId must be null or a string");
  }

  for (const [name, value] of Object.entries(event.messageParams ?? {})) {
    if (typeof value === "string" && value.length > MAX_PARAM_LENGTH) {
      errors.push(`messageParams.${name} exceeds ${MAX_PARAM_LENGTH} chars`);
    }
    if (typeof value === "string" && FORBIDDEN_VALUE.test(value)) {
      errors.push(`messageParams.${name} looks like a credential`);
    }
  }

  const details = Object.entries(event.safeDetails ?? {});
  if (details.length > MAX_DETAIL_KEYS) errors.push(`safeDetails exceeds ${MAX_DETAIL_KEYS} keys`);
  for (const [name, value] of details) {
    if (FORBIDDEN_DETAIL_KEY.test(name)) errors.push(`safeDetails.${name} is a forbidden field`);
    if (typeof value === "string" && (value.length > MAX_PARAM_LENGTH || FORBIDDEN_VALUE.test(value))) {
      errors.push(`safeDetails.${name} is unsafe`);
    }
  }

  // ── Runtime Console dimensions (migration 97) ─────────────────────────────
  if (event.severity !== undefined && !["debug", "info", "warn", "error"].includes(event.severity)) {
    errors.push(`unknown severity: ${String(event.severity)}`);
  }
  if (event.durationMs !== undefined && event.durationMs !== null) {
    if (!Number.isFinite(event.durationMs) || event.durationMs < 0) {
      errors.push("durationMs must be a non-negative number");
    }
  }
  for (const field of ["eventName", "requestId", "attemptId", "agent", "provider", "model", "errorCode"] as const) {
    const value = event[field];
    if (value !== undefined && value !== null) {
      if (typeof value !== "string" || value.length === 0 || value.length > 200) {
        errors.push(`${field} must be null or a bounded string`);
      }
    }
  }
  if (event.metadata !== undefined) {
    if (typeof event.metadata !== "object" || event.metadata === null || Array.isArray(event.metadata)) {
      errors.push("metadata must be an object");
    } else if (JSON.stringify(event.metadata).length > 8_000) {
      errors.push("metadata exceeds its bound");
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Build a validated event. Throws on an invalid shape so a producer bug is loud. */
export function buildAgentActivityEvent(
  input: Omit<AgentActivityEvent, "id" | "schemaVersion" | "occurredAt"> & { occurredAt?: string },
): AgentActivityEvent {
  const event: AgentActivityEvent = {
    ...input,
    id: `${input.runId}:${input.sequence}`,
    schemaVersion: AGENT_ACTIVITY_SCHEMA_VERSION,
    occurredAt: input.occurredAt ?? new Date().toISOString(),
  };
  const validation = validateAgentActivityEvent(event);
  if (!validation.ok) {
    throw new Error(`Invalid agent activity event: ${validation.errors.join("; ")}`);
  }
  return event;
}

/** Terminal statuses never transition back to an active one. */
export function isTerminalStatus(status: AgentActivityStatus): boolean {
  return status === "completed" || status === "failed" || status === "blocked" || status === "skipped";
}

/**
 * A step that already reached a terminal state must not be silently reopened.
 * This is what stops a failed build from being displayed as completed later.
 */
export function canTransition(from: AgentActivityStatus, to: AgentActivityStatus): boolean {
  if (!isTerminalStatus(from)) return true;
  if (from === "completed") return false;
  // A failed/blocked step may only move to retrying (a real new attempt).
  return to === "retrying";
}
