/**
 * The single activity emitter. Producers call `emitActivity` at real execution
 * boundaries; the emitter assigns a monotonic sequence, validates the event,
 * persists it BEFORE any live publish, and records a compact structured log
 * line through the existing observability allowlist.
 *
 * ⚠️ Emitting NEVER fails a generation. A missing migration or a transport
 * failure is logged and surfaced as an honest `available: false` result.
 */

import { emitGenerationEvent } from "@/lib/observability/events";
import {
  buildAgentActivityEvent,
  type AgentActivityEvent,
  type AgentActivityEventType,
  type AgentActivityStatus,
  type AgentActivityTarget,
  type AgentActivityEvidence,
} from "./contract";
import { appendAgentActivityEvent } from "./store";

export interface ActivityProducerContext {
  runId: string;
  conversationId: string | null;
  projectId: string | null;
  locale: string;
  target: AgentActivityTarget;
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
}

export interface ActivityEmitResult {
  ok: boolean;
  event: AgentActivityEvent | null;
  reason?: string;
}

/** One sequence counter per run. A resumed run continues from its last event. */
const sequences = new Map<string, number>();

/** Seed the counter from persisted history so a resumed worker never repeats a sequence. */
export function seedActivitySequence(runId: string, lastSequence: number): void {
  const current = sequences.get(runId) ?? 0;
  if (lastSequence > current) sequences.set(runId, lastSequence);
}

export function nextActivitySequence(runId: string): number {
  const next = (sequences.get(runId) ?? 0) + 1;
  sequences.set(runId, next);
  return next;
}

/** Release a finished run's counter. Safe to call from a terminal boundary. */
export function clearActivitySequence(runId: string): void {
  sequences.delete(runId);
}

/**
 * Emit one grounded activity event. Persistence is awaited so a reconnecting
 * client can always replay it from the journal.
 */
export async function emitActivity(
  context: ActivityProducerContext,
  input: EmitActivityInput,
): Promise<ActivityEmitResult> {
  let event: AgentActivityEvent;
  try {
    event = buildAgentActivityEvent({
      runId: context.runId,
      conversationId: context.conversationId,
      projectId: context.projectId,
      sequence: nextActivitySequence(context.runId),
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
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : "invalid activity event";
    console.warn("[agent-activity] refused to emit an invalid event", reason);
    return { ok: false, event: null, reason };
  }

  const stored = await appendAgentActivityEvent(event);
  if ("code" in stored) {
    // The event is still logged so operators see the gap; generation continues.
    console.warn("[agent-activity] event not persisted", {
      id: event.id,
      code: stored.code,
    });
    emitGenerationEvent("generation.agent_activity_unavailable", {
      runId: event.runId,
      projectId: event.projectId,
      stage: event.stage,
      status: stored.code,
    });
    return { ok: false, event, reason: stored.code };
  }

  // Structured operator log. No message text, no params, no file body.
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
  return { ok: true, event };
}
