/**
 * ═══ THE CODER EXECUTION EVIDENCE CONTRACT (PURE) ════════════════════════════
 *
 * The orchestrator and the API must be able to say, truthfully, whether the
 * EXISTING generation engine actually executed for a task. That answer is derived
 * here — deterministically, from the engine's own durable run row — so it can be
 * tested without a database, a provider or a worker.
 *
 * ═══⚠️ "EXECUTED" IS DERIVED, NEVER ASSERTED ══════════════════════════════════
 *
 * A `project_runs` row exists as soon as a job is admitted. Admission is not
 * execution. A run that failed validation before a provider call has no
 * checkpoints, no batches and no written files. `engineExecuted` is therefore
 * true only when the row proves work: a checkpoint, a batch, a written file, or a
 * terminal `done/completed` stage.
 *
 * ═══⚠️ THE SURFACE SPLIT IS REPORTED, NOT FAKED ══════════════════════════════
 *
 * `coder-routing.ts` designates different models per surface. `generateApp`
 * assigns them per coding batch from server-owned path evidence; it never takes a
 * model from the prompt or the browser. `surfaceModelExecuted` is true only when
 * the run's durable attempt records prove that EVERY designated model made a real
 * coding call. A designation alone never counts as execution.
 *
 * Pure: no I/O, no model, no clock. `import type` only from the store module, so
 * nothing server-only loads when a test imports this file.
 */

import type { RunRow, RunStatus } from "@/lib/mavly/store";
import type { CoderRoutingPlan } from "./coder-routing";

/** Approved inputs only. A caller cannot smuggle a prompt body or a model. */
export interface CoderExecutionSpec {
  /** The existing project. Never a new one. */
  projectId: string;
  /** The existing durable run. Never a new one. */
  runId: string;
  /** The existing conversation identity, when the run belongs to one. */
  conversationId?: string | null;
  /** SHA-256 of the original request. The request text is never stored here. */
  requestRef?: string | null;
  /** The existing idempotency identity; echoed, never re-used to admit work. */
  idempotencyKey?: string | null;
  /** The Planner's structured task specification reference. */
  plannerSpec?: { action: string; requirements: readonly string[] } | null;
  /** Constraints the Architect approved, when the plan gated on it. */
  architectConstraints?: readonly string[];
  /** Paths used as context, references only. */
  contextRefs?: readonly string[];
  /** The acceptance criteria the review will judge. */
  acceptanceCriteria?: readonly string[];
  /** The deterministic frontend/backend routing decision for this task. */
  routing: CoderRoutingPlan;
}

export type CoderEvidenceCode =
  | "run_terminal_success"
  | "run_terminal_failure"
  | "run_in_flight"
  | "run_cancelled"
  | "run_not_found"
  | "ownership_denied"
  | "store_unavailable";

export interface CoderExecutionEvidence {
  /** The one generation engine. There is no second value. */
  engine: "generateApp";
  adapter: string;
  projectId: string;
  runId: string;
  conversationId: string | null;
  requestRef: string | null;
  idempotencyKey: string | null;

  /** This adapter always attaches to an existing run. */
  usedExistingRun: true;
  /** It never admits, so it never creates. */
  createdRun: false;
  admitted: false;

  /** True only when the durable row proves generation work happened. */
  engineExecuted: boolean;
  evidenceCode: CoderEvidenceCode;

  status: RunStatus | "unknown";
  stage: string | null;
  model: string | null;
  /** The last actual model, kept for the single-model run field. */
  modelUsed: string | null;
  /** Every exact model that made a real provider call, in first-use order. */
  modelsUsed: string[];

  filesWritten: number;
  checkpointCount: number;
  batchCount: number;
  attemptCount: number;

  reportedCostUsd: number | null;
  costKnown: boolean;

  cancellationRequested: boolean;
  cancelledAt: string | null;

  startedAt: string | null;
  finishedAt: string | null;
  failure: { code: string | null; message: string | null } | null;

  routing: CoderRoutingPlan;
  /** The canonical engine model is one of the approved Coder models. */
  engineModelPinned: boolean;
  /** Did EVERY designated surface model actually generate this run? */
  surfaceModelExecuted: boolean;

  notes: string[];
}

export const EVIDENCE_ADAPTER_PATH = "src/lib/intelligence/coder-adapter.ts";

export function positiveCount(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

export function evidenceCodeFor(run: Pick<RunRow, "status" | "stage" | "cancellation_requested_at">): CoderEvidenceCode {
  if (run.cancellation_requested_at) return "run_cancelled";
  if (run.status === "done" && run.stage === "completed") return "run_terminal_success";
  if (run.status === "error") return "run_terminal_failure";
  return "run_in_flight";
}

export function engineExecutedFrom(
  run: Pick<RunRow, "checkpoint_count" | "files_written" | "batch_count" | "status" | "stage">,
): boolean {
  return (
    positiveCount(run.checkpoint_count) > 0 ||
    positiveCount(run.files_written) > 0 ||
    positiveCount(run.batch_count) > 0 ||
    (run.status === "done" && run.stage === "completed")
  );
}

/**
 * Extract exact models from the run's bounded attempt records. Only coding
 * phases count; a failed planning call cannot make a surface look executed.
 */
export function modelsUsedFromProviderAttempts(attempts: unknown): string[] {
  if (!Array.isArray(attempts)) return [];
  const used: string[] = [];
  for (const item of attempts) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const phase = typeof record.phase === "string" ? record.phase : null;
    const role = typeof record.role === "string" ? record.role : null;
    const isCodingAttempt =
      phase === "batch" ||
      phase === "repair" ||
      role === "frontend_coder" ||
      role === "backend_coder";
    if (!isCodingAttempt) continue;
    // Only the provider-resolved model proves an execution. `requestedModel` is
    // an intent and is deliberately not promoted to evidence.
    const modelId = typeof record.model === "string" ? record.model.trim() : "";
    if (modelId && modelId.length <= 200 && !used.includes(modelId)) used.push(modelId);
  }
  return used;
}

/**
 * First-use order from durable attempts ONLY. A run-level `model`/`model_used`
 * field is a designation or a legacy summary; it is never proof of execution.
 */
export function modelsUsedFromRun(
  run: Pick<RunRow, "provider_attempts">,
): string[] {
  return modelsUsedFromProviderAttempts(run.provider_attempts);
}

export function surfaceModelExecutedFrom(
  actualModels: readonly string[],
  routing: CoderRoutingPlan,
): boolean {
  if (actualModels.length === 0) return false;
  const designated = [...new Set(routing.subtasks.map((subtask) => subtask.modelId))];
  return designated.length > 0 && designated.every((modelId) => actualModels.includes(modelId));
}

function base(spec: CoderExecutionSpec): Omit<CoderExecutionEvidence, "evidenceCode" | "notes"> {
  return {
    engine: "generateApp",
    adapter: EVIDENCE_ADAPTER_PATH,
    projectId: spec.projectId,
    runId: spec.runId,
    conversationId: spec.conversationId ?? null,
    requestRef: spec.requestRef ?? null,
    idempotencyKey: spec.idempotencyKey ?? null,
    usedExistingRun: true,
    createdRun: false,
    admitted: false,
    engineExecuted: false,
    status: "unknown",
    stage: null,
    model: null,
    modelUsed: null,
    modelsUsed: [],
    filesWritten: 0,
    checkpointCount: 0,
    batchCount: 0,
    attemptCount: 0,
    reportedCostUsd: null,
    costKnown: false,
    cancellationRequested: false,
    cancelledAt: null,
    startedAt: null,
    finishedAt: null,
    failure: null,
    routing: spec.routing,
    engineModelPinned: true,
    surfaceModelExecuted: false,
  };
}

/**
 * Evidence for a run that could not be read. `engineExecuted` stays false, so a
 * store failure can never be reported as a successful generation.
 */
export function unavailableCoderEvidence(
  spec: CoderExecutionSpec,
  evidenceCode: Extract<
    CoderEvidenceCode,
    "run_not_found" | "ownership_denied" | "store_unavailable"
  >,
  notes: readonly string[],
): CoderExecutionEvidence {
  return { ...base(spec), evidenceCode, notes: [...notes] };
}

/** Evidence derived from a real durable run row. */
export function coderEvidenceFromRun(
  spec: CoderExecutionSpec,
  run: RunRow,
): CoderExecutionEvidence {
  const executed = engineExecutedFrom(run);
  const actualModel = run.model_used ?? run.model ?? null;
  const modelsUsed = modelsUsedFromRun(run);
  const surfaceModelExecuted = surfaceModelExecutedFrom(modelsUsed, spec.routing);
  const notes: string[] = [];

  if (!executed) {
    notes.push(
      "The run row exists but records no checkpoint, batch or written file, so the generation engine did not produce source in this run.",
    );
  }
  if (run.cancellation_requested_at) {
    notes.push("Cancellation was requested for this run; the engine's persisted state wins.");
  }
  if (!surfaceModelExecuted) {
    const designated = [...new Set(spec.routing.subtasks.map((subtask) => subtask.modelId))];
    const recorded = modelsUsed.length > 0 ? modelsUsed.join(", ") : "no durable coding attempts";
    notes.push(
      `surface_model_not_executed: the durable coding attempts recorded ${recorded}, while this task's designated surface model(s) are ${designated.join(", ")}. ` +
        "A designation is not execution; the run reports the models that actually made coding calls.",
    );
  }
  notes.push(
    `Actual coding models: ${modelsUsed.join(", ") || "unknown"}. A planned model is never counted without a durable attempt.`,
  );
  notes.push(
    "The orchestrator did not write project_files, a checkpoint, a snapshot or a credit row.",
  );

  return {
    ...base(spec),
    engineExecuted: executed,
    evidenceCode: evidenceCodeFor(run),
    status: run.status,
    stage: run.stage ?? null,
    model: run.model ?? null,
    modelUsed: actualModel,
    modelsUsed,
    filesWritten: positiveCount(run.files_written),
    checkpointCount: positiveCount(run.checkpoint_count),
    batchCount: positiveCount(run.batch_count),
    attemptCount: positiveCount(run.attempt_count),
    reportedCostUsd:
      typeof run.reported_cost_usd === "number" && Number.isFinite(run.reported_cost_usd)
        ? run.reported_cost_usd
        : null,
    costKnown: run.cost_known === true,
    cancellationRequested: Boolean(run.cancellation_requested_at),
    cancelledAt: run.cancellation_requested_at,
    startedAt: run.started_at ?? null,
    finishedAt: run.finished_at ?? null,
    failure:
      run.status === "error" || run.error_code || run.error_message
        ? { code: run.error_code ?? null, message: run.error_message ?? null }
        : null,
    surfaceModelExecuted,
    notes,
  };
}

/** A one-line, secret-free summary for a log or a chat surface. */
export function summarizeCoderEvidence(evidence: CoderExecutionEvidence): string {
  return [
    `run ${evidence.runId}`,
    evidence.evidenceCode,
    `engineExecuted=${evidence.engineExecuted}`,
    `checkpoints=${evidence.checkpointCount}`,
    `files=${evidence.filesWritten}`,
    `model=${evidence.modelUsed ?? "unknown"}`,
    `modelsUsed=${evidence.modelsUsed.join(",") || "unknown"}`,
  ].join(" ");
}
