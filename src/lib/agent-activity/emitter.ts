/**
 * The single activity emitter. Producers call `emitActivity` at real execution
 * boundaries; the emitter derives a proposed sequence from the durable journal,
 * validates the event, asks migration 89's atomic RPC to allocate and persist
 * it, and only then records a compact structured operator log line.
 *
 * ⚠️ There is NO in-process sequence Map. A worker restart, a resume on another
 * process or a lease-recovery retry cannot reset the sequence: the database
 * locks the run and allocates from persisted history.
 *
 * ⚠️ Emitting NEVER fails a generation. A missing migration, a stale lease or a
 * transport failure is logged and surfaced as an honest `ok: false` result.
 */

import { emitGenerationEvent } from "@/lib/observability/events";
import { nextSequenceFromHistory } from "./allocation";
import {
  buildAgentActivityEvent,
  type AgentActivityEvent,
  type AgentActivityEventType,
  type AgentActivityStatus,
  type AgentActivityTarget,
  type AgentActivityEvidence,
} from "./contract";
import {
  appendAgentActivityEvent,
  latestActivitySequence,
  type ActivityWriteGuard,
} from "./store";

export interface ActivityProducerContext {
  runId: string;
  conversationId: string | null;
  projectId: string | null;
  locale: string;
  target: AgentActivityTarget;
  /** Originating request correlation id (project_runs.trace_id). */
  requestId?: string | null;
  /** Passed through to the fenced SQL write; never logged. */
  guard?: ActivityWriteGuard;
}

export interface EmitActivityInput {
  type: AgentActivityEventType;
  stage: string;
  status: AgentActivityStatus;
  messageKey: string;
  messageParams?: Record<string, string | number>;
  safeDetails?: Record<string, string | number | boolean>;
  evidence?: AgentActivityEvidence;
  stepId?: string | null;
  parentStepId?: string | null;

  // Runtime Console dimensions. Optional so every existing producer keeps
  // compiling and emits an honest absence instead of a fabricated value.
  severity?: AgentActivityEvent["severity"];
  eventName?: string | null;
  requestId?: string | null;
  attemptId?: string | null;
  agent?: string | null;
  provider?: string | null;
  model?: string | null;
  durationMs?: number | null;
  errorCode?: string | null;
  metadata?: Record<string, unknown>;
}

export interface ActivityEmitResult {
  ok: boolean;
  /** True only when the database committed a new event. */
  inserted: boolean;
  /** True when the exact event was already persisted (acknowledged replay). */
  duplicate: boolean;
  event: AgentActivityEvent | null;
  reason?: string;
}

/** Bounded re-reads when another writer committed between proposal and RPC. */
const MAX_SEQUENCE_ATTEMPTS = 3;

function buildEvent(
  context: ActivityProducerContext,
  input: EmitActivityInput,
  sequence: number,
): AgentActivityEvent {
  return buildAgentActivityEvent({
    runId: context.runId,
    conversationId: context.conversationId,
    projectId: context.projectId,
    sequence,
    stepId: input.stepId ?? null,
    parentStepId: input.parentStepId ?? null,
    type: input.type,
    stage: input.stage,
    status: input.status,
    locale: context.locale,
    target: context.target,
    messageKey: input.messageKey,
    messageParams: input.messageParams,
    safeDetails: input.safeDetails,
    evidence: input.evidence,
    severity: input.severity,
    eventName: input.eventName,
    requestId: input.requestId ?? context.requestId ?? null,
    attemptId: input.attemptId,
    agent: input.agent,
    provider: input.provider,
    model: input.model,
    durationMs: input.durationMs,
    errorCode: input.errorCode,
    metadata: input.metadata,
  });
}

function unavailable(
  context: ActivityProducerContext,
  input: EmitActivityInput,
  event: AgentActivityEvent | null,
  reason: string,
): ActivityEmitResult {
  console.warn("[agent-activity] event not persisted", {
    runId: context.runId,
    id: event?.id ?? null,
    code: reason,
  });
  emitGenerationEvent("generation.agent_activity_unavailable", {
    runId: context.runId,
    projectId: context.projectId,
    stage: input.stage,
    status: reason,
  });
  return { ok: false, inserted: false, duplicate: false, event, reason };
}

/**
 * Emit one grounded activity event. The returned event is the event the
 * allocator accepted; `ok/inserted/duplicate` describe what it actually did.
 */
export async function emitActivity(
  context: ActivityProducerContext,
  input: EmitActivityInput,
): Promise<ActivityEmitResult> {
  for (let attempt = 0; attempt < MAX_SEQUENCE_ATTEMPTS; attempt += 1) {
    const latest = await latestActivitySequence(context.runId);
    if ("code" in latest) return unavailable(context, input, null, latest.code);

    const sequence = nextSequenceFromHistory([{ sequence: latest.data }]);
    let event: AgentActivityEvent;
    try {
      event = buildEvent(context, input, sequence);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "invalid activity event";
      console.warn("[agent-activity] refused to emit an invalid event", reason);
      return { ok: false, inserted: false, duplicate: false, event: null, reason };
    }

    const stored = await appendAgentActivityEvent({ event, guard: context.guard });
    if ("code" in stored) {
      // Another writer won this sequence. Re-read and rebuild the SAME event at
      // the new committed sequence; only a bounded number of retries is allowed.
      if (stored.code === "SEQUENCE_STALE" && attempt + 1 < MAX_SEQUENCE_ATTEMPTS) continue;
      return unavailable(context, input, event, stored.code);
    }

    // Structured operator log. No message text, no params, no file body, no lease.
    emitGenerationEvent("generation.agent_activity", {
      runId: event.runId,
      projectId: event.projectId,
      conversationId: event.conversationId,
      stage: event.stage,
      status: event.status,
      attempt: event.evidence?.attempt ?? null,
      // A terminal `stage: completion / status: blocked` line must carry its
      // reason. Without this the only machine-readable class lived in a separate
      // event, so operators could not tell which precondition blocked completion.
      errorClass:
        typeof event.safeDetails?.errorClass === "string"
          ? event.safeDetails.errorClass
          : null,
    });
    return {
      ok: true,
      inserted: stored.data.inserted,
      duplicate: stored.data.duplicate,
      event,
    };
  }

  return unavailable(context, input, null, "SEQUENCE_STALE");
}
