/**
 * Durable activity sequence allocation contract.
 *
 * The old emitter kept a process-local `Map<runId, sequence>`. That made the
 * sequence authority a worker process, so a restart, a resume on another worker
 * or a lease-recovery retry could hand out a sequence that already existed in
 * the journal. This module deliberately has no mutable process state: the next
 * sequence is derived from the persisted history and the database RPC
 * (`supabase/migrations/89_agent_activity_durable_sequence.sql`) is the only
 * authority that commits it.
 *
 * The pure helpers are used by the emitter and exercised directly by tests, so
 * a regression cannot hide behind a local counter again.
 */

export interface SequenceHistory {
  sequence: number;
}

/** First event of a run is always sequence 1. */
export function nextSequenceFromHistory(history: readonly SequenceHistory[]): number {
  let highest = 0;
  for (const event of history) {
    if (Number.isInteger(event.sequence) && event.sequence > highest) highest = event.sequence;
  }
  return highest + 1;
}

export type AllocationOutcomeStatus = "inserted" | "duplicate" | "rejected";

export interface AllocationOutcome {
  status: AllocationOutcomeStatus;
  sequence: number | null;
  reason?: string;
}

/**
 * Normalize the database RPC result. A duplicate is a truthful, acknowledged
 * replay; it is never reported as a newly inserted event. Any other shape is
 * rejected, so a transport or schema failure cannot create a false success.
 */
export function interpretAllocationResult(
  result: unknown,
  expectedSequence: number,
): AllocationOutcome {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { status: "rejected", sequence: null, reason: "invalid_allocation_result" };
  }
  const row = result as Record<string, unknown>;
  const sequence = typeof row.sequence === "number" ? row.sequence : null;
  if (row.status === "inserted" && row.inserted === true && sequence === expectedSequence) {
    return { status: "inserted", sequence };
  }
  if (row.status === "duplicate" && row.inserted === false && sequence === expectedSequence) {
    return { status: "duplicate", sequence };
  }
  return { status: "rejected", sequence, reason: "unexpected_allocation_result" };
}

/** Deterministic event id derived from the allocated sequence. */
export function activityEventId(runId: string, sequence: number): string {
  return `${runId}:${sequence}`;
}
