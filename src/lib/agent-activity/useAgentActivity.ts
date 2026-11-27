"use client";

/**
 * Client-side activity timeline state: durable history first, live tail second,
 * cursor backfill on reconnect. Events are deduplicated by their deterministic
 * id and kept bounded so a long run cannot grow the client array forever.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  subscribeToAgentActivity,
  type ActivityRealtimeStatus,
} from "./realtime";
import type { AgentActivityEvent } from "./contract";

const MAX_TIMELINE_EVENTS = 300;

export interface UseAgentActivityResult {
  events: AgentActivityEvent[];
  status: ActivityRealtimeStatus | "OFFLINE";
  available: boolean;
  error: string | null;
  /** Re-fetch history after the cursor; used on reconnect and manual retry. */
  refresh: () => Promise<void>;
}

function rowToEvent(row: Record<string, unknown>): AgentActivityEvent | null {
  const id = row.id;
  const runId = row.run_id;
  const sequence = row.sequence;
  if (typeof id !== "string" || typeof runId !== "string" || typeof sequence !== "number") return null;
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

function mergeEvents(current: AgentActivityEvent[], incoming: AgentActivityEvent[]): AgentActivityEvent[] {
  const byId = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  return [...byId.values()]
    .sort((a, b) => a.sequence - b.sequence)
    .slice(-MAX_TIMELINE_EVENTS);
}

export function useAgentActivity(runId: string | null, language?: string | null): UseAgentActivityResult {
  const [events, setEvents] = useState<AgentActivityEvent[]>([]);
  const [status, setStatus] = useState<ActivityRealtimeStatus | "OFFLINE">("OFFLINE");
  const [available, setAvailable] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const cursorRef = useRef(0);
  const runIdRef = useRef(runId);
  runIdRef.current = runId;

  const refresh = useCallback(async () => {
    const currentRun = runIdRef.current;
    if (!currentRun) return;
    try {
      const response = await fetch(`/api/agent-activity?runId=${encodeURIComponent(currentRun)}&after=${cursorRef.current}`, {
        cache: "no-store",
      });
      const body = (await response.json()) as {
        ok: boolean;
        data?: { events?: Record<string, unknown>[]; nextCursor?: number };
        code?: string;
        error?: string;
      };
      if (runIdRef.current !== currentRun) return;
      if (!response.ok || !body.ok || !body.data) {
        setAvailable(false);
        setError(body.error ?? "Activity history is unavailable.");
        return;
      }
      const parsed = (body.data.events ?? [])
        .map(rowToEvent)
        .filter((event): event is AgentActivityEvent => event !== null);
      setAvailable(true);
      setError(null);
      if (parsed.length === 0) return;
      setEvents((current) => mergeEvents(current, parsed));
      const next = body.data?.nextCursor;
      if (typeof next === "number" && next > cursorRef.current) cursorRef.current = next;
    } catch {
      setAvailable(false);
      setError("Activity history could not be loaded.");
    }
  }, []);

  useEffect(() => {
    setEvents([]);
    cursorRef.current = 0;
    setError(null);
    if (!runId) {
      setStatus("OFFLINE");
      return;
    }
    void refresh();

    const release = subscribeToAgentActivity({
      onEvent: ({ row }) => {
        const event = rowToEvent(row);
        if (!event || event.runId !== runId) return;
        setEvents((current) => mergeEvents(current, [event]));
        if (event.sequence > cursorRef.current) cursorRef.current = event.sequence;
      },
      onStatus: (nextStatus) => {
        setStatus(nextStatus);
        // A reconnect means events may have been missed while disconnected.
        if (nextStatus === "SUBSCRIBED") void refresh();
        if (nextStatus === "CHANNEL_ERROR" || nextStatus === "TIMED_OUT" || nextStatus === "CLOSED") {
          void refresh(); // authenticated polling fallback
        }
      },
    });

    return () => {
      release();
    };
  }, [runId, refresh, language]);

  return { events, status, available, error, refresh };
}
