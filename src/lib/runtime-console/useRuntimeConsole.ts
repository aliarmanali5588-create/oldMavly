"use client";

/**
 * ═══ RUNTIME CONSOLE — CLIENT STATE ══════════════════════════════════════════
 *
 * Durable history first, live tail second, exactly like the existing activity
 * timeline. The snapshot endpoint is the source of truth; Realtime is only a
 * delivery channel. A reconnect (or any channel error) triggers a cursor
 * re-read so a missed INSERT is recovered instead of lost.
 *
 * This module never writes, never retries a generation and never calls a
 * provider. It is a read view of rows the pipeline already persisted.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { subscribeToAgentActivity, type ActivityRealtimeStatus } from "@/lib/agent-activity/realtime";
import {
  mergeRuntimeEvents,
  runtimeEventFromRow,
  type RuntimeEvent,
} from "./contract";
import type { RuntimeEventFilters } from "./filters";
import { filterRuntimeEvents } from "./filters";
import type { RuntimeFailureDiagnostics } from "./diagnostics";
import type { RuntimeRunDetail, RuntimeRunSummary } from "./runs";
import type { UsageRow, UsageSummary } from "./usage";
import type { RuntimeDeploymentView, RuntimeVerificationView } from "./store";

export interface RuntimeConsoleSnapshot {
  run: RuntimeRunDetail;
  events: RuntimeEvent[];
  nextCursor: number;
  hasMore: boolean;
  usage: {
    summary: UsageSummary;
    rows: UsageRow[];
    available: boolean;
    reviewUsageAvailable: boolean;
  };
  failure: RuntimeFailureDiagnostics;
  verification: RuntimeVerificationView | null;
  deployment: RuntimeDeploymentView | null;
  schemaVersion: number | null;
  consoleAvailable: boolean;
}

type LoadError = { code: string; message: string; unavailable: boolean };

export interface UseRuntimeConsoleResult {
  snapshot: RuntimeConsoleSnapshot | null;
  /** Snapshot events merged with the live tail, ordered by real sequence. */
  events: RuntimeEvent[];
  loading: boolean;
  error: LoadError | null;
  connection: ActivityRealtimeStatus | "OFFLINE";
  refresh: () => Promise<void>;
}

interface SnapshotBody {
  ok: boolean;
  data?: RuntimeConsoleSnapshot;
  code?: string;
  error?: string;
}

/**
 * Load one run's console snapshot and tail its events.
 *
 * `runId` changes when a new generation starts; the previous run's state is
 * dropped so a stale timeline cannot be shown for a different execution.
 */
export function useRuntimeConsole(input: {
  projectId: string;
  runId: string | null;
  enabled?: boolean;
}): UseRuntimeConsoleResult {
  const { projectId, runId } = input;
  const enabled = input.enabled !== false;

  const [snapshot, setSnapshot] = useState<RuntimeConsoleSnapshot | null>(null);
  const [liveEvents, setLiveEvents] = useState<RuntimeEvent[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<LoadError | null>(null);
  const [connection, setConnection] = useState<ActivityRealtimeStatus | "OFFLINE">("OFFLINE");
  const cursorRef = useRef(0);
  const runIdRef = useRef(runId);
  runIdRef.current = runId;

  const refresh = useCallback(async () => {
    const currentRun = runIdRef.current;
    if (!enabled || !currentRun) return;
    try {
      const after = cursorRef.current > 0 ? `&after=${cursorRef.current}` : "";
      const response = await fetch(
        `/api/runtime-console/runs/${encodeURIComponent(currentRun)}?projectId=${encodeURIComponent(projectId)}${after}`,
        { cache: "no-store" },
      );
      const body = (await response.json()) as SnapshotBody;
      if (runIdRef.current !== currentRun) return;
      if (!response.ok || !body.ok || !body.data) {
        setError({
          code: body.code ?? "UNAVAILABLE",
          message: body.error ?? "The runtime console is unavailable.",
          unavailable: response.status === 503,
        });
        return;
      }
      setError(null);
      const incoming = body.data;
      setSnapshot(incoming);
      cursorRef.current = Math.max(cursorRef.current, incoming.nextCursor);
      if (incoming.events.length > 0) {
        setLiveEvents((current) => mergeRuntimeEvents(current, incoming.events));
      }
    } catch {
      if (runIdRef.current !== currentRun) return;
      setError({
        code: "UNAVAILABLE",
        message: "The runtime console could not be loaded.",
        unavailable: false,
      });
    }
  }, [enabled, projectId]);

  useEffect(() => {
    if (!enabled) {
      setConnection("OFFLINE");
      return;
    }
    setLoading(true);
    void refresh().finally(() => {
      if (runIdRef.current === runId) setLoading(false);
    });
  }, [enabled, refresh, runId]);

  useEffect(() => {
    setSnapshot(null);
    setLiveEvents([]);
    setError(null);
    cursorRef.current = 0;
    if (!enabled || !runId) {
      setConnection("OFFLINE");
      return;
    }

    const release = subscribeToAgentActivity({
      onEvent: ({ row }) => {
        const event = runtimeEventFromRow(row, runIdRef.current);
        if (!event || event.runId !== runIdRef.current) return;
        setLiveEvents((current) => mergeRuntimeEvents(current, [event]));
        if (event.sequence > cursorRef.current) cursorRef.current = event.sequence;
      },
      onStatus: (status) => {
        setConnection(status);
        if (status === "SUBSCRIBED") void refresh();
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
          // Authenticated polling fallback; a missed event is recovered here.
          void refresh();
        }
      },
    });

    return () => {
      release();
      setConnection("OFFLINE");
    };
  }, [enabled, refresh, runId]);

  const events = useMemo(() => {
    if (liveEvents.length > 0) return liveEvents;
    return snapshot?.events ?? [];
  }, [liveEvents, snapshot]);

  return { snapshot, events, loading, error, connection, refresh };
}

export interface UseRuntimeHistoryResult {
  runs: RuntimeRunSummary[];
  loading: boolean;
  error: LoadError | null;
  hasMore: boolean;
  loadMore: () => Promise<void>;
  reload: () => Promise<void>;
  consoleAvailable: boolean;
}

/**
 * Paginated run history for one project. The cursor is the last row's
 * `started_at`; the database index from migration 97 serves the page.
 */
export function useRuntimeHistory(input: {
  projectId: string;
  enabled?: boolean;
  limit?: number;
}): UseRuntimeHistoryResult {
  const enabled = input.enabled !== false;
  const limit = input.limit ?? 20;
  const { projectId } = input;
  const [runs, setRuns] = useState<RuntimeRunSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<LoadError | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [cursor, setCursor] = useState<string | null>(null);
  const [consoleAvailable, setConsoleAvailable] = useState(true);

  const load = useCallback(
    async (before: string | null, append: boolean) => {
      if (!enabled) return;
      setLoading(true);
      try {
        const params = new URLSearchParams({ projectId, limit: String(limit) });
        if (before) params.set("cursor", before);
        const response = await fetch(`/api/runtime-console/runs?${params.toString()}`, {
          cache: "no-store",
        });
        const body = (await response.json()) as {
          ok: boolean;
          data?: { runs: RuntimeRunSummary[]; nextCursor: string | null; hasMore: boolean; consoleAvailable: boolean };
          code?: string;
          error?: string;
        };
        if (!response.ok || !body.ok || !body.data) {
          setError({
            code: body.code ?? "UNAVAILABLE",
            message: body.error ?? "Generation history is unavailable.",
            unavailable: response.status === 503,
          });
          return;
        }
        setError(null);
        setConsoleAvailable(body.data.consoleAvailable);
        setHasMore(body.data.hasMore);
        setCursor(body.data.nextCursor);
        setRuns((current) =>
          append
            ? [...current, ...body.data!.runs.filter((run) => !current.some((row) => row.runId === run.runId))]
            : body.data!.runs,
        );
      } catch {
        setError({ code: "UNAVAILABLE", message: "Generation history could not be loaded.", unavailable: false });
      } finally {
        setLoading(false);
      }
    },
    [enabled, limit, projectId],
  );

  useEffect(() => {
    void load(null, false);
  }, [load]);

  return {
    runs,
    loading,
    error,
    hasMore,
    loadMore: () => load(cursor, true),
    reload: () => load(null, false),
    consoleAvailable,
  };
}

/** Apply the shared filter contract to the merged event window. */
export function useFilteredRuntimeEvents(
  events: RuntimeEvent[],
  filters: RuntimeEventFilters,
): RuntimeEvent[] {
  return useMemo(() => filterRuntimeEvents(events, filters), [events, filters]);
}
