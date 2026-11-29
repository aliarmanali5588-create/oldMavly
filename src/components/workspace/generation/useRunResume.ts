"use client";

import * as React from "react";
import { vcaasApi } from "@/lib/vcaas";
import { sanitizeRunProgress, type RunProgressView } from "@/lib/run-progress";

/**
 * ═══ THE RECONNECTABLE OBSERVER ══════════════════════════════════════════════
 *
 * A refresh, a crash, a new computer, or five minutes offline all land here.
 * The run lives in the authenticated backend; this hook only READS it. It never
 * starts a run, never resubmits a prompt, never reserves a credit, and never
 * sends a cancel. Nothing here keeps generation alive: closing the tab simply
 * stops observing.
 *
 * ⚠️ THE FIRST READ IS AUTHORITATIVE. On mount it fetches `agent/status` and
 * `agent/progress` for the SAME project and reports the existing run id, stage,
 * start time and activity timeline. A cancelled run stays cancelled; there is
 * no auto-restart path in this hook.
 *
 * ⚠️ OFFLINE IS NOT CANCEL. A failed read increases a bounded exponential delay
 * (with jitter) and exposes `reconnecting: true`; the next successful read
 * reconciles every missed progress sample from the durable projection. After
 * that first authoritative read this hook stops: the page's existing status
 * poller and `useRunProgress` remain the only ongoing observers, so a refresh
 * never doubles the request rate.
 */
const FIRST_MS = 1_000;
const MAX_MS = 30_000;
const MAX_POLL_MS = MAX_MS;

export interface ObservedRun {
  runId: string | null;
  status: "init" | "done" | "idle";
  startedAt: number | null;
  progress: RunProgressView | null;
  /** True while reads are failing. Never a claim that the run stopped. */
  reconnecting: boolean;
}

function backoffMs(failures: number): number {
  const base = Math.min(FIRST_MS * 2 ** Math.min(failures, 5), MAX_MS);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}

export function useRunResume(projectId: string, enabled: boolean): ObservedRun {
  const [observed, setObserved] = React.useState<ObservedRun>({
    runId: null,
    status: "idle",
    startedAt: null,
    progress: null,
    reconnecting: false,
  });

  React.useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const observe = async (): Promise<void> => {
      const [status, progress] = await Promise.all([
        vcaasApi.agent.status(projectId).catch(() => null),
        vcaasApi.v2.agentProgress(projectId).catch(() => null),
      ]);
      if (cancelled) return;
      if (!status?.ok || !progress?.ok) {
        failures += 1;
        setObserved((current) => ({ ...current, reconnecting: true }));
        timer = setTimeout(() => void observe(), backoffMs(failures));
        return;
      }
      failures = 0;
      const started = status.data.startedAt ? Date.parse(status.data.startedAt) : NaN;
      setObserved({
        runId: status.data.runId ?? progress.data?.runId ?? null,
        status: status.data.status,
        startedAt: Number.isNaN(started) ? null : started,
        progress: sanitizeRunProgress(progress.data),
        reconnecting: false,
      });
      // The page owns continuous observation. This hook's job is the first
      // authoritative restore, plus bounded retries until that read succeeds.
    };

    void observe();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [projectId, enabled]);

  return observed;
}
