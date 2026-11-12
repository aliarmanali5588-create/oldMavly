"use client";

import * as React from "react";
import { isRunOver, type RunProgressView } from "@/lib/run-progress";

/**
 * ═══ THE RUN THIS SESSION WATCHED FINISH ════════════════════════════════════
 *
 * The chat's receipt ("Worked for 18s • 6 files updated") is a record of a run the
 * user actually sat through, so it needs two things the live progress hook throws
 * away the moment a run ends: the finished run's own file list, and how long it
 * took.
 *
 * ⚠️ IT IS DELIBERATELY SESSION-SCOPED. A conversation loaded from history must not
 * sprout a duration nobody measured — the messages already carry their own
 * "Completed" line, and inventing a second, unmeasured receipt beside it would be
 * exactly the kind of confident fiction this redesign exists to remove. So the
 * receipt appears only for a run that `isRunning` was true for, and it is dropped
 * as soon as the next run starts.
 *
 * ⚠️ THE DURATION COMES FROM THE ENGINE'S `startedAt`, NOT FROM WHEN THE COMPONENT
 * MOUNTED. `elapsedMs` is passed in from `useRunClock`, which prefers the server's
 * timestamp and survives a reload; falling back to a local stopwatch here would
 * restart the count on every refresh.
 */
export interface FinishedRun {
  run: RunProgressView;
  /** Wall-clock duration of the run, from its own `startedAt` to its terminal poll. */
  elapsedMs: number;
}

export function useFinishedRun({
  projectId,
  progress,
  isRunning,
  elapsedMs,
}: {
  projectId: string;
  progress: RunProgressView | null;
  isRunning: boolean;
  elapsedMs: number;
}): FinishedRun | null {
  const [finished, setFinished] = React.useState<FinishedRun | null>(null);
  /** The elapsed clock at the moment the run ended, so the receipt stops ticking. */
  const lastElapsed = React.useRef(0);
  const wasRunning = React.useRef(false);

  if (isRunning) lastElapsed.current = elapsedMs;

  React.useEffect(() => {
    // A new run clears the previous receipt — it is a record of one run, not a log.
    if (isRunning) {
      wasRunning.current = true;
      setFinished((current) => (current === null ? current : null));
      return;
    }
    if (!wasRunning.current) return;
    wasRunning.current = false;
    if (!progress || !isRunOver(progress.stage)) return;

    /**
     * ⚠️ THE DURATION IS MEASURED FROM THE RUN'S OWN START, so a run that finished
     * while the tab was hidden still reports the right number. `lastElapsed` is the
     * last tick we saw; the engine's own span is the better answer when it is longer.
     */
    const fromEngine = progress.startedAt > 0 ? Date.now() - progress.startedAt : 0;
    const elapsed = Math.max(lastElapsed.current, fromEngine);
    setFinished({ run: progress, elapsedMs: elapsed });
  }, [isRunning, progress]);

  /** A different project is a different conversation; never carry a receipt across. */
  React.useEffect(() => {
    setFinished(null);
    wasRunning.current = false;
    lastElapsed.current = 0;
  }, [projectId]);

  return finished;
}
