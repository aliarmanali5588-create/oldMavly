"use client";

import * as React from "react";
import { vcaasApi } from "@/lib/vcaas";
import { sanitizeRunProgress, type RunProgressView } from "@/lib/run-progress";

const POLL_MS = 3_000;
const MAX_POLL_MS = 30_000;

/**
 * ═══ THE LIVE RUN PROJECTION ════════════════════════════════════════════════
 *
 * Polls `GET …/agent/progress` every 3 s while a new-engine run is in flight and
 * returns the engine's own whitelisted projection of it.
 *
 * ⚠️ THIS IS THE ONLY SOURCE OF TRUTH FOR THE GENERATION UI. `ThinkingStream` and
 * the preview canvas both read what this returns; nothing in either advances on a
 * timer, so a slow poll shows stale-but-true state rather than a confident fiction.
 *
 * ⚠️ OWNED BY THE PAGE, NOT THE PANEL. Both ChatPanels (desktop and mobile) are
 * mounted at once, so a poller per panel would double every request. The page calls
 * this once and passes the result down.
 *
 * ⚠️ AND IT IS PAUSED WHILE THE TAB IS HIDDEN. A background tab polling every 3 s
 * for a run nobody is watching is pure cost; the next visible tick catches up.
 */
export function useRunProgress(
  projectId: string,
  isRunning: boolean,
  enabled: boolean,
): RunProgressView | null {
  const [result, setResult] = React.useState<{
    projectId: string;
    progress: RunProgressView | null;
  } | null>(null);

  React.useEffect(() => {
    if (enabled && isRunning) return;
    setResult(null);
  }, [projectId, isRunning, enabled]);

  React.useEffect(() => {
    if (!enabled || !isRunning) return;
    let cancelled = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const loop = async () => {
      if (!document.hidden) {
        const res = await vcaasApi.v2.agentProgress(projectId).catch(() => null);
        if (cancelled) return;
        if (res?.ok) {
          failures = 0;
          setResult({ projectId, progress: sanitizeRunProgress(res.data) });
        } else {
          failures = Math.min(failures + 1, 4);
        }
      }
      if (!cancelled) {
        const delay = failures > 0 ? Math.min(POLL_MS * 2 ** (failures - 1), MAX_POLL_MS) : POLL_MS;
        timer = setTimeout(() => void loop(), delay);
      }
    };
    void loop();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [projectId, isRunning, enabled]);

  return enabled && isRunning && result?.projectId === projectId ? result.progress : null;
}
