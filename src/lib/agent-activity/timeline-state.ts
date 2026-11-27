/**
 * Pure, testable timeline state. Both the live hook and the end-to-end harness
 * use this one reducer, so dedup/replay behavior is identical in production and
 * in tests. Events are ALWAYS ordered by their real sequence — never by status.
 */

import type { AgentActivityEvent } from "./contract";

export const MAX_TIMELINE_EVENTS = 300;

/** Merge persisted history and live events by deterministic id and sequence. */
export function mergeActivityEvents(
  current: AgentActivityEvent[],
  incoming: AgentActivityEvent[],
): AgentActivityEvent[] {
  const byId = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) {
    if (byId.has(event.id)) continue; // duplicate delivery is a visible no-op
    byId.set(event.id, event);
  }
  return [...byId.values()]
    .sort((a, b) => a.sequence - b.sequence)
    .slice(-MAX_TIMELINE_EVENTS);
}

/** A failed step must never be shown as completed without a real retry. */
export function hasTerminalFailure(events: AgentActivityEvent[]): boolean {
  return events.some((event) => event.status === "failed" || event.status === "blocked");
}

/**
 * Only these event types represent the outcome of the WHOLE run. A batch,
 * plan, provider response or validation can legitimately be `completed` while
 * generation continues; treating one as the terminal outcome made the UI say
 * "Execution finished" after batch 6 of an eventually 9-batch run.
 */
export const RUN_TERMINAL_EVENT_TYPES = [
  "execution_completed",
  "execution_failed",
  "execution_blocked",
] as const;

/** The last run-level terminal outcome, or null while the run is still active. */
export function terminalActivity(events: AgentActivityEvent[]): AgentActivityEvent | null {
  const terminal = [...events]
    .filter(
      (event) =>
        (RUN_TERMINAL_EVENT_TYPES as readonly string[]).includes(event.type) &&
        ["completed", "failed", "blocked"].includes(event.status),
    )
    .sort((a, b) => b.sequence - a.sequence);
  return terminal[0] ?? null;
}
