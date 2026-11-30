/**
 * Durable activity journal access. Persistence happens BEFORE any live publish:
 * the client reads history first, then tails Realtime, so a disconnect never
 * loses an event.
 *
 * ⚠️ Writes are service-role only and never exposed to a browser. Reads use the
 * caller's RLS-scoped client, so a user can only see events for their own
 * conversations/projects. Missing migration 80 degrades to an honest no-op on
 * writes and an unavailable result on reads; it never fails a generation.
 * Migration 89 adds the atomic, lease-fenced sequence allocator used below.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { createSupabaseWorkerClient } from "@/lib/supabase/worker";
import { interpretAllocationResult, type AllocationOutcome } from "./allocation";
import {
  type AgentActivityEvent,
  validateAgentActivityEvent,
} from "./contract";

export const ACTIVITY_HISTORY_LIMIT = 200;
const MAX_HISTORY_LIMIT = 500;

export type ActivityStoreErrorCode =
  | "MIGRATION_REQUIRED"
  | "UNAVAILABLE"
  | "FORBIDDEN"
  | "SEQUENCE_STALE";

export type ActivityStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code: ActivityStoreErrorCode };

export interface ActivityWriteGuard {
  /** The worker lease token. A stale worker's activity write is refused in SQL. */
  leaseToken?: string | null;
  /** Inline runs are fenced by their immutable claim timestamp. */
  claimedAt?: string | null;
  /** Lease duration in seconds, used by SQL to reject an expired worker lease. */
  leaseSeconds?: number | null;
}

export interface ActivityAppendInput {
  event: AgentActivityEvent;
  guard?: ActivityWriteGuard;
}

export interface ActivityAppendResult {
  inserted: boolean;
  duplicate: boolean;
  sequence: number;
  id: string;
}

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

function isUuid(value: string | null | undefined): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

/**
 * Append one validated event through migration 89's atomic allocator.
 *
 * The RPC locks the run, checks its fencing guard, derives the next sequence
 * from the durable journal and inserts in one transaction. There is no
 * `upsert(ignoreDuplicates)` here: a duplicate id is resolved explicitly and
 * reported truthfully. A stale lease, stale attempt, stale sequence or failed
 * transport is a refusal, never a successful event.
 */
export async function appendAgentActivityEvent(
  input: ActivityAppendInput,
): Promise<ActivityStoreResult<ActivityAppendResult>> {
  const { event, guard } = input;
  const validation = validateAgentActivityEvent(event);
  if (!validation.ok) {
    return { ok: false, error: validation.errors.join("; "), code: "UNAVAILABLE" };
  }

  const client = createSupabaseWorkerClient();
  if (!client) {
    return { ok: false, error: "trusted execution client unavailable", code: "UNAVAILABLE" };
  }

  const legacyPayload = {
    p_run_id: event.runId,
    p_conversation_id: isUuid(event.conversationId) ? event.conversationId : null,
    p_project_id: event.projectId ?? null,
    p_sequence: event.sequence,
    p_step_id: event.stepId,
    p_parent_step_id: event.parentStepId,
    p_event_type: event.type,
    p_stage: event.stage,
    p_status: event.status,
    p_occurred_at: event.occurredAt,
    p_locale: event.locale,
    p_target: event.target,
    p_message_key: event.messageKey,
    p_message_params: event.messageParams ?? {},
    p_safe_details: event.safeDetails ?? {},
    p_evidence: event.evidence ?? {},
    p_lease_token: isUuid(guard?.leaseToken) ? guard!.leaseToken! : null,
    p_claimed_at: guard?.claimedAt ?? null,
    p_lease_seconds: Number.isInteger(guard?.leaseSeconds) ? guard!.leaseSeconds! : null,
  };

  /**
   * Migration 97 persists the console dimensions. When it is not applied yet,
   * `42883`/`PGRST202` identifies a missing function (not a failed write), and
   * the exact same event is written through migration 89's existing allocator.
   * The console then reports the richer fields as unavailable instead of the
   * whole activity journal going dark during a rolling deploy.
   */
  const richPayload = {
    ...legacyPayload,
    p_event_name: event.eventName ?? null,
    p_severity: event.severity ?? null,
    p_request_id: event.requestId ?? null,
    p_attempt_id: event.attemptId ?? null,
    p_agent: event.agent ?? null,
    p_provider: event.provider ?? null,
    p_model: event.model ?? null,
    p_duration_ms:
      typeof event.durationMs === "number" && Number.isFinite(event.durationMs)
        ? Math.max(0, Math.floor(event.durationMs))
        : null,
    p_error_code: event.errorCode ?? null,
    p_metadata: event.metadata ?? {},
  };

  type RpcResult = { data: unknown; error: { code?: string; message: string } | null };
  /**
   * Fall back to migration 89's allocator when the enriched RPC is missing, OR
   * when the enriched payload was rejected by a data constraint (a producer bug
   * or an unexpected value). Observability must degrade to the legacy journal
   * rather than lose the event entirely. Fencing/sequence refusals are NOT in
   * this list: they are real state, and the emitter must see them.
   */
  const LEGACY_FALLBACK_CODES = new Set([
    "42883", // undefined_function
    "PGRST202", // PostgREST: function/params not found
    "22023", // invalid_parameter_value
    "22P02", // invalid_text_representation
    "23502", // not_null_violation
    "23514", // check_violation
    "42804", // datatype_mismatch
  ]);

  let result = (await client.rpc("append_generation_runtime_event", richPayload)) as unknown as RpcResult;
  if (result.error && LEGACY_FALLBACK_CODES.has(result.error.code ?? "")) {
    result = (await client.rpc("append_agent_activity_event", legacyPayload)) as unknown as RpcResult;
  }
  const { data, error } = result;

  if (error) {
    // Missing RPC/columns is a deployment prerequisite, not a generation error.
    // A stale sequence is recoverable: the emitter re-reads the journal and
    // rebuilds the event with the current committed sequence.
    const code: ActivityStoreErrorCode =
      error.code === "42883" || error.code === "42P01" || error.code === "42703"
        ? "MIGRATION_REQUIRED"
        : error.code === "42501"
          ? "FORBIDDEN"
          : error.code === "P0001" && error.message.includes("SEQUENCE_STALE")
            ? "SEQUENCE_STALE"
            : "UNAVAILABLE";
    return { ok: false, error: error.message, code };
  }

  const outcome: AllocationOutcome = interpretAllocationResult(data, event.sequence);
  if (outcome.status === "rejected") {
    return {
      ok: false,
      error: outcome.reason ?? "activity sequence allocation was refused",
      code: "UNAVAILABLE",
    };
  }

  return {
    ok: true,
    data: {
      inserted: outcome.status === "inserted",
      duplicate: outcome.status === "duplicate",
      sequence: outcome.sequence!,
      id: event.id,
    },
  };
}

/**
 * Read the highest persisted sequence for a run. The worker client is used so a
 * resumed invocation can seed its proposed sequence from durable history; the
 * RPC remains the authority that decides the committed value.
 */
export async function latestActivitySequence(
  runId: string,
): Promise<ActivityStoreResult<number>> {
  const client = createSupabaseWorkerClient();
  if (!client) {
    return { ok: false, error: "trusted execution client unavailable", code: "UNAVAILABLE" };
  }
  const { data, error } = await client
    .from("agent_activity_events")
    .select("sequence")
    .eq("run_id", runId)
    .order("sequence", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) {
    const code = error.code === "42P01" || error.code === "42703" ? "MIGRATION_REQUIRED" : "UNAVAILABLE";
    return { ok: false, error: error.message, code };
  }
  return { ok: true, data: typeof data?.sequence === "number" ? data.sequence : 0 };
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
