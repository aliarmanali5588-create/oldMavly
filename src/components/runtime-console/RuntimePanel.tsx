"use client";

/**
 * The workspace entry point for execution observability.
 *
 * The existing `AgentActivityTimeline` stays exactly as it is inside the bounded
 * generation panel. The full Runtime Console opens in a responsive overlay so
 * the timeline, event stream, tables and filters have real space on every
 * breakpoint without changing the chat layout.
 */

import { useCallback, useEffect, useState } from "react";

import AgentActivityTimeline from "@/components/conversations/AgentActivityTimeline";
import { RuntimeConsole } from "./RuntimeConsole";

export interface RuntimePanelProps {
  projectId: string;
  runId: string;
  language?: string | null;
}

export function RuntimePanel({ projectId, runId }: RuntimePanelProps) {
  const [open, setOpen] = useState(false);

  const close = useCallback(() => setOpen(false), []);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [close, open]);

  return (
    <div className="runtime-panel">
      <AgentActivityTimeline runId={runId} />
      <div className="runtime-panel-actions">
        <button
          type="button"
          className="runtime-panel-open"
          onClick={() => setOpen(true)}
          aria-haspopup="dialog"
        >
          Runtime console
        </button>
      </div>

      {open && (
        <div className="rc-overlay" role="presentation" onClick={close}>
          <div
            className="rc-overlay-panel"
            role="dialog"
            aria-modal="true"
            aria-label="Runtime console"
            onClick={(event) => event.stopPropagation()}
          >
            <button type="button" className="rc-overlay-close" onClick={close} aria-label="Close runtime console">
              ×
            </button>
            <RuntimeConsole projectId={projectId} runId={runId} />
          </div>
        </div>
      )}
    </div>
  );
}

export default RuntimePanel;
