/**
 * Durable activity journal access. Persistence happens BEFORE any live publish:
 * the client reads history first, then tails Realtime, so a disconnect never
 * loses an event.
 *
 * ⚠️ Writes are service-role only and never exposed to a browser. Reads use the
 * caller's RLS-scoped client, so a user can only see events for their own
 * conversations/projects. Missing migration 80 degrades to an honest no-op on
 * writes and an unavailable result on reads; it never fails a generation.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { createSupabaseWorkerClient } from "@/lib/supabase/worker";
import {
  type AgentActivityEvent,
  validateAgentActivityEvent,
} from "./contract";

export const ACTIVITY_HISTORY_LIMIT = 200;
const MAX_HISTORY_LIMIT = 500;

export type ActivityStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code: "MIGRATION_REQUIRED" | "UNAVAILABLE" | "FORBIDDEN" };

function rowToEvent(row: Record<string, unknown>): AgentActivityEvent | null {
  const id = row.id;
  const runId = row.run_id;
  const sequence = row.sequence;
  if (typeof id !== "string" || typeof runId !== "string" || typeof sequence !== "number") {
    return null;
  }
  return {
    id,
    schemaVersion: typeof row.schema_version === "number" ? row.schema_version : 1,
    runId,
    conversationId: typeof row.conversation_id === "string" ? row.conversation_id : null,
    projectId: typeof row.project_id === "string" ? row.project_id : null,
    sequence,
    stepId: typeof row.step_id === "string" ? row.step_id : null,
    parentStepId: typeof row.parent_step_id === "string" ? row.parent_step_id : null,
    type: row.event_type as AgentActivityEvent["type"],
    stage: String(row.stage ?? ""),
    status: row.status as AgentActivityEvent["status"],
    occurredAt: String(row.occurred_at ?? new Date().toISOString()),
    locale: String(row.locale ?? "en"),
    target: row.target as AgentActivityEvent["target"],
    messageKey: String(row.message_key ?? ""),
    messageParams: (row.message_params ?? {}) as Record<string, string | number>,
    safeDetails: (row.safe_details ?? {}) as Record<string, string | number | boolean>,
    evidence: (row.evidence ?? {}) as AgentActivityEvent["evidence"],
  };
}

/**
 * Append one validated event. Deterministic IDs make duplicate delivery a
 * no-op at the database primary key, so a worker retry can never produce two
 * visible completed rows.
 */
export async function appendAgentActivityEvent(
  event: AgentActivityEvent,
): Promise<ActivityStoreResult<{ inserted: boolean }>> {
  const validation = validateAgentActivityEvent(event);
  if (!validation.ok) {
    return { ok: false, error: validation.errors.join("; "), code: "UNAVAILABLE" };
  }

  const client = createSupabaseWorkerClient();
  if (!client) {
    return { ok: false, error: "trusted execution client unavailable", code: "UNAVAILABLE" };
  }

  const { error } = await client.from("agent_activity_events").upsert(
    {
      id: event.id,
      schema_version: event.schemaVersion,
      run_id: event.runId,
      conversation_id: event.conversationId,
      project_id: event.projectId,
      sequence: event.sequence,
      step_id: event.stepId,
      parent_step_id: event.parentStepId,
      event_type: event.type,
      stage: event.stage,
      status: event.status,
      occurred_at: event.occurredAt,
      locale: event.locale,
      target: event.target,
      message_key: event.messageKey,
      message_params: event.messageParams ?? {},
      safe_details: event.safeDetails ?? {},
      evidence: event.evidence ?? {},
    },
    { onConflict: "id", ignoreDuplicates: true },
  );

  if (error) {
    // A missing relation is a deployment prerequisite, not a generation error.
    const code = error.code === "42P01" || error.code === "42703" ? "MIGRATION_REQUIRED" : "UNAVAILABLE";
    return { ok: false, error: error.message, code };
  }
  return { ok: true, data: { inserted: true } };
}

/**
 * Read a bounded history page after a cursor. `afterSequence` is the last
 * sequence the client already has; results are always ascending so the UI can
 * append without reordering.
 */
export async function listAgentActivityEvents(input: {
  client: SupabaseClient;
  runId: string;
  afterSequence?: number;
  limit?: number;
}): Promise<ActivityStoreResult<AgentActivityEvent[]>> {
  const limit = Math.min(MAX_HISTORY_LIMIT, Math.max(1, input.limit ?? ACTIVITY_HISTORY_LIMIT));

  let query = input.client
    .from("agent_activity_events")
    .select("*")
    .eq("run_id", input.runId)
    .order("sequence", { ascending: true })
    .limit(limit);

  if (input.afterSequence !== undefined && Number.isFinite(input.afterSequence)) {
    query = query.gt("sequence", input.afterSequence);
  }

  const { data, error } = await query;
  if (error) {
    const code = error.code === "42P01" || error.code === "42703" ? "MIGRATION_REQUIRED" : "UNAVAILABLE";
    return { ok: false, error: error.message, code };
  }

  const events = (data ?? [])
    .map((row) => rowToEvent(row as Record<string, unknown>))
    .filter((event): event is AgentActivityEvent => event !== null);
  return { ok: true, data: events };
}
