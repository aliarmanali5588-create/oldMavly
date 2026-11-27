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

/** The last terminal outcome, or null while the run is still active. */
export function terminalActivity(events: AgentActivityEvent[]): AgentActivityEvent | null {
  const terminal = [...events]
    .filter((event) => ["completed", "failed", "blocked"].includes(event.status))
    .sort((a, b) => b.sequence - a.sequence);
  return terminal[0] ?? null;
}
