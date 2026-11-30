"use client";

/**
 * ═══ MAVLY RUNTIME CONSOLE ═══════════════════════════════════════════════════
 *
 * One read-only surface over a generation run: a real pipeline timeline, the
 * ordered live event stream, an error inspector, grounded AI usage and the
 * project's run history.
 *
 * ⚠️ IT IS A VIEW. It cannot start, retry, cancel, charge or finish a run. Every
 * value is read from `project_runs`, `agent_activity_events`, the usage tables
 * and the existing verification/deployment rows.
 */

import { useEffect, useMemo, useState } from "react";

import type { RuntimeEvent } from "@/lib/runtime-console/contract";
import {
  EMPTY_RUNTIME_FILTERS,
  filterRuntimeEvents,
  type RuntimeEventFilters,
} from "@/lib/runtime-console/filters";
import { isRuntimeRunTerminal, runtimeElapsedMs } from "@/lib/runtime-console/runs";
import { useRuntimeConsole, useRuntimeHistory } from "@/lib/runtime-console/useRuntimeConsole";
import { formatDuration, shortId } from "./format";
import { RuntimeEventStream } from "./RuntimeEventStream";
import {
  RuntimeErrorInspector,
  RuntimeHistoryPanel,
  RuntimePipeline,
  RuntimeUsagePanel,
} from "./RuntimePanels";

type TabId = "timeline" | "events" | "errors" | "usage" | "history";

const TABS: Array<{ id: TabId; label: string }> = [
  { id: "timeline", label: "Timeline" },
  { id: "events", label: "Events" },
  { id: "errors", label: "Errors" },
  { id: "usage", label: "AI usage" },
  { id: "history", label: "History" },
];

function facetsOf(events: RuntimeEvent[]) {
  const unique = (values: Array<string | null>) =>
    [...new Set(values.filter((value): value is string => typeof value === "string" && value.length > 0))].sort();
  return {
    stages: unique(events.map((event) => event.stage)),
    agents: unique(events.map((event) => event.agent)),
    providers: unique(events.map((event) => event.provider)),
    models: unique(events.map((event) => event.model)),
  };
}

export interface RuntimeConsoleProps {
  projectId: string;
  /** The run the workspace is currently showing. */
  runId: string | null;
  /** Optional: open a specific tab on mount. */
  initialTab?: TabId;
}

export function RuntimeConsole({ projectId, runId, initialTab = "timeline" }: RuntimeConsoleProps) {
  const [tab, setTab] = useState<TabId>(initialTab);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(runId);
  const [filters, setFilters] = useState<RuntimeEventFilters>(EMPTY_RUNTIME_FILTERS);
  const [now, setNow] = useState(() => Date.now());

  /** A new current run takes over the console; a history pick is explicit. */
  useEffect(() => {
    setSelectedRunId(runId);
  }, [runId]);

  const activeRunId = selectedRunId ?? runId;
  const consoleState = useRuntimeConsole({ projectId, runId: activeRunId, enabled: Boolean(activeRunId) });
  const history = useRuntimeHistory({ projectId, enabled: tab === "history" });

  const { snapshot, events, loading, error, connection } = consoleState;
  const run = snapshot?.run ?? null;
  const filtered = useMemo(() => filterRuntimeEvents(events, filters), [events, filters]);
  const facets = useMemo(() => facetsOf(events), [events]);

  const terminal = run ? isRuntimeRunTerminal(run.status) : true;
  useEffect(() => {
    if (terminal) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [terminal]);

  const elapsed = run ? runtimeElapsedMs(run, now) : null;
  const failedCount = events.filter((event) => event.severity === "error").length;
  const warnCount = events.filter((event) => event.severity === "warn").length;

  if (!activeRunId) {
    return (
      <div className="runtime-console" data-state="idle">
        <p className="rc-empty">Start a generation to open the runtime console for that run.</p>
      </div>
    );
  }

  return (
    <div className="runtime-console" data-tab={tab}>
      <header className="rc-header">
        <div className="rc-header-main">
          <div className="rc-header-title">
            <span className="rc-title">Runtime console</span>
            <span className="rc-connection" data-status={connection}>
              {connection === "SUBSCRIBED" ? "live" : connection === "OFFLINE" ? "saved" : "reconnecting"}
            </span>
          </div>
          {run ? (
            <div className="rc-header-facts">
              <span className="rc-run-status" data-status={run.status}>{run.status}</span>
              <span>{run.stage}</span>
              <span>{formatDuration(elapsed)}</span>
              <span>{run.modelUsed ?? run.model}</span>
              <span>
                attempt {run.jobAttempt + 1}/{run.maxJobAttempts}
                {run.attemptCount > 0 ? ` · ${run.attemptCount} provider` : ""}
              </span>
              <span>{run.filesWritten} files · {run.checkpointCount} checkpoints</span>
            </div>
          ) : (
            <span className="rc-muted">{loading ? "Loading run…" : "Run details unavailable."}</span>
          )}
        </div>
        <div className="rc-header-side">
          <span className="rc-run-id" title={run?.runId ?? activeRunId}>
            run <code>{shortId(activeRunId)}</code>
          </span>
          {run?.requestId && (
            <span className="rc-run-id" title={run.requestId}>
              request <code>{shortId(run.requestId)}</code>
            </span>
          )}
          <span className="rc-counts" aria-label="Event severity counts">
            <span data-kind="error">{failedCount} error</span>
            <span data-kind="warn">{warnCount} warn</span>
            <span data-kind="total">{events.length} events</span>
          </span>
        </div>
      </header>

      {snapshot && !snapshot.consoleAvailable && (
        <p className="rc-banner" role="status">
          Detailed console fields are not available in this deployment. Events and history still load from the
          existing activity journal.
        </p>
      )}
      {error && (
        <p className="rc-banner rc-banner--error" role="alert">
          {error.message}
          <button type="button" className="rc-btn" onClick={() => void consoleState.refresh()}>Retry</button>
        </p>
      )}

      <div className="rc-tabs" role="tablist" aria-label="Runtime console sections">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={tab === entry.id}
            className="rc-tab"
            data-active={tab === entry.id}
            onClick={() => setTab(entry.id)}
          >
            {entry.label}
            {entry.id === "errors" && failedCount > 0 && <span className="rc-tab-badge">{failedCount}</span>}
          </button>
        ))}
      </div>

      <div className="rc-body" role="tabpanel">
        {tab === "timeline" && (
          loading && events.length === 0
            ? <p className="rc-empty">Loading timeline…</p>
            : <RuntimePipeline events={events} />
        )}

        {tab === "events" && (
          <RuntimeEventStream
            events={filtered}
            filters={filters}
            onFiltersChange={setFilters}
            facets={facets}
            totalCount={events.length}
          />
        )}

        {tab === "errors" && snapshot && (
          <RuntimeErrorInspector
            failure={snapshot.failure}
            verification={snapshot.verification}
            deployment={snapshot.deployment}
          />
        )}

        {tab === "usage" && snapshot && (
          <RuntimeUsagePanel
            usage={snapshot.usage}
            verification={snapshot.verification}
            deployment={snapshot.deployment}
          />
        )}

        {tab === "history" && (
          <RuntimeHistoryPanel
            runs={history.runs}
            loading={history.loading}
            hasMore={history.hasMore}
            error={history.error}
            selectedRunId={activeRunId}
            onSelect={(nextRunId) => {
              setSelectedRunId(nextRunId);
              setTab("timeline");
            }}
            onLoadMore={() => void history.loadMore()}
            onReload={() => void history.reload()}
          />
        )}

        {tab !== "events" && tab !== "history" && !snapshot && !loading && (
          <p className="rc-empty">This run's console data could not be loaded.</p>
        )}
      </div>
    </div>
  );
}

export default RuntimeConsole;
