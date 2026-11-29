/**
 * Pure finalization decisions for a generation run.
 *
 * Source generation, source persistence, a result recovery point and runtime
 * verification are distinct facts. These helpers keep those facts distinct
 * without changing the existing API status wire contract or the snapshot
 * architecture.
 */

import type { SnapshotSummary } from "./snapshots";

export type FinalizationSourceState =
  /** The final source differs from the pre-run state by user-owned paths. */
  | "changed"
  /** No user-owned path changed; an idempotent or ineffective run. */
  | "source_unchanged"
  /** A user-owned path changed but the immutable result snapshot did not land. */
  | "snapshot_failed";

export interface FinalizationStateInput {
  /** Paths changed relative to the pre-run state, including control paths. */
  changedPaths: readonly string[];
  /** True when a path is server-owned control state, never user source. */
  isControlPath: (path: string) => boolean;
  /** The result snapshot returned by the snapshot store, or null on failure. */
  resultSnapshot: SnapshotSummary | null;
}

/** Classify finalization from facts the caller actually observed. */
export function classifyFinalizationSource(input: FinalizationStateInput): FinalizationSourceState {
  const userChanged = input.changedPaths.some((path) => !input.isControlPath(path));
  if (!userChanged) return "source_unchanged";
  return input.resultSnapshot?.status === "ready" ? "changed" : "snapshot_failed";
}

export interface FinalizationCompletionDecision {
  /** The existing `RunAgentOutcome` status; no new wire value is invented. */
  status: "completed" | "failed";
  /** Only set on failure; maps to the existing persistence-failed error class. */
  errorCode?: "GENERATION_PERSIST_FAILED";
  /** A bounded, user-facing reason for the failure. */
  message?: string;
}

/**
 * A changed-source run must have an immutable result snapshot before terminal
 * success. A no-change run is still a successful generation: its files were
 * verified, and there is no new user-owned source state to snapshot.
 */
export function finalizationCompletionDecision(
  state: FinalizationSourceState,
): FinalizationCompletionDecision {
  if (state === "snapshot_failed") {
    return {
      status: "failed",
      errorCode: "GENERATION_PERSIST_FAILED",
      message:
        "The generated source was saved, but its required recovery point could not be stored. The run did not complete.",
    };
  }
  return { status: "completed" };
}

/**
 * Only a valid, immutable, persisted result snapshot may be verified. The
 * baseline is never a substitute for the source this run produced.
 */
export function canHandOffVerification(input: {
  worker: boolean;
  state: FinalizationSourceState;
  resultSnapshot: SnapshotSummary | null;
}): boolean {
  return (
    input.worker &&
    input.state === "changed" &&
    !!input.resultSnapshot &&
    input.resultSnapshot.status === "ready"
  );
}
