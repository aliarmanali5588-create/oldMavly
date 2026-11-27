"use client";

/**
 * Live activity tail, following the established admin-notification Realtime
 * pattern: one shared channel, explicit auth, dedup by row id, exponential
 * reconnect, and history reconciliation on SUBSCRIBED. The channel is a VIEW
 * of execution; it never drives the worker.
 */

import type { RealtimeChannel, SupabaseClient } from "@supabase/supabase-js";

import { getSupabaseBrowserClient } from "@/lib/supabase/client";

const CHANNEL_NAME = "mavly-agent-activity";
const MAX_RECONNECT_DELAY_MS = 30_000;
const DISPOSE_GRACE_MS = 1_000;

export type ActivityRealtimeStatus =
  | "CONNECTING"
  | "SUBSCRIBING"
  | "SUBSCRIBED"
  | "CHANNEL_ERROR"
  | "TIMED_OUT"
  | "CLOSED";

export interface ActivityRealtimeEvent {
  event: "INSERT" | "UPDATE";
  row: Record<string, unknown>;
}

type Listener = {
  onEvent: (event: ActivityRealtimeEvent) => void;
  onStatus: (status: ActivityRealtimeStatus) => void;
};

type Shared = {
  supabase: SupabaseClient;
  channel: RealtimeChannel | null;
  listeners: Set<Listener>;
  status: ActivityRealtimeStatus;
  reconnectAttempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  disposeTimer: ReturnType<typeof setTimeout> | null;
  opening: boolean;
  generation: number;
  disposed: boolean;
};

let shared: Shared | null = null;
/** Duplicate INSERT suppression, bounded to avoid unbounded client memory. */
const receivedIds = new Set<string>();
const MAX_RECEIVED_IDS = 2_000;

function rememberId(id: string): boolean {
  if (receivedIds.has(id)) return false;
  if (receivedIds.size >= MAX_RECEIVED_IDS) {
    const oldest = receivedIds.values().next().value;
    if (oldest) receivedIds.delete(oldest);
  }
  receivedIds.add(id);
  return true;
}

function notifyStatus(state: Shared, status: ActivityRealtimeStatus): void {
  state.status = status;
  for (const listener of state.listeners) {
    try {
      listener.onStatus(status);
    } catch {
      // A broken listener must not break the shared channel.
    }
  }
}

function rowFromPayload(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object") return null;
  const record = payload as { new?: unknown };
  if (!record.new || typeof record.new !== "object") return null;
  return record.new as Record<string, unknown>;
}

function scheduleReconnect(state: Shared, reason: string): void {
  if (state.disposed || state.listeners.size === 0 || state.reconnectTimer) return;
  state.reconnectAttempt += 1;
  const delay = Math.min(
    MAX_RECONNECT_DELAY_MS,
    1_000 * 2 ** Math.min(state.reconnectAttempt - 1, 5),
  );
  console.warn("[agent activity] realtime reconnect", { reason, delay });
  state.reconnectTimer = setTimeout(() => {
    state.reconnectTimer = null;
    void open(state);
  }, delay);
}

async function open(state: Shared): Promise<void> {
  if (state.disposed || state.opening || state.channel) return;
  state.opening = true;
  const generation = state.generation;
  notifyStatus(state, "CONNECTING");

  try {
    // Explicit auth before subscribing avoids the auth-hydration race that
    // silently drops RLS-filtered events.
    const { data } = await state.supabase.auth.getSession();
    if (state.disposed || generation !== state.generation) return;
    if (data.session) {
      await state.supabase.realtime.setAuth(data.session.access_token);
    }
    if (state.disposed || generation !== state.generation) return;

    notifyStatus(state, "SUBSCRIBING");
    const channel = state.supabase
      .channel(CHANNEL_NAME)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "agent_activity_events",
        },
        (payload) => {
          if (state.disposed || generation !== state.generation) return;
          const row = rowFromPayload(payload);
          if (!row) return;
          const id = typeof row.id === "string" ? row.id : null;
          const eventType = payload.eventType as "INSERT" | "UPDATE";
          if (id && eventType === "INSERT" && !rememberId(id)) return;
          for (const listener of state.listeners) {
            try {
              listener.onEvent({ event: eventType, row });
            } catch {
              // Ignore a broken listener.
            }
          }
        },
      )
      .subscribe((status) => {
        if (state.disposed || generation !== state.generation) return;
        if (status === "SUBSCRIBED") {
          state.reconnectAttempt = 0;
          notifyStatus(state, "SUBSCRIBED");
        } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          notifyStatus(state, status);
          scheduleReconnect(state, status);
        } else if (status === "CLOSED") {
          notifyStatus(state, "CLOSED");
          scheduleReconnect(state, "CLOSED");
        }
      });

    state.channel = channel;
  } catch (error) {
    console.warn("[agent activity] realtime setup failed", error);
    notifyStatus(state, "CHANNEL_ERROR");
    scheduleReconnect(state, "setup failed");
  } finally {
    state.opening = false;
  }
}

/**
 * Subscribe to the shared activity channel. The returned function releases
 * this listener; the channel itself closes after a short grace period when the
 * last listener leaves.
 */
export function subscribeToAgentActivity(listener: Listener): () => void {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) {
    listener.onStatus("CHANNEL_ERROR");
    return () => {};
  }

  if (!shared || shared.disposed) {
    shared = {
      supabase,
      channel: null,
      listeners: new Set(),
      status: "CONNECTING",
      reconnectAttempt: 0,
      reconnectTimer: null,
      disposeTimer: null,
      opening: false,
      generation: 0,
      disposed: false,
    };
  }

  const state = shared;
  if (state.disposeTimer) {
    clearTimeout(state.disposeTimer);
    state.disposeTimer = null;
  }
  state.listeners.add(listener);
  if (state.status !== "CONNECTING" && state.status !== "SUBSCRIBING") {
    listener.onStatus(state.status);
  }
  void open(state);

  return () => {
    state.listeners.delete(listener);
    if (state.listeners.size > 0) return;
    if (state.disposeTimer) clearTimeout(state.disposeTimer);
    state.disposeTimer = setTimeout(() => {
      if (state.listeners.size > 0) return;
      state.disposed = true;
      state.generation += 1;
      if (state.reconnectTimer) clearTimeout(state.reconnectTimer);
      if (state.channel) void state.supabase.removeChannel(state.channel);
      state.channel = null;
      if (shared === state) shared = null;
    }, DISPOSE_GRACE_MS);
  };
}
