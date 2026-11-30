/**
 * ═══ PIPELINE TIMELINE — OBSERVED STAGES ONLY ════════════════════════════════
 *
 * The console must never draw a stage that did not execute. This reducer groups
 * the REAL events a run produced into the stages they actually used. A stage
 * absent from the journal is absent from the timeline.
 *
 * Pure and deterministic: no clock, no I/O, no model call.
 */

import type { RuntimeEvent, RuntimeEventStatus } from "./contract";

/** The order Mavly's pipeline uses when a stage is present. */
export const PIPELINE_STAGE_ORDER = [
  "request",
  "validation",
  "planning",
  "context",
  "provider",
  "files",
  "recovery",
  "verification",
  "completion",
] as const;

export type PipelineStageId = (typeof PIPELINE_STAGE_ORDER)[number] | string;

export type PipelineStageState = "running" | "completed" | "failed" | "retrying" | "skipped";

export interface PipelineStage {
  stage: PipelineStageId;
  status: PipelineStageState;
  eventCount: number;
  startedAt: string | null;
  endedAt: string | null;
  /** Sum of measured event durations; NULL when no event carried one. */
  durationMs: number | null;
  firstSequence: number;
  lastSequence: number;
  lastStatus: RuntimeEventStatus;
}

function rank(stage: string): number {
  const index = (PIPELINE_STAGE_ORDER as readonly string[]).indexOf(stage);
  return index === -1 ? PIPELINE_STAGE_ORDER.length : index;
}

function stateFor(status: RuntimeEventStatus): PipelineStageState {
  if (status === "failed" || status === "blocked") return "failed";
  if (status === "retrying") return "retrying";
  if (status === "started" || status === "progress") return "running";
  if (status === "skipped" || status === "planned") return "skipped";
  return "completed";
}

const STATE_PRIORITY: Record<PipelineStageState, number> = {
  failed: 5,
  retrying: 4,
  running: 3,
  completed: 2,
  skipped: 1,
};

/**
 * A stage's state is the most severe state any of its real events reported. A
 * later completion cannot hide an earlier failure, and a retry is visible.
 */
export function derivePipelineStages(events: readonly RuntimeEvent[]): PipelineStage[] {
  const groups = new Map<string, RuntimeEvent[]>();
  for (const event of events) {
    const stage = event.stage || "unknown";
    const list = groups.get(stage);
    if (list) list.push(event);
    else groups.set(stage, [event]);
  }

  const stages: PipelineStage[] = [];
  for (const [stage, group] of groups) {
    const ordered = [...group].sort((a, b) => a.sequence - b.sequence);
    const states = ordered.map((event) => stateFor(event.status));
    const status = states.reduce<PipelineStageState>(
      (worst, current) => (STATE_PRIORITY[current] > STATE_PRIORITY[worst] ? current : worst),
      "skipped",
    );
    const durations = ordered
      .map((event) => event.durationMs)
      .filter((value): value is number => typeof value === "number" && value >= 0);
    stages.push({
      stage,
      status,
      eventCount: ordered.length,
      startedAt: ordered[0]?.timestamp ?? null,
      endedAt: ordered[ordered.length - 1]?.timestamp ?? null,
      durationMs: durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) : null,
      firstSequence: ordered[0]?.sequence ?? 0,
      lastSequence: ordered[ordered.length - 1]?.sequence ?? 0,
      lastStatus: ordered[ordered.length - 1]?.status ?? "progress",
    });
  }

  return stages.sort((a, b) => {
    const byOrder = rank(a.stage) - rank(b.stage);
    if (byOrder !== 0) return byOrder;
    return a.firstSequence - b.firstSequence;
  });
}

/** Human-readable stage label. Stable identifiers stay in the data. */
export function pipelineStageLabel(stage: string): string {
  switch (stage) {
    case "request": return "Request";
    case "validation": return "Validation";
    case "planning": return "Planning";
    case "context": return "Context";
    case "provider": return "AI provider";
    case "files": return "File generation";
    case "recovery": return "Recovery";
    case "verification": return "Verification";
    case "completion": return "Completion";
    default:
      return stage
        .split(/[._-]+/)
        .filter(Boolean)
        .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
        .join(" ") || "Unknown";
  }
}
