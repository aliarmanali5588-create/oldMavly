"use client";

import * as React from "react";
import { isRunOver, type RunProgressView } from "@/lib/run-progress";

/**
 * ═══ THE NON-FILE WORK, IN WORDS ════════════════════════════════════════════
 *
 * A short list of what the agent did that was *not* a file write: searches, commands,
 * helper agents, browser checks. The chat's `ThinkingStream` already reports the
 * status and one pill per file, so repeating file writes here would put the same
 * work on screen twice in two different shapes.
 *
 * ⚠️ IT RENDERS NOTHING WHEN THERE IS NOTHING TO SAY. A run that has only written
 * files so far gets no second list — the stream is already the whole story, and an
 * empty container with a heading would be noise.
 */
export function RunActivity({ progress }: { progress: RunProgressView | null }) {
  const live = progress && !isRunOver(progress.stage) ? progress : null;

  const recent = React.useMemo(() => {
    const steps = live?.steps ?? [];
    return steps
      .filter((step) => step.kind !== "create" && step.kind !== "edit" && step.kind !== "delete")
      .slice(-5)
      .reverse();
  }, [live?.steps]);

  if (!live || recent.length === 0) return null;

  return (
    <ol aria-label="Recent agent steps" className="mt-2 space-y-1.5">
      {recent.map((step, index) => {
        const failed = step.ok === false;
        return (
          <li
            key={`${step.at}-${step.kind}-${index}`}
            className="flex items-start gap-2 text-[11px] leading-snug text-muted-foreground"
          >
            <span
              aria-hidden
              className={`mt-1 size-1 shrink-0 rounded-full ${failed ? "bg-destructive" : "bg-muted-foreground/50"}`}
            />
            <span className="min-w-0 flex-1 truncate" title={stepLabel(step)}>
              {stepLabel(step)}
              {failed && <span className="text-destructive"> · failed</span>}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/** A step in plain words. File names are the only engine-supplied text, already sanitised. */
function stepLabel(step: RunProgressView["steps"][number]): string {
  switch (step.kind) {
    case "read": return step.file ? `Read ${step.file}` : "Read a file";
    case "search": return "Searched the code";
    case "command": return "Ran a command";
    case "web": return "Looked something up on the web";
    case "browser": return "Checked the app in a browser";
    case "integration": return "Used an integration";
    case "helper": return "Asked a helper agent";
    case "plan": return "Planned the work";
    case "waiting": return "Waiting";
    default: return "Worked on a file";
  }
}
