"use client";

/**
 * Live activity timeline rendered inside the existing conversation workspace.
 * Every row comes from a persisted event produced by a real execution boundary.
 * There are no timers, no simulated percentages and no decorative steps.
 */

import { useState } from "react";

import {
  activityDirection,
  activityMessage,
  type ActivityMessageKey,
} from "@/lib/agent-activity/messages";
import type { AgentActivityEvent, AgentActivityStatus } from "@/lib/agent-activity/contract";
import { useAgentActivity } from "@/lib/agent-activity/useAgentActivity";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";

const STATUS_ORDER: Record<AgentActivityStatus, number> = {
  planned: 0, started: 1, progress: 2, retrying: 3,
  completed: 4, skipped: 5, blocked: 6, failed: 7,
};

function statusClass(status: AgentActivityStatus): string {
  if (status === "failed" || status === "blocked") return "agent-activity-row--failed";
  if (status === "retrying") return "agent-activity-row--retrying";
  if (status === "completed") return "agent-activity-row--completed";
  return "agent-activity-row--active";
}

function ActivityRow({
  event,
  language,
  expanded,
  onToggle,
  reducedMotion,
}: {
  event: AgentActivityEvent;
  language: string;
  expanded: boolean;
  onToggle: () => void;
  reducedMotion: boolean;
}) {
  const requestedLanguage = language || event.locale;
  const message = activityMessage(
    event.messageKey as ActivityMessageKey,
    requestedLanguage,
    event.messageParams ?? {},
  );
  // Direction must match the language the text is actually rendered in, not a
  // requested language that fell back to English.
  const direction = activityDirection(message.usedLanguage);
  const hasDetails = Boolean(
    event.evidence?.filePath ||
    event.evidence?.operationId ||
    (event.safeDetails && Object.keys(event.safeDetails).length > 0),
  );

  return (
    <li
      className={`agent-activity-row ${statusClass(event.status)}`}
      data-status={event.status}
      data-motion={reducedMotion ? "still" : "active"}
      dir={direction}
    >
      <button
        type="button"
        className="agent-activity-row-main"
        onClick={onToggle}
        aria-expanded={hasDetails ? expanded : undefined}
        disabled={!hasDetails}
      >
        <span className="agent-activity-dot" aria-hidden="true" />
        <span className="agent-activity-text">{message.text}</span>
        {!message.localized && (
          <span className="agent-activity-fallback" title="A translated template is not available for this language yet.">
            EN
          </span>
        )}
        <time className="agent-activity-time" dateTime={event.occurredAt}>
          {new Date(event.occurredAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
        </time>
      </button>
      {expanded && hasDetails && (
        <div className="agent-activity-details">
          {event.evidence?.filePath && <code>{event.evidence.filePath}</code>}
          {event.evidence?.operationId && <code>{event.evidence.operationId}</code>}
          {Object.entries(event.safeDetails ?? {}).map(([key, value]) => (
            <span key={key}>{key}: {String(value)}</span>
          ))}
        </div>
      )}
    </li>
  );
}

export function AgentActivityTimeline({
  runId,
  language,
}: {
  runId: string | null;
  language?: string | null;
}) {
  const { events, status, available, error, refresh } = useAgentActivity(runId, language);
  const [expanded, setExpanded] = useState<string | null>(null);
  const reducedMotion = useReducedMotionSafe();

  if (!runId || events.length === 0) {
    if (!available && error) {
      return (
        <div className="agent-activity-timeline" role="status">
          <p className="agent-activity-unavailable">{error}</p>
          <button type="button" className="agent-activity-retry" onClick={() => void refresh()}>
            Retry
          </button>
        </div>
      );
    }
    return null;
  }

  const ordered = [...events].sort(
    (a, b) => STATUS_ORDER[b.status] - STATUS_ORDER[a.status] || a.sequence - b.sequence,
  );
  const active = events.find((event) => event.status === "started" || event.status === "progress");
  const terminal = events.find(
    (event) => event.status === "completed" || event.status === "failed" || event.status === "blocked",
  );

  return (
    <div className="agent-activity-timeline" data-realtime={status} aria-live="polite">
      <div className="agent-activity-header">
        <span className="agent-activity-title">Execution activity</span>
        <span className="agent-activity-connection" data-status={status}>
          {status === "SUBSCRIBED" ? "live" : status === "OFFLINE" ? "saved" : "reconnecting"}
        </span>
      </div>
      <ol className="agent-activity-list">
        {ordered.map((event) => (
          <ActivityRow
            key={event.id}
            event={event}
            language={language ?? event.locale}
            expanded={expanded === event.id}
            onToggle={() => setExpanded((current) => (current === event.id ? null : event.id))}
            reducedMotion={reducedMotion}
          />
        ))}
      </ol>
      {terminal && !active && (
        <p className="agent-activity-summary" data-status={terminal.status}>
          {terminal.status === "completed"
            ? "Execution finished."
            : terminal.status === "failed"
              ? "Execution failed. The incomplete work was preserved."
              : "Execution is blocked."}
        </p>
      )}
    </div>
  );
}

export default AgentActivityTimeline;
