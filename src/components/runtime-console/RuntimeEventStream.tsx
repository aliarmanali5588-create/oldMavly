"use client";

/**
 * ═══ RUNTIME CONSOLE — LIVE EVENT STREAM ═════════════════════════════════════
 *
 * The stream renders ONLY persisted events in their real sequence. It adds
 * presentation (severity colour, grouping, autoscroll, pause, copy) and the
 * shared filter bar. It never synthesizes an event, a percentage or a stage.
 */

import { useEffect, useMemo, useRef, useState } from "react";

import type { RuntimeEvent } from "@/lib/runtime-console/contract";
import type { RuntimeEventFilters } from "@/lib/runtime-console/filters";
import {
  EMPTY_RUNTIME_FILTERS,
  hasActiveRuntimeFilters,
} from "@/lib/runtime-console/filters";
import { formatClock, formatDuration, runtimeEventText, shortId } from "./format";

const SEVERITIES = ["debug", "info", "warn", "error"] as const;

function severityBadge(severity: RuntimeEvent["severity"]): string {
  switch (severity) {
    case "error": return "rc-sev rc-sev--error";
    case "warn": return "rc-sev rc-sev--warn";
    case "debug": return "rc-sev rc-sev--debug";
    default: return "rc-sev rc-sev--info";
  }
}

export interface RuntimeEventStreamProps {
  events: RuntimeEvent[];
  filters: RuntimeEventFilters;
  onFiltersChange: (filters: RuntimeEventFilters) => void;
  /** Total events in the loaded window, before filters. */
  totalCount?: number;
  /** Distinct values present in this run, used to populate the selects. */
  facets: {
    stages: string[];
    agents: string[];
    providers: string[];
    models: string[];
  };
}

function FilterChip({
  active,
  label,
  onClick,
}: {
  active: boolean;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className="rc-chip"
      data-active={active}
      aria-pressed={active}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

export function RuntimeEventStream({ events, filters, onFiltersChange, facets, totalCount }: RuntimeEventStreamProps) {
  const [autoscroll, setAutoscroll] = useState(true);
  const [paused, setPaused] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const listRef = useRef<HTMLOListElement | null>(null);

  /** A paused view freezes the rendered window; the buffer keeps filling. */
  const [frozen, setFrozen] = useState<RuntimeEvent[] | null>(null);
  useEffect(() => {
    if (!paused) setFrozen(null);
    else setFrozen((current) => current ?? events);
  }, [paused, events]);

  const visible = useMemo(() => {
    const source = paused && frozen ? frozen : events;
    return source;
  }, [events, frozen, paused]);

  useEffect(() => {
    if (!autoscroll || paused) return;
    const node = listRef.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [visible, autoscroll, paused]);

  const toggleSeverity = (severity: RuntimeEvent["severity"]) => {
    const next = filters.severities.includes(severity)
      ? filters.severities.filter((value) => value !== severity)
      : [...filters.severities, severity];
    onFiltersChange({ ...filters, severities: next });
  };

  const copyAll = async () => {
    const report = visible
      .map((event) =>
        [
          event.timestamp,
          `seq=${event.sequence}`,
          `[${event.severity}]`,
          event.eventName,
          `stage=${event.stage}`,
          event.agent ? `agent=${event.agent}` : "",
          event.model ? `model=${event.model}` : "",
          event.errorCode ? `error=${event.errorCode}` : "",
          typeof event.durationMs === "number" ? `duration=${event.durationMs}ms` : "",
          event.attemptId ? `attempt=${event.attemptId}` : "",
        ]
          .filter(Boolean)
          .join(" "),
      )
      .join("\n");
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    } catch {
      setCopied(false);
    }
  };

  const active = hasActiveRuntimeFilters(filters);

  return (
    <div className="rc-stream">
      <div className="rc-stream-toolbar">
        <div className="rc-chip-group" role="group" aria-label="Severity">
          {SEVERITIES.map((severity) => (
            <FilterChip
              key={severity}
              label={severity}
              active={filters.severities.includes(severity)}
              onClick={() => toggleSeverity(severity)}
            />
          ))}
        </div>
        <select
          className="rc-select"
          aria-label="Stage"
          value={filters.stages[0] ?? ""}
          onChange={(event) =>
            onFiltersChange({
              ...filters,
              stages: event.target.value ? [event.target.value] : [],
            })
          }
        >
          <option value="">All stages</option>
          {facets.stages.map((stage) => (
            <option key={stage} value={stage}>{stage}</option>
          ))}
        </select>
        <select
          className="rc-select"
          aria-label="Agent"
          value={filters.agents[0] ?? ""}
          onChange={(event) =>
            onFiltersChange({ ...filters, agents: event.target.value ? [event.target.value] : [] })
          }
        >
          <option value="">All agents</option>
          {facets.agents.map((agent) => (
            <option key={agent} value={agent}>{agent}</option>
          ))}
        </select>
        <select
          className="rc-select"
          aria-label="Provider"
          value={filters.providers[0] ?? ""}
          onChange={(event) =>
            onFiltersChange({ ...filters, providers: event.target.value ? [event.target.value] : [] })
          }
        >
          <option value="">All providers</option>
          {facets.providers.map((provider) => (
            <option key={provider} value={provider}>{provider}</option>
          ))}
        </select>
        <select
          className="rc-select"
          aria-label="Model"
          value={filters.models[0] ?? ""}
          onChange={(event) =>
            onFiltersChange({ ...filters, models: event.target.value ? [event.target.value] : [] })
          }
        >
          <option value="">All models</option>
          {facets.models.map((model) => (
            <option key={model} value={model}>{model}</option>
          ))}
        </select>
        <input
          className="rc-search"
          type="search"
          aria-label="Search events"
          placeholder="Search events, codes, ids…"
          value={filters.query}
          onChange={(event) => onFiltersChange({ ...filters, query: event.target.value })}
        />
        <div className="rc-stream-actions">
          <button
            type="button"
            className="rc-btn"
            data-active={paused}
            aria-pressed={paused}
            onClick={() => setPaused((value) => !value)}
          >
            {paused ? "Resume" : "Pause"}
          </button>
          <button
            type="button"
            className="rc-btn"
            data-active={autoscroll}
            aria-pressed={autoscroll}
            onClick={() => setAutoscroll((value) => !value)}
          >
            Autoscroll
          </button>
          <button type="button" className="rc-btn" onClick={() => void copyAll()} disabled={visible.length === 0}>
            {copied ? "Copied" : "Copy"}
          </button>
          {active && (
            <button type="button" className="rc-btn" onClick={() => onFiltersChange(EMPTY_RUNTIME_FILTERS)}>
              Clear
            </button>
          )}
        </div>
      </div>

      {paused && <p className="rc-note">Stream paused. New events are buffered and appear on resume.</p>}

      {visible.length === 0 ? (
        <p className="rc-empty">
          {active ? "No stored event matches these filters." : "No execution event has been recorded for this run yet."}
        </p>
      ) : (
        <ol className="rc-event-list" ref={listRef} aria-live={paused ? "off" : "polite"}>
          {visible.map((event) => {
            const open = expanded === event.eventId;
            const hasDetail =
              Object.keys(event.metadata).length > 0 ||
              Object.keys(event.safeDetails).length > 0 ||
              Boolean(event.attemptId) ||
              Boolean(event.errorCode);
            return (
              <li key={event.eventId} className="rc-event" data-severity={event.severity}>
                <button
                  type="button"
                  className="rc-event-main"
                  onClick={() => setExpanded(open ? null : event.eventId)}
                  aria-expanded={hasDetail ? open : undefined}
                  disabled={!hasDetail}
                >
                  <span className={severityBadge(event.severity)}>{event.severity}</span>
                  <span className="rc-event-time">{formatClock(event.timestamp)}</span>
                  <span className="rc-event-name">{event.eventName}</span>
                  <span className="rc-event-text">{runtimeEventText(event)}</span>
                  <span className="rc-event-meta">
                    {event.stage}
                    {event.agent ? ` · ${event.agent}` : ""}
                    {event.model ? ` · ${shortId(event.model)}` : ""}
                    {typeof event.durationMs === "number" ? ` · ${formatDuration(event.durationMs)}` : ""}
                  </span>
                </button>
                {open && hasDetail && (
                  <dl className="rc-event-details">
                    <div><dt>Sequence</dt><dd>{event.sequence}</dd></div>
                    <div><dt>Status</dt><dd>{event.status}</dd></div>
                    <div><dt>Event type</dt><dd>{event.eventType}</dd></div>
                    {event.requestId && <div><dt>Request</dt><dd><code>{event.requestId}</code></dd></div>}
                    {event.attemptId && <div><dt>Attempt</dt><dd><code>{event.attemptId}</code></dd></div>}
                    {event.provider && <div><dt>Provider</dt><dd>{event.provider}</dd></div>}
                    {event.model && <div><dt>Model</dt><dd>{event.model}</dd></div>}
                    {event.errorCode && <div><dt>Error code</dt><dd><code>{event.errorCode}</code></dd></div>}
                    {Object.entries(event.safeDetails).map(([key, value]) => (
                      <div key={`safe-${key}`}><dt>{key}</dt><dd>{String(value)}</dd></div>
                    ))}
                    {Object.entries(event.metadata).map(([key, value]) => (
                      <div key={`meta-${key}`}><dt>{key}</dt><dd>{typeof value === "object" ? JSON.stringify(value) : String(value)}</dd></div>
                    ))}
                  </dl>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <p className="rc-footer-note">
        {visible.length} shown{typeof totalCount === "number" ? ` of ${totalCount} stored` : ""} · ordered by the
        database sequence, not by clock.
      </p>
    </div>
  );
}
