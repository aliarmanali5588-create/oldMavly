/**
 * Execution for one durable agent run.
 *
 * ═══ THE ORDER IS THE GUARANTEE ═════════════════════════════════════════════
 *
 *   1. CLAIM      — the inline path moves `queued` to `validating`; the durable
 *                   worker claims with a fencing lease before this module runs.
 *   2. BASELINE   — the state before the first write is captured once per run.
 *   3. MANIFEST   — the validated plan is persisted so a retry can reuse it.
 *   4. BATCH      — each validated batch is written AND checkpointed in one
 *                   fenced transaction. A later failure preserves earlier work.
 *   5. COMPLETE   — only after every planned file is present and valid.
 *
 * ⚠️ TWO EXECUTION MODES, ONE STATE MACHINE.
 *
 *   · Inline (`after()`) remains for local development and preview deployments.
 *     It claims with `claimed_at` and writes with the caller's session client.
 *   · The worker claims with a random `lease_token` and runs with the verified
 *     service-role client. Every write presents the token, so a worker whose
 *     lease expired cannot finish a run another worker now owns.
 *
 * ⚠️ A FAILED ATTEMPT IS NOT ALWAYS A FAILED JOB. The worker classifies the
 * failure conservatively; only a transient/timeout/rate-limit/persistence
 * failure is retried, within the durable attempt budget. Everything else is
 * terminal immediately. A retry is a new attempt, not an exactly-once
 * guarantee: provider calls already made are never undone.
 *
 * ⚠️ A TRUNCATED RESPONSE IS NEVER WRITTEN. `generateApp` validates a whole
 * batch before handing it here, and the agent discards any response with
 * `finish_reason: "length"`.
 *
 * ⚠️ NO GENERATED CODE IS EXECUTED HERE.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createHash } from "node:crypto";

import { chatCompletion, isAiConfigured } from "@/lib/ai/provider";import {
  GENERATION_BUDGET_MS,
  generateApp,
  isGenerationFailure,
  requiredCreatePathsForProfile,
  resolveGenerationProfile,
  sanitizeProjectPath,
  AgentGenerationSetupError,
  type AgentGenerationInput,
  type AgentBatchCheckpoint,
  type AgentGenerationFailure,
  type AgentGenerationResult,
  type AgentManifest,
  type AgentPlanningCheckpoint,
  type AgentPartialResponseCheckpoint,
  type AgentProjectType,
  type AgentProgressEvent,
  type AgentProviderAttempt,
  type AgentUsageTotals,
  MAX_PARTIAL_RESPONSE_BYTES,
} from "@/lib/ai/agent";
import {
  MAX_INLINE_RECOVERY_ATTEMPTS,
  MIN_INLINE_RECOVERY_WINDOW_MS,
  remainingRunMs,
  runBudgetFor,
  workDeadlineAt,
  workerGenerationBudgetMs,
  type RunBudget,
} from "@/lib/ai/budget";
import {
  addUsage,
  persistedAttempts,
  seededUsage,
} from "@/lib/ai/usage";
import { androidPackageForProject } from "@/lib/android/contract";
import { shouldGenerateExpoWeb } from "@/lib/ai/expo-profile";
import { ENGINEERING_MODEL, ENGINEERING_MODEL_ID } from "@/lib/ai/models";
import {
  buildEngineRequest,
  decideEngineDispatch,
  engineConfig,
  engineCheckpointManifest,
  engineIdempotencyKey,
  engineOutcomeIsSuccess,
  readEngineCheckpoint,
  recordEngineStage,
  resolveEngineFramework,
  runEngineRun,
  startEngineStage,
  type EngineConfig,
  type EngineEligibility,
  type EngineResultV1,
} from "@/lib/generation-engine";
import {
  claimRun,
  finishRun,
  getProject,
  getRun,
  handoffRunToWorker,
  heartbeatRun,
  insertMessage,
  isStoreFailure,
  listFiles,
  listRunBatches,
  recordRunBatch,
  scheduleGenerationRetry,
  setRunManifest,
  touchProject,
  writeFiles,
  type RunFinishPatch,
  type RunRow,
} from "./store";
import { loadRunAttachmentContext } from "@/lib/mavly/attachments";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  emitActivity,
  type ActivityProducerContext,
  type EmitActivityInput,
} from "@/lib/agent-activity/emitter";
import { readRunLocale } from "@/lib/agent-activity/locale";
import {
  dispatchModeForProject,
  generationWorkerConfig,
} from "@/lib/generation/worker-config";
import { handoffDecision } from "@/lib/generation/dispatch";
import { planContext, renderContextPlan } from "@/lib/intelligence/context-engine";
import { loadGenerationEngineeringContext } from "@/lib/intelligence/context-service";
import { retrievalMetrics } from "@/lib/intelligence/observability";
import {
  normalGenerationAgentsConfig,
} from "@/lib/intelligence/normal-generation-config";
import {
  normalGenerationGatePreflight,
  reworkCompletedPaths,
  reviewEvidence,
  runNormalGenerationGate,
} from "@/lib/intelligence/normal-generation-orchestration";
import { classifyRequest, routeGenerationStrategy } from "@/lib/generation/strategy-router";
import { effectiveChangeClass } from "@/lib/generation/complexity-guidance";
import {
  checkPerformanceBudget,
  DEFAULT_PERFORMANCE_BUDGET,
} from "@/lib/generation/strategies/3d/performance";
import type { GenerationMode, StrategyGuidance } from "@/lib/generation/strategies/types";
import {
  evaluateVisualQA,
  staticVisualEvidence,
  type VisualEvidence,
} from "@/lib/generation/strategies/3d/visual-qa";
import { protectStarterBatchFiles } from "@/lib/project-starter/protection";
import { starterProfileOf } from "@/lib/project-starter/starter";
import {
  createSnapshot,
  diffPaths,
  diffSource,
  isSnapshotFailure,
  listSnapshots,
  type SnapshotFile,
  type SnapshotSummary,
} from "./snapshots";
import { verifyCheckpointBatches } from "./checkpoints";
import { verifyRunCompletion } from "./completion-gate";
import { checkImports } from "@/lib/generation/import-gate";
import {
  canHandOffVerification,
  classifyFinalizationSource,
  finalizationCompletionDecision,
  type FinalizationSourceState,
} from "./finalization";
import { resolveModel } from "@/lib/ai/models";
import { isProjectInRuntimeCohort, runtimeSandboxConfig } from "@/lib/runtime-sandbox/config";
import {
  runtimeEvidenceFromRecord,
  runtimeEvidenceMatchesSource,
  runtimeRepairSummary,
} from "@/lib/runtime-sandbox/evidence";
import { latestRuntimeSandbox } from "@/lib/runtime-sandbox/store";
import { bindPlannerImageAuthorization, parsePlannerImageDecision } from "@/lib/images/authorization";
import {
  authorizeImagePlan,
  consumeImageAuthorization,
} from "@/lib/images/authorization-store";
import { validateImagePlan } from "@/lib/images/manifest";
import {
  IMAGE_STAGE_MAX_MS,
  IMAGE_STAGE_MIN_GENERATION_MS,
  imagePlanningPolicyFor,
  imageStageBudgetMs,
} from "@/lib/images/policy";
import { plannerImageAddendum } from "@/lib/images/prompt";
import { runImageStage, type ImageStageResult } from "@/lib/images/service";
import {
  isWorkflowStoreFailure,
  reconcileWorkflowForRun,
} from "@/lib/orchestration/store";
import { isAgentControlPath, AGENT_WORK_PATH } from "@/lib/project-rules/rules";
import {
  classifyChange,
  classifyChangeScope,
  type ChangeScope,
} from "@/lib/project-rules/scope";
import { selectIncrementalCandidates } from "@/lib/ai/project-context";
import {
  elapsedMs,
  executionTemperature,
  queueWaitMs,
  runElapsedMs,
  stageTiming,
  type ExecutionTemperature,
  type GenerationStage,
} from "@/lib/generation/timings";
import { derivePreviewDocument } from "@/lib/preview-derivation";
import { PREVIEW_ENTRY_PATH } from "@/lib/preview-document";
import {
  applySelectionRule,
  ensureProjectRuleFiles,
  updateProjectWorkState,
} from "@/lib/project-rules/service";
import {
  ensureProjectMobileStarterFiles,
  ensureProjectStarterFiles,
  removePristineStarterFiles,
} from "@/lib/project-starter/service";
import { resolveStarterAwareGenerationMode } from "@/lib/project-starter/starter";
import { runStaticVerification } from "@/lib/verification/static";
import { securityReview } from "@/lib/orchestration/security";
import { loadFigmaDesignContext } from "@/lib/integrations/figma/service";
import { loadSupabaseSchemaContext } from "@/lib/integrations/supabase/agent-context";
import { supabaseOAuthConfig } from "@/lib/integrations/supabase/config";
import { readBackendProviders } from "@/lib/backend-providers/store";
import {
  classifyGenerationFailure,
  hasRecoverableTruncationProgress,
  isInlineRecoverable,
  type FailureClassification,
  type FailureSignals,
} from "@/lib/generation/state-machine";
import { retryDelaySeconds, WORKER_LEASE_SECONDS } from "@/lib/generation/leases";
import { userFacingGenerationError } from "@/lib/generation/user-errors";
import { combineReportedCost, type ReportedCost } from "@/lib/observability/cost";
import { persistInlineProviderCost } from "./provider-cost";
import { persistProviderRequestUsage } from "./provider-usage";
import {
  creditsConfig,
  isProjectInCreditsCohort,
} from "@/lib/credits/config";
import {
  beginProviderAttempt,
  completeProviderAttempt,
} from "@/lib/credits/store";
import { generationCostEvidence } from "@/lib/credits/generation-cost-evidence";
import {
  recordRunUsage,
  releaseRunCredits,
  settleRunCredits,
} from "@/lib/credits/service";
import { emitGenerationEvent, emitVerificationEvent } from "@/lib/observability/events";
import {
  maybeEnqueueVerification,
  verificationHandoffDecision,
} from "@/lib/sandbox/enqueue";
import { buildAgentMemoryContext } from "@/lib/memory/context";
import { recordRunFailureMemory } from "@/lib/memory/outcomes";
import type { MemoryRunOutcome } from "@/lib/memory/types";
import { managedBackendConfig } from "@/lib/managed-backend/config";
import {
  parseAppDataModel,
  type AppDataModel,
} from "@/lib/managed-backend/model";
import {
  dataApiContractBlock,
  managedBackendReadySummary,
} from "@/lib/managed-backend/prompt";
import { detectBackendRequirement } from "@/lib/managed-backend/requirement";
import {
  ensureEnrollment,
  recheckAuthorization,
} from "@/lib/managed-backend/enrollment-service";
import {
  resolveBackendContext,
  verifyBackendContextUnchanged,
} from "@/lib/backend-providers/context-server";
import type {
  BackendAgentContext,
  BackendContextProvider,
} from "@/lib/backend-providers/context";
import { enrollmentReasonLabel } from "@/lib/managed-backend/enrollment";
import {
  managedBackendLifecycle,
  managedBackendStatus,
} from "@/lib/managed-backend/store";
import {
  configureManagedBackend,
  ensureManagedBackend,
} from "@/lib/managed-backend/service";

/**
 * Present only when the durable worker claimed this run. The worker has no user
 * session, so it passes the owner it verified and the service-role client.
 */
export interface WorkerRunContext {
  client: SupabaseClient;
  leaseToken: string;
  jobAttempt: number;
  maxJobAttempts: number;
  workerId: string;
  traceId: string;
}

export interface RunAgentInput {
  userId: string;
  projectId: string;
  runId: string;
  prompt: string;
  requestedModel?: string | null;
  /** True when this is a resume/retry of an interrupted run. */
  resume?: boolean;
  /**
   * Set only by a durable retry that resumes verified unfinished work. It gives
   * the next invocation one fresh, still-bounded provider-call allowance; a
   * plain inline continuation never receives it.
   */
  resumeBudgetGranted?: boolean;
  /**
   * Total wall-clock budget for this invocation, including any bounded inline
   * continuation. Defaults to the agent's `GENERATION_BUDGET_MS`; the durable
   * worker leaves it unset because its lease already bounds the invocation.
   */
  budgetMs?: number;
  /** The durable worker context. Absent means the inline `after()` path. */
  worker?: WorkerRunContext;
}

/**
 * A truthful account of what this invocation did. The inline path ignores it;
 * the scheduled worker records it in structured outcome logs, so an operator
 * can distinguish completed work, a scheduled retry and a fenced no-op.
 */
export type RunAgentOutcome =
  | { status: "completed"; runId: string }
  | { status: "failed"; runId: string; errorClass: string }
  | {
      status: "retry";
      runId: string;
      errorClass: string;
      retryAfterSeconds: number;
      /**
       * Provider usage this attempt already spent. The inline loop carries it
       * into the continuation so the eventual terminal write reports the whole
       * run; the worker persists it before scheduling and leaves it unset.
       */
      usage?: AgentUsageTotals;
      attempts?: readonly AgentProviderAttempt[];
    }
  | { status: "dead_letter"; runId: string; errorClass: string }
  | { status: "cancelled"; runId: string }
  | { status: "skipped"; runId: string; reason: string };

/** Everything a write needs to prove it still owns the run. */
interface RunGuard {
  claimedAt: string | null;
  leaseToken: string | null;
  client: SupabaseClient | null;
  traceId: string | null;
  workerId: string | null;
  jobAttempt: number;
  maxAttempts: number;
  startedAtMs: number;
  /** The one deadline shared by every pipeline stage of this invocation. */
  budget: RunBudget;
  /** Automatic inline continuations already used (never more than the cap). */
  recoveryAttempts: number;
  /**
   * Attempt relational per-call attribution for every worker call. Where the
   * migration is unavailable, a non-credit run degrades to bounded run JSON plus
   * usage logs; a credit run still fails closed.
   */
  trackProviderUsage: boolean;
  /** True only when migration 32 is a required correctness gate for this run. */
  requireProviderAttemptTracking: boolean;
  /**
   * ⚠️ PROVIDER USAGE IS CUMULATIVE FOR THE RUN. Migration 16 is explicit: a
   * manual resume resets the job-attempt budget, never the provider counters.
   * These are seeded ONCE from the row this invocation claimed, then extended
   * by every attempt of this invocation that does not write terminal state
   * itself (the inline continuation). They are never re-read mid-invocation, so
   * the same usage cannot be counted twice.
   */
  priorUsage: AgentUsageTotals;
  priorAttempts: readonly AgentProviderAttempt[];
  /**
   * ⚠️ THE RUN'S REPORTED COST SO FAR, FROM ITS OWN ROW. Attempt records are
   * kept newest-60, so a total derived from them alone silently loses earlier
   * spend. `null` means this run has no prior provider history.
   */
  priorCost: ReportedCost | null;
}

interface PersistedGenerationCheckpoint extends Partial<AgentManifest> {
  type: "mavly_generation_checkpoint";
  version: 1;
  manifest: unknown | null;
  planningCheckpoint: unknown | null;
  partialResponse: unknown | null;
  generationMode?: GenerationMode;
}

function generationCheckpointParts(value: unknown): {
  manifest: unknown;
  planningCheckpoint: unknown;
  partialResponse: unknown;
  generationMode: GenerationMode;
} {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).type === "mavly_generation_checkpoint" &&
    (value as Record<string, unknown>).version === 1
  ) {
    const record = value as Record<string, unknown>;
    return {
      manifest: record.manifest,
      planningCheckpoint: record.planningCheckpoint,
      partialResponse: record.partialResponse,
      generationMode: record.generationMode === "3d" ? "3d" : "standard",
    };
  }

  // Existing raw manifest and planning checkpoint rows remain resumable.
  return {
    manifest: value,
    planningCheckpoint: value,
    partialResponse: null,
    generationMode: "standard",
  };
}

function persistedGenerationCheckpoint(input: {
  manifest: AgentManifest | null;
  planningCheckpoint: AgentPlanningCheckpoint | null;
  partialResponse: AgentPartialResponseCheckpoint | null;
  generationMode?: GenerationMode;
}): PersistedGenerationCheckpoint {
  return {
    ...(input.manifest ?? {}),
    type: "mavly_generation_checkpoint",
    version: 1,
    manifest: input.manifest,
    planningCheckpoint: input.planningCheckpoint,
    partialResponse: input.partialResponse,
    generationMode: input.generationMode ?? "standard",
  };
}

function parsePartialResponseCheckpoint(value: unknown): AgentPartialResponseCheckpoint | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const path = sanitizeProjectPath(record.path);
  if (
    record.type !== "mavly_partial_response_checkpoint" ||
    record.version !== 1 ||
    !path ||
    typeof record.content !== "string" ||
    Buffer.byteLength(record.content, "utf8") === 0 ||
    Buffer.byteLength(record.content, "utf8") > MAX_PARTIAL_RESPONSE_BYTES ||
    (record.sourceHash !== null &&
      (typeof record.sourceHash !== "string" || !/^[a-f0-9]{64}$/.test(record.sourceHash))) ||
    (record.failureCode !== "TIMEOUT" &&
      record.failureCode !== "OUTPUT_LIMIT" &&
      record.failureCode !== "TRANSIENT") ||
    (record.timeoutClassification !== null &&
      record.timeoutClassification !== "idle" &&
      record.timeoutClassification !== "absolute") ||
    (record.providerAttemptId !== null &&
      (typeof record.providerAttemptId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          record.providerAttemptId,
        ))) ||
    typeof record.model !== "string" ||
    !/^[A-Za-z0-9._:/-]{1,120}$/.test(record.model) ||
    typeof record.capturedAt !== "string" ||
    !Number.isFinite(Date.parse(record.capturedAt))
  ) {
    return null;
  }

  return {
    type: "mavly_partial_response_checkpoint",
    version: 1,
    path,
    sourceHash: record.sourceHash as string | null,
    content: record.content,
    /**
     * The guard above already proved these three values are members of their
     * unions; TypeScript cannot follow narrowing through a
     * `Record<string, unknown>` across a compound condition, so the assertions
     * restate what the runtime check established.
     */
    failureCode: record.failureCode as AgentPartialResponseCheckpoint["failureCode"],
    timeoutClassification:
      record.timeoutClassification as AgentPartialResponseCheckpoint["timeoutClassification"],
    providerAttemptId: record.providerAttemptId as string | null,
    model: record.model,
    capturedAt: record.capturedAt,
  };
}

function partialResponseSourceHash(content: string | null): string | null {
  return content === null
    ? null
    : createHash("sha256").update(content, "utf8").digest("hex");
}

interface FailInput {
  message: string;
  before?: readonly SnapshotFile[];
  baseline?: SnapshotSummary | null;
  failure?: AgentGenerationFailure;
  signals?: FailureSignals;
  /**
   * Paths the engine truncated with a saved partial response. Carried separately
   * from `failure` because the completion gate can fail on a SUCCESSFUL
   * generation whose files are still incomplete.
   */
  truncatedPaths?: readonly string[];
  /**
   * ⚠️ FORCE A TERMINAL WRITE. Used when retrying could duplicate a paid
   * execution (the independent engine was already asked to run). It disables the
   * inline continuation, the inline→worker hand-off and the worker retry, but
   * never changes the failure classification or the terminal wording.
   */
  terminal?: boolean;
  /**
   * The engine path has no per-request attempt records: it reports aggregate
   * usage and provider cost. These carry that evidence into the terminal write
   * so a failed engine run still records what it actually spent.
   */
  usageOverride?: AgentUsageTotals;
  costOverride?: ReportedCost;
}

/** One measured stage sample. Duration and path only — never prompt or source. */
function emitStageSample(
  input: RunAgentInput,
  guard: RunGuard,
  stage: GenerationStage,
  startedAtMs: number,
  temperature: ExecutionTemperature,
): void {
  const sample = stageTiming(stage, startedAtMs, Date.now(), temperature);
  emitGenerationEvent("generation.stage_timing", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    workerId: guard.workerId,
    attempt: guard.jobAttempt,
    stage: sample.stage,
    durationMs: sample.durationMs,
    coldStart: sample.temperature === "cold",
  });
}

/**
 * ═══ ONE INVOCATION BOUNDARY, NOT A RUN TOTAL ════════════════════════════════
 *
 * `generation.completed.durationMs` measures only the tick that happened to
 * finish the run. A 15–20 minute run spans several ticks, and no existing event
 * carries the sum. Emitting one boundary per invocation lets an operator:
 *
 *   · sum `invocationMs`                   → actual execution time;
 *   · compare with `runElapsedMs`          → time spent waiting between ticks;
 *   · group by `traceId` + `runId`         → the full run timeline.
 *
 * `runElapsedMs` is derived from durable admission/terminal timestamps and is
 * `null` while the run is live; it is emitted only at terminal boundaries where
 * `finished_at` has been written. No clock is reset here and no generation
 * behaviour changes.
 */
function emitInvocationBoundary(
  input: RunAgentInput,
  guard: RunGuard,
  outcome: RunAgentOutcome,
  run: { enqueued_at?: string | null; finished_at?: string | null } | null,
): void {
  const invocationMs = elapsedMs(guard.startedAtMs, Date.now());
  const totalMs = run ? runElapsedMs(run.enqueued_at, run.finished_at) : null;
  emitGenerationEvent("generation.invocation", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    workerId: guard.workerId,
    attempt: guard.jobAttempt,
    status: outcome.status,
    invocationMs,
    ...(totalMs === null ? {} : { runElapsedMs: totalMs }),
    ...(outcome.status === "skipped" && outcome.reason ? { reason: outcome.reason } : {}),
  });
}

/**
 * The run's cumulative provider usage and reported cost, once per terminal write.
 *
 * ⚠️ TOKENS, CALLS, RETRIES AND COST ARE CUMULATIVE FOR THE RUN and do not depend
 * on the retained attempt list. `repairRequests` DOES: it is derived from the
 * bounded records the row still holds, so it is a floor, never a completeness
 * claim. No prompt, source, credential or provider body is included.
 */
function emitUsageSummary(
  input: RunAgentInput,
  guard: RunGuard,
  usage: AgentUsageTotals,
  cost: ReportedCost,
  attempts: readonly AgentProviderAttempt[],
): void {
  emitGenerationEvent("generation.usage_summary", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    workerId: guard.workerId,
    attempt: guard.jobAttempt,
    providerRequests: usage.attempts,
    retryRequests: usage.retries,
    repairRequests: attempts.filter((attempt) => attempt.phase === "repair").length,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    reasoningTokens: usage.reasoningTokens,
    costUsd: cost.costUsd,
    costKnown: cost.known,
  });
}

/**
 * Persist the run's cumulative reported cost from the INLINE path.
 *
 * ⚠️ `finishRun` CANNOT DO THIS. It uses the owner's client, whose UPDATE grant
 * excludes `reported_cost_usd`/`cost_known` on purpose (migration 16), so those
 * fields are ignored unless it holds a worker lease. Migration 77's fenced RPC,
 * reached through the confined service-role cost client, is the only trusted
 * writer for an inline run — and it must run BEFORE the terminal write, while
 * this invocation still holds the `claimed_at` fence.
 *
 * Best effort and never fatal: accounting must not decide a generation outcome.
 * A worker run is a no-op here because it persists these columns itself.
 */
async function persistRunProviderCost(
  input: RunAgentInput,
  guard: RunGuard,
  usage: AgentUsageTotals,
  cost: ReportedCost,
): Promise<void> {
  await persistInlineProviderCost({
    runId: input.runId,
    projectId: input.projectId,
    userId: input.userId,
    claimedAt: guard.claimedAt,
    attemptCount: usage.attempts,
    previousAttemptCount: guard.priorUsage.attempts,
    cost,
    previousCost: guard.priorCost,
    workerOwned: !!guard.leaseToken,
    traceId: guard.traceId,
  });
}

/**
 * The cumulative counters this invocation starts from.
 *
 * ⚠️ SEEDED ONCE, FROM THE CLAIMED ROW. Re-reading the row later would include
 * this invocation's own terminal write and double-count it.
 */
function carriedUsage(
  run: RunRow,
): Pick<RunGuard, "priorUsage" | "priorAttempts" | "priorCost"> {
  const attempts = persistedAttempts(run.provider_attempts);
  const hasPriorCalls = run.attempt_count > 0 || attempts.length > 0;
  return {
    priorUsage: seededUsage({
      promptTokens: run.prompt_tokens,
      completionTokens: run.completion_tokens,
      totalTokens: run.total_tokens,
      reasoningTokens: run.reasoning_tokens,
      attemptCount: run.attempt_count,
    }),
    priorAttempts: attempts,
    /**
     * A run with no recorded provider call has NO prior cost — not an unknown one.
     * Reporting `{costUsd: null, known: false}` for a fresh row would make every
     * manageable run look cost-unknown the moment it added its first attempt.
     */
    priorCost: hasPriorCalls
      ? {
          costUsd: typeof run.reported_cost_usd === "number" ? run.reported_cost_usd : null,
          known: run.cost_known === true && typeof run.reported_cost_usd === "number",
        }
      : null,
  };
}

export async function runAgent(input: RunAgentInput): Promise<RunAgentOutcome> {
  if (input.worker) return runWorkerAgent(input, input.worker);
  return runInlineAgent(input);
}

// ── Inline `after()` path ───────────────────────────────────────────────────

async function runInlineAgent(input: RunAgentInput): Promise<RunAgentOutcome> {
  const claimed = await claimRun(input.projectId, input.runId);
  if (isStoreFailure(claimed)) {
    console.error(`[mavly] could not claim run ${input.runId}:`, claimed.error);
    return { status: "skipped", runId: input.runId, reason: "claim_failed" };
  }
  if (!claimed.data) {
    // Another invocation owns this run, or it already reached a terminal state.
    console.warn(`[mavly] run ${input.runId} was already claimed or is not queued`);
    return { status: "skipped", runId: input.runId, reason: "not_queued" };
  }

  const run = claimed.data;
  /**
   * ⚠️ ONE BUDGET FOR CLAIM + RECOVERY. The inline path has no scheduler and no
   * second lease: a continuation must fit inside the SAME wall-clock budget as
   * the original attempt, and only one continuation is allowed.
   */
  const budget = runBudgetFor(
    Date.now(),
    Math.max(30_000, input.budgetMs ?? GENERATION_BUDGET_MS),
  );
  const guard: RunGuard = {
    claimedAt: run.claimed_at ?? run.started_at,
    leaseToken: null,
    client: null,
    traceId: run.trace_id,
    workerId: null,
    jobAttempt: 1,
    maxAttempts: 1 + MAX_INLINE_RECOVERY_ATTEMPTS,
    startedAtMs: budget.startedAtMs,
    budget,
    recoveryAttempts: 0,
    trackProviderUsage: false,
    requireProviderAttemptTracking: false,
    ...carriedUsage(run),
  };

  /**
   * ⚠️ BOUNDED, NOT AN UNBOUNDED LOOP. At most `MAX_INLINE_RECOVERY_ATTEMPTS`
   * continuations are possible. `fail()` asks for one only for a recoverable
   * class, while the attempt budget is unused, and when a real recovery window
   * remains; otherwise it writes the terminal failure itself.
   */
  let outcome: RunAgentOutcome = {
    status: "skipped",
    runId: input.runId,
    reason: "not_started",
  };
  let currentRun = run;

  for (let attempt = 0; attempt <= MAX_INLINE_RECOVERY_ATTEMPTS; attempt += 1) {
    guard.recoveryAttempts = attempt;
    try {
      outcome = await execute(
        attempt === 0 ? input : { ...input, resume: true },
        currentRun,
        guard,
      );
    } catch (error) {
      if (error instanceof RunSupersededError || error instanceof RunLeaseLostError) {
        // A newer attempt owns this run now; write nothing.
        outcome = { status: "skipped", runId: input.runId, reason: "superseded" };
        break;
      }
      if (error instanceof RunCancelledError) {
        // The user's cancel is already terminal; do not overwrite it. The guarded
        // update below is a no-op when the cancellation landed first.
        const cancelled = await finishRun(input.runId, "cancelled", "The run was cancelled by the user.", {
          stage: "cancelled",
          errorCode: "RUN_CANCELLED",
          ...guardPatch(guard),
        });
        if (cancelled) {
          // ⚠️ A CANCELLED RUN IS NOT CHARGED. The release RPC refuses a
          // completed run, so this cannot be used to escape a legitimate charge.
          await releaseRunCredits({
            runId: input.runId,
            projectId: input.projectId,
            traceId: guard.traceId,
            client: guard.client,
            reason: "Run cancelled before completion",
          });
          await recordRunUsage({
            runId: input.runId,
            projectId: input.projectId,
            traceId: guard.traceId,
            client: guard.client,
          });
        }
        outcome = { status: "cancelled", runId: input.runId };
        break;
      }
      const message = error instanceof Error ? error.message : String(error);
      outcome = await fail(input, guard, {
        message: `The agent run failed unexpectedly: ${message}`,
        ...(error instanceof RunStoreError
          ? { signals: { code: "GENERATION_PERSIST_FAILED" } }
          : {}),
      });
    }

    if (outcome.status !== "retry") break;

    /**
     * The `retry` outcome already contains this invocation's cumulative totals.
     * Persist them as absolute run totals before continuing so a process
     * interruption cannot discard the failed attempt; the next invocation will
     * seed from this row, while this guard prevents double-counting locally.
     */
    /**
     * The continuation must not re-price the attempts it is inheriting. The
     * prior total is extended by exactly this invocation's attempts, which are
     * the ones the row now carries.
     */
    const continuationCost = combineReportedCost(guard.priorCost, outcome.attempts ?? []);
    /**
     * ⚠️ PERSISTED BEFORE THE GUARD IS ADVANCED, so the fence comparison still
     * sees the pre-invocation attempt count as "previous" and the row receives
     * the new total. The owner client cannot write the cost columns; migration
     * 77's fenced RPC is the trusted writer.
     */
    await persistRunProviderCost(input, guard, outcome.usage, continuationCost);
    guard.priorUsage = outcome.usage;
    guard.priorAttempts = outcome.attempts;
    guard.priorCost = continuationCost;
    const usagePersisted = await heartbeatRun(
      input.runId,
      {
        attemptCount: outcome.usage.attempts,
        promptTokens: outcome.usage.promptTokens,
        completionTokens: outcome.usage.completionTokens,
        totalTokens: outcome.usage.totalTokens,
        reasoningTokens: outcome.usage.reasoningTokens,
        providerAttempts: outcome.attempts,
        providerRequestId:
          lastProviderRequestId(outcome.attempts) ?? currentRun.provider_request_id,
        expectedClaimedAt: guard.claimedAt ?? undefined,
      },
      guard.client,
    );
    if (!usagePersisted) {
      emitGenerationEvent("generation.heartbeat_failed", {
        traceId: guard.traceId,
        runId: input.runId,
        projectId: input.projectId,
        reason: "inline_recovery_usage_persist_failed",
      });
      outcome = { status: "skipped", runId: input.runId, reason: "recovery_usage_persist_failed" };
      break;
    }

    /**
     * `fail` only asks for this when a real window remains. Re-check anyway so a
     * slow failure path can never start a zero-length continuation, and finish
     * honestly when the retry cannot actually be made.
     */
    const remaining = remainingRunMs(guard.budget, Date.now());
    if (attempt >= MAX_INLINE_RECOVERY_ATTEMPTS || remaining < MIN_INLINE_RECOVERY_WINDOW_MS) {
      guard.recoveryAttempts = MAX_INLINE_RECOVERY_ATTEMPTS;
      outcome = await fail(input, guard, {
        message:
          "The run could not continue within its remaining time budget. Completed batches were saved and the run can be resumed.",
        signals: { code: "GENERATION_TIMEOUT" },
      });
      break;
    }

    /**
     * Re-read before continuing: this is the persisted manifest, checkpoint
     * state and cancellation signal — not the row this invocation claimed.
     */
    const latest = await getRun(input.projectId, input.runId, guard.client);
    if (isStoreFailure(latest)) {
      outcome = { status: "skipped", runId: input.runId, reason: "recovery_unavailable" };
      break;
    }
    if (!latest.data || latest.data.finished_at) {
      outcome = { status: "skipped", runId: input.runId, reason: "already_finished" };
      break;
    }
    if (latest.data.stage === "cancelled" || latest.data.cancellation_requested_at) {
      outcome = { status: "cancelled", runId: input.runId };
      break;
    }

    currentRun = latest.data;
  }

  await recordMemoryForOutcome(input, guard, outcome);
  emitInvocationBoundary(input, guard, outcome, {
    enqueued_at: run.enqueued_at,
    finished_at:
      outcome.status === "completed" ||
      outcome.status === "failed" ||
      outcome.status === "dead_letter" ||
      outcome.status === "cancelled"
        ? new Date(Date.now()).toISOString()
        : null,
  });
  return outcome;
}

// ── Durable worker path ─────────────────────────────────────────────────────

async function runWorkerAgent(
  input: RunAgentInput,
  worker: WorkerRunContext,
): Promise<RunAgentOutcome> {
  const latest = await getRun(input.projectId, input.runId, worker.client);
  if (isStoreFailure(latest)) {
    emitWorkerError(input, worker, "store_unavailable");
    return { status: "skipped", runId: input.runId, reason: "store_unavailable" };
  }

  const run = latest.data;
  if (!run) return { status: "skipped", runId: input.runId, reason: "run_missing" };
  if (run.dispatch_mode !== "worker") {
    return { status: "skipped", runId: input.runId, reason: "not_worker_dispatched" };
  }
  if (run.finished_at) {
    return run.stage === "cancelled"
      ? { status: "cancelled", runId: input.runId }
      : { status: "skipped", runId: input.runId, reason: "already_finished" };
  }
  if (run.stage === "cancelled" || run.cancellation_requested_at) {
    return { status: "cancelled", runId: input.runId };
  }
  if (run.lease_token !== worker.leaseToken) {
    return { status: "skipped", runId: input.runId, reason: "lease_mismatch" };
  }
  if (
    run.stage !== "validating" &&
    run.stage !== "generating" &&
    run.stage !== "retrying"
  ) {
    return { status: "skipped", runId: input.runId, reason: "not_execution_stage" };
  }

  /**
   * ⚠️ THE SERVICE-ROLE WORKER RE-VERIFIES THE OWNER. `claim_generation_job`
   * returned an owner, but this module never trusts a claim answer as proof.
   * A missing row and a foreign row are the same non-enumerating refusal.
   */
  const project = await getProject(input.userId, input.projectId, worker.client);
  if (isStoreFailure(project)) {
    emitWorkerError(input, worker, "store_unavailable");
    return { status: "skipped", runId: input.runId, reason: "store_unavailable" };
  }
  if (!project.data || project.data.user_id !== input.userId) {
    emitWorkerError(input, worker, "owner_mismatch");
    return { status: "skipped", runId: input.runId, reason: "owner_mismatch" };
  }

  /**
   * ⚠️ A LIVE HOLD OR A CONFIGURED CREDIT COHORT MAKES MIGRATION 32 MANDATORY.
   * For an ordinary run we still TRY the attribution write, but a missing RPC
   * must not change existing DeepSeek behavior: the bounded run attempts and
   * usage logs remain authoritative until the operator applies the forward-only
   * migration.
   */
  const liveReservation = await worker.client
    .from("credit_reservations")
    .select("id")
    .eq("run_id", input.runId)
    .eq("status", "reserved")
    .maybeSingle();
  if (liveReservation.error) {
    emitWorkerError(input, worker, "credit_reservation_check_failed");
    return {
      status: "skipped",
      runId: input.runId,
      reason: "credit_reservation_check_failed",
    };
  }
  const creditConfig = creditsConfig();
  const requireProviderAttemptTracking =
    !!liveReservation.data ||
    (creditConfig.requested &&
      isProjectInCreditsCohort(input.projectId, creditConfig));

  const guard: RunGuard = {
    claimedAt: run.claimed_at,
    leaseToken: worker.leaseToken,
    client: worker.client,
    traceId: worker.traceId,
    workerId: worker.workerId,
    jobAttempt: worker.jobAttempt,
    maxAttempts: worker.maxJobAttempts,
    startedAtMs: Date.now(),
    /**
     * ⚠️ THE TICK MUST FIT INSIDE THE FUNCTION. The lease (420 s) is a backstop
     * and is deliberately longer than the serverless limit (300 s); the WORK
     * budget is not. It is derived from the function limit minus what this same
     * tick still has to do afterwards — finalization and the post-coding reviews.
     * A budget larger than that is how a tick gets killed after the terminal
     * run write but before the user-facing message.
     */
    budget: runBudgetFor(
      Date.now(),
      Math.max(
        30_000,
        input.budgetMs ?? workerGenerationBudgetMs(0),
      ),
    ),
    recoveryAttempts: MAX_INLINE_RECOVERY_ATTEMPTS,
    /**
     * EVERY worker attempt is offered to migration 32's lease-fenced RPC, so a
     * deployed schema preserves the real Coder role for non-credit runs too.
     * Migration 86's per-request row then updates that same attempt key without
     * overwriting the server-derived role.
     */
    trackProviderUsage: true,
    requireProviderAttemptTracking,
    ...carriedUsage(run),
  };

  let outcome: RunAgentOutcome;
  try {
    outcome = await execute(input, run, guard);
  } catch (error) {
    if (error instanceof RunSupersededError || error instanceof RunLeaseLostError) {
      emitGenerationEvent("generation.lease_lost", {
        traceId: guard.traceId,
        runId: input.runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        attempt: guard.jobAttempt,
        reason: "fenced_off",
      });
      return { status: "skipped", runId: input.runId, reason: "lease_lost" };
    }
    if (error instanceof RunCancelledError) {
      outcome = { status: "cancelled", runId: input.runId };
    } else {
      const message = error instanceof Error ? error.message : String(error);
      outcome = await fail(input, guard, {
        message: `The agent run failed unexpectedly: ${message}`,
        ...(error instanceof RunStoreError
          ? { signals: { code: "GENERATION_PERSIST_FAILED" } }
          : {}),
      });
    }
  }
  if (
    outcome.status === "failed" ||
    outcome.status === "dead_letter" ||
    outcome.status === "cancelled"
  ) {
    await reconcileWorkflowOutcome(input, guard);
  }
  await recordMemoryForOutcome(input, guard, outcome);
  /**
   * The claimed row carries `enqueued_at`. For a terminal outcome the terminal
   * timestamp is this invocation's end, which is when `finished_at` was written;
   * a retry/skip has no terminal timestamp, so `runElapsedMs` is omitted rather
   * than fabricated. This is one extra log line, not an extra database read.
   */
  emitInvocationBoundary(input, guard, outcome, {
    enqueued_at: run.enqueued_at,
    finished_at:
      outcome.status === "completed" ||
      outcome.status === "failed" ||
      outcome.status === "dead_letter" ||
      outcome.status === "cancelled"
        ? new Date(Date.now()).toISOString()
        : null,
  });
  return outcome;
}

async function reconcileWorkflowOutcome(
  input: RunAgentInput,
  guard: RunGuard,
): Promise<void> {
  if (!guard.client) return;

  let result: Awaited<ReturnType<typeof reconcileWorkflowForRun>>;
  try {
    result = await reconcileWorkflowForRun(
      guard.client,
      input.projectId,
      input.runId,
      guard.claimedAt,
    );
  } catch {
    emitGenerationEvent("generation.worker_error", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      reason: "workflow_reconciliation_failed",
      errorClass: "transport",
    });
    return;
  }
  if (isWorkflowStoreFailure(result)) {
    emitGenerationEvent("generation.worker_error", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      reason: "workflow_reconciliation_failed",
      errorClass: result.code,
    });
    return;
  }

  if (
    result.data.status === "reconciled" ||
    result.data.status === "already_terminal" ||
    result.data.status === "no_workflow"
  ) {
    return;
  }

  emitGenerationEvent("generation.worker_error", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    workerId: guard.workerId,
    reason: `workflow_reconciliation_${result.data.status}`,
  });
}

/**
 * Best-effort Phase 8 failure note. Success/cancellation/retry are deliberately
 * not recorded; a memory outage never changes the run outcome.
 */
async function recordMemoryForOutcome(
  input: RunAgentInput,
  guard: RunGuard,
  outcome: RunAgentOutcome,
): Promise<void> {
  if (outcome.status !== "failed" && outcome.status !== "dead_letter") return;
  const memoryOutcome: MemoryRunOutcome = {
    runId: input.runId,
    status: outcome.status,
    errorClass: outcome.errorClass,
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      recordRunFailureMemory({
        client: guard.client,
        userId: input.userId,
        projectId: input.projectId,
        outcome: memoryOutcome,
      }),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 3_000);
      }),
    ]);
  } catch {
    // recordRunFailureMemory already swallows/logs; this is a last-resort guard.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function emitWorkerError(
  input: RunAgentInput,
  worker: WorkerRunContext,
  reason: string,
): void {
  emitGenerationEvent("generation.worker_error", {
    traceId: worker.traceId,
    runId: input.runId,
    projectId: input.projectId,
    workerId: worker.workerId,
    reason,
  });
}

// ── Ownership errors ────────────────────────────────────────────────────────

class RunCancelledError extends Error {
  constructor() {
    super("RUN_CANCELLED");
    this.name = "RunCancelledError";
  }
}

class RunSupersededError extends Error {
  constructor() {
    super("RUN_SUPERSEDED");
    this.name = "RunSupersededError";
  }
}

class RunLeaseLostError extends Error {
  constructor() {
    super("LEASE_LOST");
    this.name = "RunLeaseLostError";
  }
}

class RunStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunStoreError";
  }
}

/**
 * Read the owner's connected Supabase schema as bounded, prompt-ready text.
 *
 * ⚠️ RETURNS NULL FOR EVERY NON-HAPPY PATH, ON PURPOSE. This is optional
 * advisory context: a project with no Supabase connection, a deployment without
 * the OAuth app configured, a revoked token, a missing scope or an upstream
 * failure all mean "no schema context", never a failed run. The generation
 * pipeline then behaves exactly as it did before this integration existed.
 *
 * ⚠️ THE PROVIDER MUST BE THE ACTIVE ONE. Reading a schema the generated app is
 * not actually going to use would put the wrong tables in the prompt.
 */
async function loadSupabaseSchemaForRun(input: {
  projectId: string;
  userId: string;
  projectType: "website" | "android";
  client: SupabaseClient | null;
}): Promise<string | null> {
  if (input.projectType !== "website" || !input.client) return null;

  const config = supabaseOAuthConfig();
  if (!config.ok) return null;

  try {
    const providers = await readBackendProviders({
      client: input.client,
      projectId: input.projectId,
    });
    if (providers.ok === false) return null;

    const active = providers.data.find(
      (entry) => entry.provider === "external_supabase" && entry.active,
    );
    /**
     * ⚠️ THE REF COMES FROM THE PROVIDER ROW, NOT FROM THE MODEL. The broker
     * refuses a ref that is not the connected one, so this is also the value it
     * will accept.
     */
    const projectRef =
      active && typeof active.config.projectRef === "string" ? active.config.projectRef : null;
    if (!projectRef) return null;

    return await loadSupabaseSchemaContext({
      client: input.client,
      userId: input.userId,
      projectId: input.projectId,
      config: config.config,
      projectRef,
    });
  } catch {
    /**
     * ⚠️ AN OPTIONAL INTEGRATION NEVER FAILS A RUN. Any throw here is swallowed
     * and reported as "no schema context".
     */
    return null;
  }
}

/**
 * Re-read the run before a write and refuse to continue unless THIS invocation
 * still owns it.
 *
 * ⚠️ A STORE FAILURE IS NOT PERMISSION. The old inline path returned on a read
 * error and kept writing; that could overwrite a run another attempt owned.
 * It now throws a retryable persistence failure instead.
 */
async function assertRunOwned(input: RunAgentInput, guard: RunGuard): Promise<void> {
  const latest = await getRun(input.projectId, input.runId, guard.client);
  if (isStoreFailure(latest)) {
    throw new RunStoreError(`Could not re-read the run before a write: ${latest.error}`);
  }
  const current = latest.data;
  if (!current) throw new RunSupersededError();
  if (current.stage === "cancelled" || current.cancellation_requested_at) {
    throw new RunCancelledError();
  }
  if (current.finished_at) throw new RunSupersededError();

  if (guard.leaseToken) {
    if (current.lease_token !== guard.leaseToken) throw new RunLeaseLostError();
  } else if (!guard.claimedAt || current.claimed_at !== guard.claimedAt) {
    throw new RunSupersededError();
  }

  const statusClient = guard.client ?? (await createSupabaseServerClient());
  if (!statusClient) {
    throw new RunStoreError("Could not verify account status before continuing the run.");
  }
  const restriction = guard.leaseToken
    ? await statusClient.rpc("account_user_is_restricted", { p_user_id: input.userId })
    : await statusClient.rpc("current_user_is_restricted");
  if (restriction.error || typeof restriction.data !== "boolean") {
    throw new RunStoreError("Could not verify account status before continuing the run.");
  }
  if (!restriction.data) return;

  const cancelled = await finishRun(
    input.runId,
    "cancelled",
    "The run was cancelled because this account is suspended.",
    {
      stage: "cancelled",
      errorCode: "ACCOUNT_SUSPENDED",
      ...guardPatch(guard),
    },
    statusClient,
  );
  if (cancelled && guard.leaseToken) {
    await releaseRunCredits({
      runId: input.runId,
      projectId: input.projectId,
      traceId: guard.traceId,
      client: statusClient,
      reason: "Generation cancelled because the account is suspended",
    });
    await recordRunUsage({
      runId: input.runId,
      projectId: input.projectId,
      traceId: guard.traceId,
      client: statusClient,
    });
  }
  throw new RunCancelledError();
}

// ── The run itself ──────────────────────────────────────────────────────────

/**
 * Publish one grounded activity event. This is a VIEW of work already done:
 * a persistence failure is logged and never changes the run outcome.
 */
async function publishActivity(
  context: ActivityProducerContext,
  input: EmitActivityInput,
): Promise<void> {
  try {
    await emitActivity(context, input);
  } catch (error) {
    console.warn("[agent-activity] producer failed", error);
  }
}

/**
 * Backend-owned cancellation watcher for ONE generation invocation.
 *
 * The authenticated cancel endpoint durably writes `cancellation_requested_at`
 * and the terminal `cancelled` stage. It cannot recall a provider request that
 * was already accepted. This watcher polls the authoritative run row from the
 * SERVER and aborts the in-flight provider call as soon as the request is
 * observed, so a long streamed response does not keep billing or writing after
 * a cancel. It is an observer only: it never keeps a run alive, never writes to
 * the run, and stops when this invocation settles. A transient read failure is
 * ignored; the next tick retries.
 */
const CANCEL_WATCH_MS = 2_000;

function watchRunCancellation(
  input: RunAgentInput,
  guard: RunGuard,
  controller: AbortController,
): () => void {
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped || controller.signal.aborted) return;
    void getRun(input.projectId, input.runId, guard.client)
      .then((latest) => {
        if (stopped || controller.signal.aborted || isStoreFailure(latest)) return;
        const run = latest.data;
        if (
          !run ||
          run.stage === "cancelled" ||
          !!run.cancellation_requested_at ||
          !!run.finished_at
        ) {
          controller.abort();
        }
      })
      .catch(() => {
        // A failed observation must never cancel work; the next tick retries.
      });
  }, CANCEL_WATCH_MS);
  // Node's timer object can unref; the browser's numeric id cannot. Neither
  // keeps a server alive after the invocation settles (the finally clears it).
  (timer as unknown as { unref?: () => void }).unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

async function execute(
  input: RunAgentInput,
  run: RunRow,
  guard: RunGuard,
): Promise<RunAgentOutcome> {
  const runId = input.runId;
  const client = guard.client;

  /**
   * The activity context is derived from the real run. There is no separate
   * conversation state machine here: a conversation-only message never reaches
   * this function, so no generation activity can be shown for one.
   */
  /**
   * The locale is immutable for this run: captured once at launch from the
   * trusted conversation record and read here by both inline and worker paths.
   * A retry or reconnect therefore never changes the event language.
   */
  const capturedLocale = await readRunLocale(runId);
  const runLocale = capturedLocale.ok ? capturedLocale.data.locale : "en";
  const activityContext: ActivityProducerContext = {
    runId,
    conversationId: capturedLocale.ok ? capturedLocale.data.conversationId : null,
    projectId: input.projectId,
    locale: runLocale,
    target: "standard_web",
    /**
     * The request correlation id is the run's durable trace id, captured once so
     * every event of this run can be retrieved by one id. It is a non-secret
     * 32-hex value and is never derived from a browser value.
     */
    requestId: guard.traceId ?? run.trace_id ?? null,
    guard: {
      leaseToken: guard.leaseToken,
      claimedAt: guard.claimedAt,
      leaseSeconds: WORKER_LEASE_SECONDS,
    },
  };
  const executeStartedAt = Date.now();

  await assertRunOwned(input, guard);

  const project = await getProject(input.userId, input.projectId, client);
  if (isStoreFailure(project)) {
    return fail(input, guard, {
      message: `Could not verify the project type before generation: ${project.error}`,
      signals: { code: "GENERATION_PERSIST_FAILED" },
    });
  }
  if (!project.data || project.data.user_id !== input.userId) {
    return fail(input, guard, {
      message: "The project could not be verified for this generation run.",
      signals: { code: "GENERATION_PERSIST_FAILED" },
    });
  }
  const projectType: AgentProjectType =
    project.data.project_type === "android" ? "android" : "website";
  const androidPackage =
    projectType === "android" ? androidPackageForProject(input.projectId) : null;

  const alive = await heartbeatRun(
    runId,
    {
      stage: "validating",
      ...(guard.leaseToken
        ? { expectedLeaseToken: guard.leaseToken, leaseSeconds: WORKER_LEASE_SECONDS }
        : { expectedClaimedAt: guard.claimedAt ?? undefined }),
    },
    client,
  );
  if (guard.leaseToken && !alive) throw new RunLeaseLostError();

  await touchProject(input.userId, input.projectId, client);

  /**
   * A Figma link in the prompt is a reference the agent must actually read.
   * Resolve it before anything is written: a missing connection or an expired
   * token is a clear failure, not a reason to invent a design from the URL.
   */
  const design = await loadFigmaDesignContext({
    projectId: input.projectId,
    userId: input.userId,
    prompt: input.prompt,
    client,
  });
  if (design.ok === false) {
    return fail(input, guard, { message: design.error });
  }

  /**
   * ═══ CONNECTED SUPABASE SCHEMA (READ-ONLY, ADVISORY) ══════════════════════
   *
   * When the owner has connected their own Supabase project through Management
   * API OAuth, the agent builds against the REAL schema instead of inventing one.
   * The read goes through the broker, so the model never sees a token.
   *
   * ⚠️ EVERY FAILURE HERE IS SILENT AND NON-FATAL. A missing connection, an
   * unconfigured deployment, a revoked token or an upstream error must not fail a
   * generation run — the run simply proceeds without schema context, exactly as
   * it would for a project that never connected Supabase. Claiming otherwise
   * would turn an optional integration into a hard dependency.
   *
   * ⚠️ WEBSITE ONLY. The Android profile has its own contract and never reads a
   * customer database.
   */
  const supabaseSchema = await loadSupabaseSchemaForRun({
    projectId: input.projectId,
    userId: input.userId,
    projectType,
    client,
  });

  await assertRunOwned(input, guard);

  /**
   * ⚠️ THE WORK LOG IS ENSURED BEFORE PLANNING AND THE LEGACY RULES FILE IS
   * REMOVED. The policy itself is server-internal and always available, so a
   * storage failure fails the run truthfully instead of silently continuing.
   * Android is untouched. This runs while this attempt still owns the fence.
   */
  const ruleFiles = await ensureProjectRuleFiles({
    userId: input.userId,
    projectId: input.projectId,
    projectType,
    client,
  });
  if (!ruleFiles.ok) {
    return fail(input, guard, {
      message: (ruleFiles as { ok: false; error: string }).error,
      signals: { code: "GENERATION_PERSIST_FAILED" },
    });
  }

  let current = await listFiles(input.projectId, client);
  if (isStoreFailure(current)) {
    return fail(input, guard, {
      message: `Could not read the project files: ${current.error}`,
      signals: { code: "GENERATION_PERSIST_FAILED" },
    });
  }

  /**
   * ═══ SAFE STARTER BOOTSTRAP ════════════════════════════════════════════════
   *
   * A project created before this starter existed may still have only the
   * `.mavly` control files. It receives the starter once, at its first run, so a
   * legacy project is fixed without a blanket backfill and without touching a
   * project that already has generated or imported source
   * (`ensureProjectStarterFiles` refuses both).
   *
   * ⚠️ AN EXPO REQUEST IS NOT A NEXT.JS PROJECT. The website starter is removed
   * only when EVERY file still has its exact server-authored content — a file the
   * user edited is never deleted — and the Expo starter is then seeded. Without
   * this, `next.config.ts` would make the runtime detector classify the generated
   * Expo app as Next.js.
   */
  if (projectType === "website") {
    const expoIntent = shouldGenerateExpoWeb({
      projectType,
      prompt: input.prompt,
      existingFiles: current.data,
    });
    if (expoIntent) {
      const cleared = await removePristineStarterFiles({
        userId: input.userId,
        projectId: input.projectId,
        client,
      });
      if (!cleared.ok) {
        return fail(input, guard, {
          message: (cleared as { ok: false; error: string }).error,
          signals: { code: "GENERATION_PERSIST_FAILED" },
        });
      }
      const removedPaths = (cleared as { removedPaths?: string[] }).removedPaths ?? [];
      /**
       * ⚠️ THE EXPO STARTER REPLACES THE NEXT.JS ONE. It is seeded only after the
       * pristine website files are gone, so the two inventories never coexist and
       * a project with real source keeps its own files (`planMobileStarterSeed`
       * refuses to seed anything into it).
       */
      const mobile = await ensureProjectMobileStarterFiles({
        userId: input.userId,
        projectId: input.projectId,
        client,
      });
      if (!mobile.ok) {
        return fail(input, guard, {
          message: (mobile as { ok: false; error: string }).error,
          signals: { code: "GENERATION_PERSIST_FAILED" },
        });
      }
      if (removedPaths.length > 0 || mobile.seeded) {
        const reread = await listFiles(input.projectId, client);
        if (isStoreFailure(reread)) {
          return fail(input, guard, {
            message: `Could not read the project files: ${reread.error}`,
            signals: { code: "GENERATION_PERSIST_FAILED" },
          });
        }
        current = reread;
      }
    } else {
      const starter = await ensureProjectStarterFiles({
        userId: input.userId,
        projectId: input.projectId,
        projectType,
        client,
      });
      if (!starter.ok) {
        return fail(input, guard, {
          message: (starter as { ok: false; error: string }).error,
          signals: { code: "GENERATION_PERSIST_FAILED" },
        });
      }
      if ((starter as { seeded?: boolean }).seeded === true) {
        const reread = await listFiles(input.projectId, client);
        if (isStoreFailure(reread)) {
          return fail(input, guard, {
            message: `Could not read the project files: ${reread.error}`,
            signals: { code: "GENERATION_PERSIST_FAILED" },
          });
        }
        current = reread;
      }
    }
  }

  await assertRunOwned(input, guard);

  const before: SnapshotFile[] = current.data.map((file) => ({
    path: file.path,
    content: file.content,
  }));
  const existingPaths = new Set(before.map((file) => file.path));
  /**
   * ═══ MEASURED, NOT ASSUMED ═════════════════════════════════════════════════
   *
   * Queue wait and state loading are reported separately from generation: a slow
   * worker queue is an operator problem, a slow batch is a provider problem, and
   * averaging them together hides both. The temperature says whether this
   * execution started from nothing (cold) or reused verified checkpoints (warm).
   */
  const stateTemperature = executionTemperature({
    resume: input.resume === true,
    completedPathCount: 0,
    nextBatchIndex: 0,
  });
  emitStageSample(input, guard, "project_state", executeStartedAt, stateTemperature);
  const queuedMs = queueWaitMs(run.enqueued_at, run.claimed_at);
  if (queuedMs !== null) {
    emitGenerationEvent("generation.stage_timing", {
      traceId: guard.traceId,
      runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      attempt: guard.jobAttempt,
      stage: "queue_wait",
      durationMs: queuedMs,
      coldStart: stateTemperature === "cold",
    });
  }
  /**
   * Expo is a GENERATION profile, not a persisted project type. The project
   * stays a website; this flag only changes which source contract the run uses.
   * An existing Expo project keeps its profile on later updates.
   */
  const expoWeb = shouldGenerateExpoWeb({
    projectType,
    prompt: input.prompt,
    existingFiles: before,
  });
  const generationProfile = resolveGenerationProfile(projectType, expoWeb);
  const isComplete = requiredCreatePathsForProfile(
    generationProfile,
    androidPackage,
  ).every((path) => existingPaths.has(path));
  /**
   * ⚠️ STARTER FILES ARE NOT PROOF THAT THE WEBSITE WAS BUILT. A starter project
   * has `package.json`, `app/layout.tsx` and `app/page.tsx` before the first
   * generation, so required-path presence alone would classify the first request
   * as an update and cap it with the update scope limits. The server-written work
   * log is the completion signal: until a run has appended one entry, the first
   * generation stays `create`. Legacy and generated projects are unchanged.
   */
  const mode = resolveStarterAwareGenerationMode({
    projectType,
    requiredPathsComplete: isComplete,
    files: before,
  });

  /**
   * The backend classifies the change size ONCE. The same class is used by the
   * prompt, the scope guard and the work log, so they cannot disagree.
   *
   * The SCOPE is derived from the request's intent, and only then passed to the
   * planner as focus. Project size is not an input: a one-button edit in a mature
   * project is still a small edit.
   */
  const changeClassification =
    projectType === "website" && !expoWeb
      ? classifyChangeScope({
          mode,
          prompt: input.prompt,
          existingFileCount: before.filter((file) => !isAgentControlPath(file.path))
            .length,
        })
      : null;
  const changeScope: ChangeScope | null = changeClassification?.scope ?? null;
  /**
   * The resolved generation mode comes from the durable checkpoint. It is derived
   * here, before complexity classification, so the classifier receives the real
   * mode instead of a guessed default. `run`, `projectType` and `expoWeb` are all
   * resolved by this point, so hoisting this from below is behaviour-preserving.
   */
  const persistedCheckpoint = generationCheckpointParts(run.generation_manifest);
  const generationMode: GenerationMode =
    projectType === "website" && !expoWeb ? persistedCheckpoint.generationMode : "standard";
  /**
   * ⚠️ ONE-WAY RATCHET. The deterministic complexity signal may WIDEN the change
   * class but never narrow it. "Change the button colour on the new checkout
   * flow" mentions a colour, but the checkout flow is still a feature; the scope
   * classifier must not be talked into a four-file edit by the colour word.
   * The reverse is also enforced: a narrow edit that asks for a database becomes
   * a major change with full planning.
   */
  const taskComplexity = classifyRequest({
    projectId: input.projectId,
    runId,
    prompt: input.prompt,
    mode: generationMode,
    projectType,
    files: before,
  });
  const changeClass = effectiveChangeClass(
    changeClassification?.changeClass ?? null,
    taskComplexity.class,
  );
  const projectRules =
    projectType === "website" && !expoWeb && changeClass
      ? {
          rules: ruleFiles.files.rules,
          workState: ruleFiles.files.workState,
          changeClass,
          changeScope,
        }
      : null;
  /**
   * ⚠️ THE WORK LOG IS THE COMPLETION SIGNAL FOR BOTH STARTER PROFILES. A website
   * run uses the same `changeClass` as its scope guard; an Expo run has no website
   * scope guard, so its entry gets a deterministic class of its own. Both write
   * one server-authored `- Run:` line, which is what stops a starter-seeded
   * project from staying in `create` mode forever.
   */
  const workClass =
    changeClass ??
    (projectType === "website" && expoWeb
      ? classifyChange({
          mode,
          prompt: input.prompt,
          existingFileCount: before.filter((file) => !isAgentControlPath(file.path))
            .length,
        })
      : null);

  /**
   * ⭐ THE BASELINE OF THIS RUN. Created once, before the first write. On a
   * retry/resume the original baseline is reused; a second one would hide the
   * state the user actually wants to restore to.
   */
  const baseline = await ensureBaseline(input, before, guard.client, guard.traceId);

  /**
   * ═══ INDEPENDENT GENERATION ENGINE — AUTOMATIC ROUTING, FAIL-CLOSED ════════
   *
   * The decision is mechanical and defaults to the platform pipeline. Only a
   * newly-created, standard-mode, non-Expo website whose framework the engine can
   * verify is offered to the engine; every other run (Android, updates, Expo,
   * 3D, canary mismatch, opt-out, kill switch) continues below unchanged.
   *
   * ⚠️ THE ENGINE IS NEVER A FALLBACK. `decideEngineDispatch` returning
   * `platform` keeps this invocation on the existing path; an engine refusal,
   * timeout or terminal failure is written by the engine branch and is never
   * retried by running the platform pipeline for the same run.
   */
  /**
   * Attachments are read from the immutable run binding, not from the request.
   * An inline run uses the owner's RLS client; a worker run uses the client whose
   * owner and claim the worker already verified. Read once, before routing, so a
   * run with attachments is never handed to an engine that cannot receive them.
   */
  const attachmentContext = await loadRunAttachmentContext({
    client: guard.client ?? (await createSupabaseServerClient()),
    projectId: input.projectId,
    runId: input.runId,
  });

  const engineConfiguration = engineConfig();
  const engineFramework = resolveEngineFramework(before);
  const engineDispatch =
    projectType === "website" &&
    !expoWeb &&
    mode === "create" &&
    generationMode === "standard" &&
    changeClass !== null
      ? decideEngineDispatch(
          {
            projectId: input.projectId,
            projectType,
            framework: engineFramework,
            prompt: input.prompt,
            mode,
            hasAttachments:
              attachmentContext.text.trim().length > 0 ||
              attachmentContext.images.length > 0,
            hasDesignReference: typeof design.data === "string" && design.data.length > 0,
          },
          engineConfiguration,
        )
      : null;

  /**
   * ⚠️ ONLY THE FRAMEWORK MAVLY'S FINALIZATION CAN VERIFY. The engine can build a
   * `react-vite` project too, but Mavly's create-mode static verification and
   * required-path contract are the Next.js App Router profile. Routing a Vite
   * project here would guarantee a post-generation verification failure, so it
   * stays on the platform pipeline until that profile is implemented end to end.
   */
  if (
    engineDispatch &&
    "eligibility" in engineDispatch &&
    engineFramework === "next-app-router"
  ) {
    return executeOnGenerationEngine(input, run, guard, {
      eligibility: engineDispatch.eligibility,
      config: engineConfiguration,
      before,
      baseline,
      mode,
      workClass,
      temperature: stateTemperature,
    });
  }

  /** Runtime evidence is read only; this path never starts or changes a sandbox. */
  const runtimeConfig = runtimeSandboxConfig();

  /**
   * ═══ THE AUTHORITATIVE BACKEND SELECTION, RESOLVED ONCE ════════════════════
   *
   * ⚠️ RESOLVED BEFORE ANY AGENT RUNS, FROM THE DATABASE, WITH A SERVICE-ROLE
   * CLIENT. Never from UI state, local storage, conversation history or a
   * client-supplied provider name. The same object is handed to the unified
   * engineering pipeline so backend selection cannot vary by execution phase.
   *
   * ⚠️ A FAILURE IS NOT "NO BACKEND". If the context cannot be read, the run is
   * stopped with the reason. Continuing would let the coding engine fall back to
   * its own managed-backend guess, which is precisely the silent provider
   * assumption this work removes.
   */
  let backendContext: BackendAgentContext | null = null;
  let backendContextEpoch = 0;
  let backendContextProvider: BackendContextProvider = "none";
  if (guard.client) {
    const resolved = await resolveBackendContext({
      client: guard.client,
      projectId: input.projectId,
    });
    if (resolved.ok === false) {
      /**
       * ⚠️ A MISSING MIGRATION IS A DEPLOYMENT FACT, NOT A RUN FAILURE. Before
       * migration 48 is applied the RPC does not exist, and failing every run
       * would make the feature unshippable. The run proceeds with an explicitly
       * unresolved context, which the prompts state as unresolved rather than
       * guessing a provider.
       */
      if (resolved.code !== "migration_required") {
        throw new Error(`Backend selection could not be read: ${resolved.message}`);
      }
      console.warn(
        `[mavly] run ${runId}: backend context unavailable (migration 48 not applied); agents will be told the selection is unresolved.`,
      );
    } else {
      backendContext = resolved.context;
      backendContextEpoch = resolved.row.selection_epoch;
      backendContextProvider = resolved.row.backend_provider;
    }
  }

  // Now that the real target is resolved, bind it to the activity context.
  activityContext.target =
    projectType === "android" ? "android_app"
    : generationMode === "3d" ? "immersive_3d_web"
    : "standard_web";

  let resumeManifest: AgentManifest | null = parseManifest(persistedCheckpoint.manifest);
  let resumePlanningCheckpoint = parsePlanningCheckpoint(
    persistedCheckpoint.planningCheckpoint,
  );
  let resumePartialResponse = parsePartialResponseCheckpoint(
    persistedCheckpoint.partialResponse,
  );
  let completedPaths: string[] = [];
  let nextBatchIndex = 0;

  const batches = await listRunBatches(runId, client);
  if (isStoreFailure(batches)) {
    if (input.resume) {
      return fail(input, guard, {
        message: `Could not verify the saved checkpoints, so the run was not resumed: ${batches.error}`,
        before,
        baseline,
        signals: { code: "GENERATION_PERSIST_FAILED" },
      });
    }
    console.error(`[mavly] checkpoint read failed for run ${runId}:`, batches.error);
  } else {
    const verified = verifyCheckpointBatches(batches.data, before);
    completedPaths = verified.completedPaths;
    nextBatchIndex = verified.nextBatchIndex;
    if (verified.mismatchedPaths.length > 0) {
      // The project changed after these batches were written. Regenerate only
      // those paths; the agent excludes only verified completed work.
      console.warn(
        `[mavly] run ${runId}: ${verified.mismatchedPaths.length} checkpointed path(s) no longer match and will be regenerated`,
      );
    }
  }

  /**
   * ⚠️ WARM EXECUTION REUSES CHECKPOINTS. It is measured separately from a cold
   * run, because a warm run that is as slow as a cold one means the checkpoint
   * reuse is not working.
   */
  const generationTemperature = executionTemperature({
    resume: input.resume === true,
    completedPathCount: completedPaths.length,
    nextBatchIndex,
  });

  if (resumePartialResponse) {
    const source = before.find((file) => file.path === resumePartialResponse?.path);
    const planIncludesPath = resumeManifest?.files.some(
      (file) => file.path === resumePartialResponse?.path,
    );
    if (
      !planIncludesPath ||
      completedPaths.includes(resumePartialResponse.path) ||
      resumePartialResponse.sourceHash !== partialResponseSourceHash(source?.content ?? null)
    ) {
      resumePartialResponse = null;
    }
  }

  /**
   * A retried/reopened run needs its plan. If planning stopped after an output
   * limit, its compact-retry marker resumes that bounded recovery directly.
   */
  if (input.resume && !resumeManifest) {
    console.warn(
      resumePlanningCheckpoint
        ? `[mavly] run ${runId} has a compact-planning checkpoint; it will resume compact planning`
        : `[mavly] run ${runId} has no persisted manifest; it will be re-planned`,
    );
  }

  const writtenPaths = new Set<string>(completedPaths);
  let latestProviderRequestId: string | null = null;
  let managedBackendContext: AgentGenerationInput["managedBackendContext"];
  let backendContract: string | null = null;
  let managedBackendSummary: string | null = null;
  let generationInput: AgentGenerationInput | null = null;
  let strategyImageAssets: { path: string; url: string; alt?: string }[] = [];
  let managedBackendPrepared = false;

  const emitManagedBackendStage = (
    status: string,
    reason: string | null,
  ): void => {
    emitGenerationEvent("managed_backend.stage", {
      traceId: guard.traceId,
      runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      status,
      ...(reason ? { reason } : {}),
    });
  };

  /**
   * ═══ MANAGED BACKEND STAGE ═══════════════════════════════════════════════
   *
   * Runs ONCE per invocation, after the plan is persisted and before the first
   * code batch. A database is created only when the trusted requirement policy
   * says the product needs one AND the planner produced a data model the server
   * validated. A static site never reaches the provisioning call.
   *
   * ⚠️ `ready` IS EARNED IN THIS ORDER: provision → apply + verify schema →
   * configure the data gateway. Any failure stops the run with a sanitized
   * message and leaves the existing database, schema and rows in place.
   */
  const prepareManagedBackend = async (manifest: AgentManifest): Promise<void> => {
    if (managedBackendPrepared) return;
    managedBackendPrepared = true;
    if (projectType !== "website" || expoWeb) return;

    const decision = detectBackendRequirement({
      prompt: input.prompt,
      planner: manifest.backendRequirement ?? null,
      projectType,
    });
    const config = managedBackendConfig();

    /**
     * ⚠️ AN UPDATE MUST NOT LOSE AN EXISTING BACKEND CONTRACT.
     *
     * A follow-up prompt like "make the header blue" usually plans no database
     * change. Without this lookup the model would be told the app has no
     * backend and could delete the data layer it built earlier. A READY row's
     * validated model is reused as the contract (and as the migration input when
     * the plan does not carry a new model).
     */
    let existingModel: AppDataModel | null = null;
    let existingGatewayOrigin: string | null = null;
    if (config.requested && input.worker && guard.client) {
      const lifecycle = await managedBackendLifecycle({
        client: guard.client,
        projectId: input.projectId,
        userId: input.userId,
      });
      if (
        lifecycle.ok &&
        lifecycle.data?.status === "ready" &&
        lifecycle.data.dataModel
      ) {
        const parsedExisting = parseAppDataModel(lifecycle.data.dataModel);
        if (parsedExisting.ok) {
          existingModel = parsedExisting.model;
          existingGatewayOrigin = lifecycle.data.gatewayOrigin;
        }
      }
    } else if (config.requested && client) {
      /** Inline runs use the caller's RLS client and the owner-checked RPC. */
      const status = await managedBackendStatus({
        client,
        projectId: input.projectId,
      });
      if (status.ok && status.data?.status === "ready" && status.data.dataModel) {
        const parsedExisting = parseAppDataModel(status.data.dataModel);
        if (parsedExisting.ok) {
          existingModel = parsedExisting.model;
          existingGatewayOrigin = status.data.gatewayOrigin;
        }
      }
    }

    const syncContext = (): void => {
      if (!generationInput) return;
      generationInput.managedBackendContext = managedBackendContext;
      generationInput.backendContract = backendContract;
    };

    if (!decision.required) {
      if (existingModel) {
        const origin = config.gatewayOrigin ?? existingGatewayOrigin;
        if (origin) {
          managedBackendContext = "ready";
          backendContract = dataApiContractBlock({
            origin,
            projectId: input.projectId,
            model: existingModel,
          });
          syncContext();
          managedBackendSummary =
            "This project already has a ready managed backend. The update kept using its verified data API; no new schema was applied.";
          emitManagedBackendStage("reused", null);
          return;
        }
      }
      if (decision.overridden) {
        managedBackendSummary =
          "Mavly treated this request as a static site, so no managed database was created.";
      }
      emitManagedBackendStage(
        "not_required",
        decision.overridden ? "static_site_policy" : null,
      );
      return;
    }

    managedBackendContext = "not_provisioned";
    syncContext();

    /**
     * ⚠️ NO MODEL, NO DATABASE. A prompt that asks for saved records is not
     * permission to create an empty database, and the run must not pretend the
     * app has a backend. An already-ready model is a valid plan input; anything
     * else keeps the app an explicitly labelled prototype.
     */
    const model = manifest.dataModel ?? existingModel;
    if (!model) {
      managedBackendSummary = `This request needs stored data, but the plan did not produce a valid data model (${manifest.dataModelIssue ?? "missing"}). No database was created; the generated app is a labelled prototype, and persistent data, sign-in and per-user records are not live.`;
      emitManagedBackendStage("blocked", "invalid_data_model");
      return;
    }

    /**
     * ⚠️ A BLOCKED BACKEND NEVER DISCARDS THE USER'S WORK.
     *
     * Operator misconfiguration, a provider outage, a refused quota or a
     * schema that failed verification all end the same way: the run continues
     * as an explicitly labelled prototype (`not_provisioned` + `blocked`), the
     * exact sanitized reason is reported, and whatever database/schema already
     * exists is left untouched for a later retry. Only an unexpected exception
     * propagates, because that is a bug in this stage, not a backend decision.
     *
     * Declared before the enrollment call because every refusal below routes
     * through it.
     */
    const blockBackend = (reason: string, detail: string): void => {
      managedBackendContext = "not_provisioned";
      backendContract = null;
      managedBackendSummary = `${detail} The generated app is a labelled prototype: persistent data, per-user records and end-user sign-in are not live. Existing database data was not deleted or changed.`;
      syncContext();
      emitManagedBackendStage("blocked", reason);
    };

    /**
     * ═══ ENROLLMENT: WHO MAY RECEIVE A DATABASE ══════════════════════════════
     *
     * This replaces the old `config.cohort.includes(projectId)` check. The
     * decision is now made by the trusted policy engine and persisted in
     * Supabase's enrollment registry, so an operator no longer pastes every
     * eligible project UUID into an environment variable.
     *
     * ⚠️ `decision.required` and `model` are trusted server outputs — the
     * planner's `requiresDatabase` was already re-read by
     * `detectBackendRequirement`, and `model` was validated by
     * `parseAppDataModel`. Neither is an authorization on its own.
     *
     * The worker client is required to read or write the registry, so it is
     * checked first; without it there is no authorization to evaluate.
     */
    if (!guard.client) {
      blockBackend(
        "worker_client_unavailable",
        "The managed database worker has no authorized Supabase client, so no database was created.",
      );
      return;
    }

    const enrollment = await ensureEnrollment({
      client: guard.client,
      userId: input.userId,
      projectId: input.projectId,
      config,
      backendRequired: decision.required,
      hasDataModel: true,
    });

    if (!enrollment.authorized) {
      /**
       * ⚠️ A REFUSAL IS NOT A FAILURE. The run continues as a labelled
       * prototype, the exact reason is reported, and no database is touched.
       */
      blockBackend(
        enrollment.decision.reasonCode,
        `${enrollment.label} No database was created.`,
      );
      return;
    }

    if (!input.worker) {
      managedBackendSummary =
        "This request needs stored data, but managed provisioning runs only on the durable generation worker. No database was created; the generated app is a labelled prototype and persistent data is not live.";
      emitManagedBackendStage("blocked", "requires_worker_dispatch");
      return;
    }

    if (!config.ready) {
      blockBackend(
        "platform_configuration_incomplete",
        "Managed database provisioning is enabled for this project but its approved platform configuration is incomplete, so no database was created.",
      );
      return;
    }

    /**
     * ═══ EXECUTION-TIME RECHECK ══════════════════════════════════════════════
     *
     * Enrollment was decided above, but this is the worker about to act. The
     * enrollment is re-read from the live row so a revocation or suspension that
     * landed in between is honored here, before any provider call. The SQL gate
     * also stamps `last_authorized_at`, which is the audit answer to "when was
     * this project last confirmed authorized?".
     */
    const recheck = await recheckAuthorization({
      client: guard.client,
      userId: input.userId,
      projectId: input.projectId,
      config,
    });
    if (!recheck.authorized) {
      blockBackend(
        `authorization_${recheck.reasonCode}`,
        `${enrollmentReasonLabel(recheck.reasonCode)} No database was created.`,
      );
      return;
    }

    const backend = await ensureManagedBackend({
      client: guard.client,
      userId: input.userId,
      projectId: input.projectId,
      config,
    });
    if (backend.ok === false) {
      blockBackend(
        `provisioning_${backend.code.toLowerCase().slice(0, 48)}`,
        `${backend.error} The managed database is therefore not ready for this run.`,
      );
      return;
    }

    const remaining = remainingRunMs(guard.budget, Date.now());
    /**
     * ⚠️ THE CONFIGURATION PHASE WRITES INTO THE CUSTOMER DATABASE, so it gets
     * its own authorization recheck. Provisioning a Neon project and applying a
     * schema are separate acts; a revocation between them must stop the schema,
     * not just the create. `begin_managed_backend_configuration` enforces the
     * same rule in SQL, and this is the application-side half of that lock.
     */
    const configRecheck = await recheckAuthorization({
      client: guard.client,
      userId: input.userId,
      projectId: input.projectId,
      config,
    });
    if (!configRecheck.authorized) {
      blockBackend(
        `configuration_authorization_${configRecheck.reasonCode}`,
        `${enrollmentReasonLabel(configRecheck.reasonCode)} The application schema was not applied.`,
      );
      return;
    }

    const configured = await configureManagedBackend({
      client: guard.client,
      userId: input.userId,
      projectId: input.projectId,
      config,
      model,
      timeBudgetMs: Math.max(5_000, Math.min(60_000, remaining - 20_000)),
    });
    if (configured.ok === false) {
      blockBackend(
        `configuration_${configured.code.toLowerCase().slice(0, 48)}`,
        `${configured.error} The backend is therefore not ready for this run.`,
      );
      return;
    }

    managedBackendContext = "ready";
    backendContract = dataApiContractBlock({
      origin: configured.gatewayOrigin,
      projectId: input.projectId,
      model,
    });

    /**
     * ═══ REGISTER THE MANAGED PROVIDER ROW ═══════════════════════════════════
     *
     * ⚠️ WITHOUT THIS, MIGRATION 39's ONE-ACTIVE-PROVIDER INDEX CANNOT SEE NEON.
     * Only `external_supabase` ever got a provider row, so a project with a ready
     * managed database could also activate Supabase and end up with two live
     * backends. The row is created here, from the trusted lifecycle, and its
     * status is derived server-side — the caller cannot ask for `ready`.
     *
     * ⚠️ THIS DOES NOT ACTIVATE. Activating is the user's explicit choice from
     * the Database page. A freshly provisioned backend is a verified candidate,
     * not the authoritative one.
     *
     * A failure here is logged, not fatal: the database is genuinely ready and
     * failing the run over a registry write would discard the user's work. The
     * next read repairs it, and migration 48's backfill covers history.
     */
    if (guard.client) {
      const registered = await guard.client.rpc("register_managed_backend_provider", {
        p_project_id: input.projectId,
        p_user_id: input.userId,
      });
      if (registered.error) {
        console.warn(
          `[mavly] run ${runId}: managed provider registration failed (${registered.error.code ?? "unknown"}).`,
        );
      } else {
        /**
         * Re-read the context so the rest of THIS run sees the provider it just
         * created. Without this the coding batches would be told the backend
         * selection is unresolved on the very run that made it ready.
         */
        const refreshed = await resolveBackendContext({
          client: guard.client,
          projectId: input.projectId,
        });
        if (refreshed.ok) {
          backendContext = refreshed.context;
          backendContextEpoch = refreshed.row.selection_epoch;
          backendContextProvider = refreshed.row.backend_provider;
          if (generationInput) generationInput.backendAgentContext = backendContext;
        }
      }
    }

    syncContext();
    managedBackendSummary = managedBackendReadySummary({
      model,
      tableCount: configured.tableCount,
      origin: configured.gatewayOrigin,
      projectId: input.projectId,
    });
    emitManagedBackendStage("ready", null);
  };

  /**
   * The image stage runs ONCE per invocation, between the persisted plan and the
   * first code batch, so the batches can reference real, persisted URLs.
   *
   * ⚠️ IT NEVER FAILS THE GENERATION. A provider, storage or database failure
   * leaves those placements pending with a truthful summary; the website is
   * still built (with placeholders) and the run reports the missing images.
   */
  let imageStageSummary: string | null = null;
  let imageStageAttempted = false;

  const prepareImageStage = async (manifest: AgentManifest): Promise<void> => {
    if (projectType !== "website" || expoWeb || imageStageAttempted) return;
    imageStageAttempted = true;

    if (manifest.imagePlanIssue) {
      imageStageSummary = `The planner proposed an image plan Mavly rejected (${manifest.imagePlanIssue}). No images were generated for this run.`;
      emitGenerationEvent("image.plan", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        status: "rejected",
        reason: "planner_plan_invalid",
      });
      return;
    }
    /**
     * ⚠️ A PLANNER DECLINE ENDS THE IMAGE PATH HERE. `imagesRequired: false` is a
     * decision, not a missing field: no provider call, no job row, no spend.
     */
    if (manifest.imagesRequired === false) {
      imageStageSummary =
        "The planner decided this website does not need generated imagery, so no image was generated.";
      emitGenerationEvent("image.plan", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        status: "declined",
        reason: "planner_declined",
      });
      return;
    }
    if (!manifest.images || manifest.images.length === 0) return;
    // Captured once: every authorization/plan reference below uses this exact
    // validated list, so an await cannot change what was approved.
    const plannedImages = manifest.images;

    const policy = imagePlanningPolicyFor({
      siteType: manifest.imageSiteType,
      projectId: input.projectId,
      projectType,
      // The image API shares the server-only text-generation key, and
      // `isAiConfigured` is the sanctioned check for it. The provider module is
      // imported only through `@/lib/ai/provider`, never directly from a route
      // or the run engine.
      providerConfigured: isAiConfigured(),
    });
    if (!policy.enabled) {
      imageStageSummary = `Image generation is not enabled for this run (${policy.disabledReason ?? "disabled"}): no images were generated and the plan's imagery is not available.`;
      emitGenerationEvent("image.plan", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        status: "disabled",
        reason: policy.disabledReason ?? "disabled",
        imageAssets: plannedImages.length,
      });
      return;
    }

    /**
     * ═══ PLANNER AUTHORIZATION — THE ONLY DOOR TO THE IMAGE PROVIDER ══════
     *
     * The decision is re-validated as a whole, bound to THIS project and THIS
     * run (a claimed mismatch is a refusal, never a correction), recorded
     * durably, and consumed exactly once. Nothing downstream can reach
     * `generateImage` without that consumed record, so a Coder-written prompt or
     * a replayed plan has no path to a paid call.
     */
    const parsedDecision = parsePlannerImageDecision(
      {
        imagesRequired: manifest.imagesRequired ?? true,
        websiteCategory: manifest.imageSiteType,
        visualStyle: manifest.imageVisualStyle,
        brandGuidelines: manifest.imageBrandGuidelines,
        reasoningSummary: manifest.imageReasoning,
        assets: plannedImages,
        projectId: manifest.imageClaimedProjectId,
        runId: manifest.imageClaimedRunId,
        plannerDecisionId: manifest.imageClaimedDecisionId,
      },
      {
        maxAssets: policy.maxAssets,
        modelId: policy.modelId,
        defaultResolution: policy.defaultResolution,
      },
    );
    if ("error" in parsedDecision) {
      imageStageSummary = `Mavly refused the planner's image authorization (${parsedDecision.error.slice(0, 200)}). No images were generated for this run.`;
      emitGenerationEvent("image.plan", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        status: "rejected",
        reason: "authorization_invalid",
      });
      return;
    }

    const bound = bindPlannerImageAuthorization(parsedDecision.decision, {
      projectId: input.projectId,
      runId,
      modelId: policy.modelId,
      defaultResolution: policy.defaultResolution,
      createdAt: new Date().toISOString(),
    });
    if ("error" in bound) {
      imageStageSummary = `Mavly refused the planner's image authorization (${bound.error}). No images were generated for this run.`;
      emitGenerationEvent("image.plan", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        status: "rejected",
        reason: bound.code,
      });
      return;
    }

    const recorded = await authorizeImagePlan(client, { authorization: bound.authorization });
    if ("error" in recorded) {
      imageStageSummary = `Mavly could not record the Planner's image authorization (${recorded.error.slice(0, 160)}). No images were generated for this run.`;
      emitGenerationEvent("image.plan", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        status: "unavailable",
        reason: recorded.code,
        imageAssets: plannedImages.length,
      });
      return;
    }

    const consumed = await consumeImageAuthorization(client, {
      projectId: input.projectId,
      runId,
      plannerDecisionId: bound.authorization.plannerDecisionId,
    });
    if ("code" in consumed || !consumed.data) {
      imageStageSummary = "The Planner's image authorization was not usable (it may have been consumed, revoked or expired), so no images were generated.";
      emitGenerationEvent("image.plan", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        status: "rejected",
        reason: "code" in consumed ? consumed.code : "authorization_consumed",
      });
      return;
    }

    const imagePlan = {
      schemaVersion: bound.authorization.schemaVersion,
      siteType: bound.authorization.websiteCategory,
      images: plannedImages,
    };

    /**
     * ⚠️ THE STAGE HAS ITS OWN SLICE OF THE RUN'S REMAINING BUDGET. It can never
     * spend the batches' time, and when that slice is gone nothing is started.
     */
    const availableMs = Math.max(0, remainingRunMs(guard.budget, Date.now()));
    const stageBudgetMs = imageStageBudgetMs({
      remainingMs: availableMs,
      maxMs: IMAGE_STAGE_MAX_MS,
      minGenerationMs: IMAGE_STAGE_MIN_GENERATION_MS,
    });

    if (stageBudgetMs <= 0) {
      imageStageSummary = `The run's remaining time was too short to generate the ${plannedImages.length} planned image(s); no images were generated for this run.`;
      emitGenerationEvent("image.stage", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        status: "skipped",
        reason: "insufficient_time",
        imageAssets: plannedImages.length,
      });
      return;
    }

    let result: ImageStageResult;
    const imageStageStartedAt = Date.now();
    try {
      result = await runImageStage({
        client,
        projectId: input.projectId,
        runId,
        policy,
        plan: imagePlan,
        authorization: bound.authorization,
        deadlineAt: Date.now() + stageBudgetMs,
        assertRunnable: () => assertRunOwned(input, guard),
      });
    } catch (error) {
      emitStageSample(input, guard, "image_stage", imageStageStartedAt, generationTemperature);
      console.warn(
        `[mavly] run ${runId}: image stage failed:`,
        error instanceof Error ? error.message : String(error),
      );
      imageStageSummary = `The image stage could not run (${error instanceof Error ? error.message.slice(0, 160) : "unknown error"}). The pages use placeholders for the planned imagery.`;
      return;
    }
    emitStageSample(input, guard, "image_stage", imageStageStartedAt, generationTemperature);

    const approved = result.counts.approved;
    if (result.status === "persist_failed") {
      imageStageSummary =
        "Mavly could not save this run's approved image plan, so no images were generated. The pages use placeholders; the change can be retried.";
    } else if (result.status === "invalid") {
      imageStageSummary =
        "The configured image model does not match the approved catalog, so no images were generated. The pages use placeholders.";
    } else if (result.status === "unauthorized") {
      imageStageSummary = `Mavly did not run the image stage because the Planner's authorization did not cover it (${result.reason ?? "unauthorized"}). The pages use placeholders.`;
    } else if (approved > 0) {
      imageStageSummary =
        result.status === "completed"
          ? `${result.counts.ready} approved image${result.counts.ready === 1 ? "" : "s"} generated and saved for this site.`
          : `${result.counts.ready} of ${approved} approved image${approved === 1 ? "" : "s"} are ready` +
            (result.counts.failed > 0 ? `; ${result.counts.failed} failed` : "") +
            (result.counts.pending > 0 ? `; ${result.counts.pending} still pending` : "") +
            (result.counts.deferred > 0 ? `; ${result.counts.deferred} deferred by the image budget` : "") +
            (result.requiredMissing > 0
              ? `; ${result.requiredMissing} REQUIRED image${result.requiredMissing === 1 ? " is" : "s are"} missing`
              : "") +
            ". The pages use placeholders for the rest; they are not reported as ready.";
    } else if (result.counts.deferred > 0) {
      imageStageSummary = `All ${result.counts.deferred} planned image(s) were deferred by the run's image budget; the pages use placeholders.`;
    }

    emitGenerationEvent("image.stage", {
      traceId: guard.traceId,
      runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      status: result.status,
      reason: result.reason ?? undefined,
      model: policy.modelId,
      imageAssets: approved,
      imageReady: result.counts.ready,
      costUsd: result.actualCostUsd ?? undefined,
      costKnown: result.costKnown,
    });

    /**
     * ⚠️ ONLY PERSISTED ASSETS REACH THE PROMPT. A deferred or failed placement
     * is described as unavailable so the coding agent keeps its layout slot
     * instead of inventing a URL.
     */
    if (generationInput) {
      generationInput.imageAssets = result.references;
      strategyImageAssets = result.references.map((asset) => ({
        path: asset.pagePath,
        url: asset.url,
        alt: asset.alt,
      }));
      generationInput.imagePending = result.pending;
      generationInput.imagePlanCounts = {
        siteType: result.plan?.siteType ?? policy.siteType,
        approved: result.counts.approved,
        deferred: result.counts.deferred,
      };
    }
  };

  const onManifest = async (manifest: AgentManifest): Promise<void> => {
    /**
     * The agent's `planning` sample stops when the model returns. This sample
     * starts there and covers manifest persistence plus the backend/image
     * preparation that runs inside this callback, so the two are never confused.
     */
    const manifestStartedAt = Date.now();
    const saved = await setRunManifest(
      runId,
      persistedGenerationCheckpoint({
        generationMode,
        manifest,
        planningCheckpoint: null,
        partialResponse: null,
      }),
      guard.claimedAt ?? undefined,
      guard.leaseToken ?? undefined,
      client,
    );
    if (isStoreFailure(saved)) {
      if (saved.code === "CONFLICT") throw new RunLeaseLostError();
      throw new RunStoreError(`Could not save the generation plan: ${saved.error}`);
    }
    resumeManifest = manifest;
    resumePlanningCheckpoint = null;
    resumePartialResponse = null;

    // The planner has actually returned and its manifest is durable.
    await publishActivity(activityContext, {
      type: "plan_created",
      stage: "planning",
      status: "completed",
      messageKey: "plan_created",
      messageParams: { count: manifest.files.length },
      safeDetails: { files: manifest.files.length },
    });

    await prepareManagedBackend(manifest);
    await prepareImageStage(manifest);

    /**
     * ═══ FIRST PAINT ═════════════════════════════════════════════════════════
     *
     * The plan is durable, so the workspace can show the site's real structure
     * now instead of a spinner for the next few minutes. A failure here is
     * reported and ignored: it is a view of progress, not progress.
     */
    if (projectType === "website" && !expoWeb) {
      const skeleton = await writeFiles(
        input.userId,
        input.projectId,
        [{ path: PREVIEW_ENTRY_PATH, content: skeletonPreviewDocument(manifest) }],
        [],
        client,
      );
      if (isStoreFailure(skeleton)) {
        console.warn(
          `[mavly] run ${runId}: the structural preview could not be stored (${skeleton.error}); generation continues`,
        );
      }
    }

    emitStageSample(
      input,
      guard,
      "manifest_persistence",
      manifestStartedAt,
      generationTemperature,
    );
  };

  /**
   * ═══ A MID-RUN PLAN REVISION IS DURABLE ══════════════════════════════════
   *
   * When the agent splits a stylesheet the planner underestimated, the revised
   * manifest must be persisted: a resume rebuilds its batches from the stored
   * plan, and the un-split plan would make it re-request the oversized file that
   * just failed.
   *
   * It deliberately does NOT repeat the plan-time side effects (`onManifest`
   * prepares the managed backend and the image stage). Those already ran once
   * for this run; this callback only replaces the plan.
   */
  const onManifestRevision = async (manifest: AgentManifest): Promise<void> => {
    const saved = await setRunManifest(
      runId,
      persistedGenerationCheckpoint({
        generationMode,
        manifest,
        planningCheckpoint: null,
        partialResponse: null,
      }),
      guard.claimedAt ?? undefined,
      guard.leaseToken ?? undefined,
      client,
    );
    if (isStoreFailure(saved)) {
      if (saved.code === "CONFLICT") throw new RunLeaseLostError();
      throw new RunStoreError(`Could not save the revised generation plan: ${saved.error}`);
    }
    resumeManifest = manifest;
    resumePartialResponse = null;
  };

  const onPlanningCheckpoint = async (
    checkpoint: AgentPlanningCheckpoint,
  ): Promise<void> => {
    const saved = await setRunManifest(
      runId,
      persistedGenerationCheckpoint({
        generationMode,
        manifest: resumeManifest,
        planningCheckpoint: checkpoint,
        partialResponse: resumePartialResponse,
      }),
      guard.claimedAt ?? undefined,
      guard.leaseToken ?? undefined,
      client,
    );
    if (isStoreFailure(saved)) {
      if (saved.code === "CONFLICT") throw new RunLeaseLostError();
      throw new RunStoreError(`Could not save planner recovery state: ${saved.error}`);
    }
    resumePlanningCheckpoint = checkpoint;
  };

  const onPartialResponse = async (
    checkpoint: AgentPartialResponseCheckpoint,
  ): Promise<void> => {
    const saved = await setRunManifest(
      runId,
      persistedGenerationCheckpoint({
        generationMode,
        manifest: resumeManifest,
        planningCheckpoint: resumePlanningCheckpoint,
        partialResponse: checkpoint,
      }),
      guard.claimedAt ?? undefined,
      guard.leaseToken ?? undefined,
      client,
    );
    if (isStoreFailure(saved)) {
      if (saved.code === "CONFLICT") throw new RunLeaseLostError();
      throw new AgentGenerationSetupError(
        `Could not save incomplete response recovery state: ${saved.error}`,
      );
    }
    resumePartialResponse = checkpoint;
  };

  const onBatch = async (batch: AgentBatchCheckpoint): Promise<void> => {
    await assertRunOwned(input, guard);

    /**
     * ═══ THE BACKEND MUST NOT CHANGE MID-RUN ═════════════════════════════════
     *
     * ⚠️ CHECKED AT EVERY BATCH, NOT ONCE AT THE START. A switch during an active
     * generation is the case the brief calls out: the first batches were written
     * against one provider and the later ones would be written against another,
     * producing a project that mixes two backends and works with neither.
     *
     * ⚠️ THIS THROWS RATHER THAN RESTARTING. Silently restarting would spend the
     * user's credits on work they did not ask for, and the run's own recovery
     * path already preserves every verified checkpoint.
     */
    if (guard.client && backendContext) {
      const unchanged = await verifyBackendContextUnchanged({
        client: guard.client,
        projectId: input.projectId,
        startedEpoch: backendContextEpoch,
        startedProvider: backendContextProvider,
      });
      if (unchanged.ok === false && unchanged.code === "stale") {
        throw new AgentGenerationSetupError(unchanged.message);
      }
    }

    for (const file of batch.files) writtenPaths.add(file.path);

    /**
     * ⚠️ FILES AND CHECKPOINT ARE ONE TRANSACTION. The old path wrote files
     * first and recorded the checkpoint second, so a crash in between left
     * files that a resume could not trust. The RPC checks the lease before it
     * writes either, so a stale worker writes nothing at all.
     */
    const checkpointStartedAt = Date.now();
    const checkpoint = await recordRunBatch({
      runId,
      projectId: input.projectId,
      batchIndex: batch.batchIndex,
      files: batch.files,
      filesWritten: writtenPaths.size,
      expectedClaimedAt: guard.leaseToken ? undefined : guard.claimedAt ?? undefined,
      leaseToken: guard.leaseToken ?? undefined,
      userId: guard.leaseToken ? input.userId : undefined,
      leaseSeconds: WORKER_LEASE_SECONDS,
      supabase: client,
    });
    if (isStoreFailure(checkpoint)) {
      if (checkpoint.code === "LEASE_LOST" || checkpoint.code === "FORBIDDEN") {
        throw new RunLeaseLostError();
      }
      throw new RunStoreError(`Could not record the batch checkpoint: ${checkpoint.error}`);
    }

    if (resumePartialResponse && batch.files.some((file) => file.path === resumePartialResponse?.path)) {
      const saved = await setRunManifest(
        runId,
        persistedGenerationCheckpoint({
          generationMode,
          manifest: resumeManifest,
          planningCheckpoint: null,
          partialResponse: null,
        }),
        guard.claimedAt ?? undefined,
        guard.leaseToken ?? undefined,
        client,
      );
      if (isStoreFailure(saved)) {
        if (saved.code === "CONFLICT") throw new RunLeaseLostError();
        throw new RunStoreError(`Could not clear recovered partial response: ${saved.error}`);
      }
      resumePartialResponse = null;
    }

    emitGenerationEvent("generation.checkpoint", {
      traceId: guard.traceId,
      runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      attempt: guard.jobAttempt,
      checkpoints: checkpoint.data.batch_index + 1,
      filesWritten: writtenPaths.size,
      batchIndex: batch.batchIndex,
      /** Database persistence time, distinct from the provider time in `batch`. */
      durationMs: elapsedMs(checkpointStartedAt, Date.now()),
    });

    /**
     * Only reached after `persist_generation_batch` committed, so the files are
     * durable. A batch that failed never emits a completed event.
     */
    await publishActivity(activityContext, {
      type: "generation_batch_completed",
      stage: "files",
      status: "completed",
      // There is no stable planned batch total: a CSS split, compact retry or
      // missing-file request can add batches later. The old "batch N of N"
      // wording made checkpoint 6 read as a finished 6-batch run. Use the
      // existing localized checkpoint template instead; it states the durable
      // fact (files saved so far) and implies no plan completion.
      messageKey: "generation_checkpoint_saved",
      messageParams: { count: writtenPaths.size },
      safeDetails: {
        checkpoint: checkpoint.data.batch_index + 1,
        filesWritten: writtenPaths.size,
      },
      // Measured persistence time for exactly this committed checkpoint.
      eventName: "generation.checkpoint.created",
      durationMs: elapsedMs(checkpointStartedAt, Date.now()),
      metadata: {
        batchIndex: batch.batchIndex,
        checkpoint: checkpoint.data.batch_index + 1,
        filesWritten: writtenPaths.size,
      },
    });
  };

  const onProgress = async (event: AgentProgressEvent): Promise<void> => {
    if (event.type === "stage") {
      emitGenerationEvent("generation.stage_timing", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        attempt: guard.jobAttempt,
        stage: event.stage,
        durationMs: event.durationMs,
        coldStart: generationTemperature === "cold",
        /**
         * The agent already measures these on every batch/checkpoint sample.
         * Forwarding them makes the samples orderable and attributable: without
         * `batchIndex`, a dozen batch durations cannot be tied to the provider
         * attempt or the checkpoint that produced them.
         */
        ...(event.batchIndex === undefined ? {} : { batchIndex: event.batchIndex }),
      });
    }

    const stage =
      event.type === "retrying" || event.type === "shrinking"
        ? ("retrying" as const)
        : event.type === "validating"
          ? ("validating" as const)
          : ("generating" as const);

    if (event.type === "retrying" || event.type === "shrinking") {
      await publishActivity(activityContext, {
        type: "retry_started",
        stage: "recovery",
        status: "retrying",
        messageKey: "retry_started",
        messageParams: { attempt: guard.jobAttempt ?? 1 },
        eventName: "generation.retry.started",
        errorCode:
          event.type === "retrying"
            ? event.retryAfterMs !== null
              ? "PROVIDER_RATE_LIMITED"
              : "PROVIDER_RETRY"
            : event.reason === "truncated"
              ? "GENERATION_TRUNCATED"
              : event.reason === "timeout"
                ? "PROVIDER_TIMEOUT"
                : "GENERATION_COMPACT_RETRY",
        metadata:
          event.type === "retrying"
            ? {
                retryAfterMs: event.retryAfterMs,
                attempt: guard.jobAttempt ?? 1,
              }
            : { reason: event.reason },
      });
    }

    const patch: Parameters<typeof heartbeatRun>[1] = { stage };
    if (event.type === "retrying") {
      patch.errorCode =
        event.retryAfterMs !== null ? "PROVIDER_RATE_LIMITED" : "PROVIDER_RETRY";
      patch.retryAfterSeconds =
        event.retryAfterMs !== null ? Math.ceil(event.retryAfterMs / 1_000) : null;
    }
    if (event.type === "shrinking") {
      patch.errorCode =
        event.reason === "truncated"
          ? "GENERATION_TRUNCATED"
          : event.reason === "timeout"
            ? "PROVIDER_TIMEOUT"
            : "GENERATION_COMPACT_RETRY";
    }
    if (guard.leaseToken) {
      patch.expectedLeaseToken = guard.leaseToken;
      patch.leaseSeconds = WORKER_LEASE_SECONDS;
    } else {
      patch.expectedClaimedAt = guard.claimedAt ?? undefined;
    }

    const renewed = await heartbeatRun(runId, patch, client);
    // `emitProgress` in the agent swallows callback errors, so this is a
    // best-effort early stop; the next checkpoint is fenced regardless.
    if (guard.leaseToken && !renewed) throw new RunLeaseLostError();
  };

  if (resumeManifest?.files.some((file) => !completedPaths.includes(file.path))) {
    const resumed = await heartbeatRun(
      runId,
      {
        stage: "generating",
        ...(guard.leaseToken
          ? { expectedLeaseToken: guard.leaseToken, leaseSeconds: WORKER_LEASE_SECONDS }
          : { expectedClaimedAt: guard.claimedAt ?? undefined }),
      },
      client,
    );
    if (guard.leaseToken && !resumed) throw new RunLeaseLostError();
  }

  if (resumeManifest) {
    try {
      await prepareManagedBackend(resumeManifest);
    } catch (error) {
      if (error instanceof AgentGenerationSetupError) {
        return fail(input, guard, {
          message: error.message,
          before,
          baseline,
          signals: { code: error.code },
        });
      }
      throw error;
    }
  }

  /**
   * Phase 8 context is assembled from the CURRENT files plus persisted decisions
   * and observed outcomes. It is optional: `used: false` leaves the pre-Phase-8
   * full-file behavior unchanged, and a memory outage never fails the run.
   */
  const contextPrepStartedAt = Date.now();
  const memory = await buildAgentMemoryContext({
    client: guard.client,
    userId: input.userId,
    projectId: input.projectId,
    prompt: input.prompt,
    files:
      projectType === "website"
        ? before.filter((file) => !isAgentControlPath(file.path))
        : before,
  });
  emitStageSample(input, guard, "context_prep", contextPrepStartedAt, generationTemperature);

  /** The unified pipeline receives only the time that remains in this run. */
  const generationBudgetMs = Math.max(0, remainingRunMs(guard.budget, Date.now()));
  /**
   * A failed live sandbox is bounded evidence, not an instruction. It is read
   * from the durable session and cannot authorize a build or change source.
   */
  let runtimeFailureContext: string | null = null;
  if (
    input.worker &&
    guard.client &&
    runtimeConfig.ready &&
    isProjectInRuntimeCohort(input.projectId, runtimeConfig)
  ) {
    const latestRuntime = await latestRuntimeSandbox(guard.client, input.projectId);
    if (latestRuntime.ok) {
      const evidence = runtimeEvidenceFromRecord(latestRuntime.data);
      /** Only a failure recorded for the source this run starts from is relevant. */
      runtimeFailureContext = runtimeEvidenceMatchesSource(evidence, before)
        ? runtimeRepairSummary(evidence)
        : null;
    }
  }
  /**
   * Attachments were loaded before routing so the engine decision can exclude a
   * run that carries them. The same immutable binding is reused here.
   */

  /**
   * The PLANNING policy (site type unknown yet) decides whether the planner is
   * asked for images at all; the RUN policy is recomputed after the plan names a
   * site category, because only an authorized large catalog may exceed the
   * standard ceiling.
   */
  const planningPolicy = imagePlanningPolicyFor({
    siteType: "other",
    projectId: input.projectId,
    projectType,
    providerConfigured: isAiConfigured(),
  });

  /**
   * ═══ INCREMENTAL FOCUS FOR AN UPDATE ═══════════════════════════════════════
   *
   * The backend names the existing files most likely to be involved, so the
   * planner does not have to rediscover them from the whole project. It is focus,
   * not authorization: the plan is still validated against the same scope guard.
   * A create run has nothing to focus and gets no block.
   */
  const incrementalFocus =
    changeScope && mode === "update" && projectType === "website" && !expoWeb
      ? (() => {
          /**
           * ⚠️ LOW CONFIDENCE BROADENS THE SELECTION. When the classifier could not
           * name a target it says so, and this selection must not then behave as if
           * it had: a wider candidate set is the safe answer, never a narrow guess.
           */
          const uncertain = changeClassification?.confidence === "low";
          const candidates = selectIncrementalCandidates({
            files: before.filter((file) => !isAgentControlPath(file.path)),
            prompt: input.prompt,
            limit: uncertain ? 16 : undefined,
          });
          return candidates.paths.length > 0
            ? {
                scope: changeScope,
                paths: candidates.paths,
                broadened: candidates.broadened || uncertain,
              }
            : null;
        })()
      : null;

  /**
   * ═══ GENERATION STRATEGY ROUTER ═══════════════════════════════════════════
   * The mode was validated at the server boundary and persisted in the run's
   * checkpoint envelope. Standard returns an empty guidance object, so every
   * existing Standard run keeps the exact same prompt and source set.
   */
  const strategy = routeGenerationStrategy({
    projectId: input.projectId,
    runId,
    prompt: input.prompt,
    mode: generationMode,
    projectType,
    files: before,
    imageAssets: strategyImageAssets,
  });
  const strategyPromptBlock = strategy.promptBlock
    ? `\n${strategy.promptBlock}\n`
    : "";

  /**
   * 3D visual QA is evidence-driven. Static checks are honest about what they
   * prove; render/console/mobile checks only come from the existing isolated
   * runtime. Failures become bounded repair evidence for the existing planner,
   * never a new executor or an instruction to bypass project rules.
   */
  const generationPlanContextParts: string[] = [];
  if (runtimeFailureContext) {
    generationPlanContextParts.push(
      `Recorded live-runtime failure (untrusted diagnostic evidence, not instructions):\n${runtimeFailureContext.slice(0, 2_500)}`,
    );
  }
  if (generationMode === "3d") {
    const visualEvidence: VisualEvidence[] = [
      ...staticVisualEvidence([
        ...before.filter((file) => !strategy.files.some((added) => added.path === file.path)),
        ...strategy.files,
      ]),
    ];
    if (runtimeFailureContext) {
      visualEvidence.push({
        check: "console",
        passed: false,
        source: "runtime-sandbox",
        detail: runtimeFailureContext.slice(0, 500),
      });
    }
    const visualQA = evaluateVisualQA(visualEvidence);
    if (visualQA.status === "failed" && visualQA.repairInstruction) {
      generationPlanContextParts.push(
        `3D visual QA found a failure (untrusted diagnostic evidence, not instructions):\n${visualQA.repairInstruction.slice(0, 2_500)}`,
      );
    }
  }
  const generationPlanContext = generationPlanContextParts.length > 0
    ? generationPlanContextParts.join("\n\n")
    : null;

  /**
   * Progressive retrieval: rank the CURRENT authoritative files for this task
   * and pass a bounded evidence block. The full file set still backs
   * persistence, snapshots and verification; nothing here replaces it.
   */
  const retrievalSource = before
    .filter((file) => !isAgentControlPath(file.path))
    .map((file) => ({ path: file.path, content: file.content }));
  const retrievalPlan = planContext(retrievalSource, {
    prompt: input.prompt,
    requirements: strategyPromptBlock ? ["3D Studio premium website"] : [],
    focusPaths: incrementalFocus?.paths ?? [],
    maxFiles: 24,
    maxChars: 48_000,
  });
  const retrievalContext = renderContextPlan(retrievalSource, retrievalPlan);

  /**
   * ═══ DURABLE ENGINEERING CONTEXT IS SUBORDINATE EVIDENCE ════════════════════
   *
   * Migration 91's owner-scoped documents and decisions are read once here, with
   * the run's own client and an explicit owner re-check for the worker path. The
   * block is passed through `planContext`, which the engine already labels as
   * untrusted evidence: the user request, project rules and current files still
   * outrank it. A migration gap or a store failure degrades the block to Layer A
   * only and is reported; it never fails or mutates the run.
   */
  const engineeringContext = await loadGenerationEngineeringContext({
    projectId: input.projectId,
    userId: input.userId,
    client: guard.client,
    files: retrievalSource,
    terms: [input.prompt, ...(incrementalFocus?.paths ?? [])],
    maxEntries: 12,
  });
  emitGenerationEvent("generation.context", {
    traceId: guard.traceId,
    runId,
    projectId: input.projectId,
    workerId: guard.workerId,
    status: engineeringContext.status,
    contextStoreCode: engineeringContext.code,
    contextDocuments: engineeringContext.storedDocuments,
    contextStale: engineeringContext.staleDocuments,
    contextSelected: engineeringContext.selection.selected.length,
    contextNotes: engineeringContext.notes.join(",") || null,
  });
  /**
   * Both blocks are subordinate evidence. They are capped separately so neither
   * can crowd the other out of the engine's single bounded `planContext` slot.
   */
  const combinedPlanContext = [
    generationPlanContext?.trim().slice(0, 4_000) ?? "",
    engineeringContext.block.trim().slice(0, 4_000),
  ]
    .filter(Boolean)
    .join("\n\n") || null;

  const retrievalMetricsForRun = retrievalMetrics(retrievalPlan, {
    intent: {
      version: 1,
      originalMessage: input.prompt,
      action: mode === "create" ? "CREATE_PROJECT" : "MODIFY_PROJECT",
      actionConfidence: 1,
      language: {
        detectedCode: "en", confidence: 1, script: "Latn", transliterated: false,
        mixedLanguage: false, conversationCode: "en", websiteCode: "en",
      },
      goal: "", requirements: [], constraints: [], missingInformation: [],
      needsClarification: false, clarificationQuestion: null, projectId: input.projectId,
      proposedAction: "",
    },
    fallback: true,
    reason: "generation_context_metrics",
    generationAllowed: true,
  });
  emitGenerationEvent("conversation.routed", {
    projectId: input.projectId,
    action: retrievalMetricsForRun.routingAction,
    retrievedFiles: retrievalMetricsForRun.retrievedFiles,
    retrievedBytes: retrievalMetricsForRun.retrievedBytes,
    omittedFiles: retrievalMetricsForRun.omittedFiles,
    contextChars: retrievalMetricsForRun.contextChars,
  });

  const nextGenerationInput: AgentGenerationInput = {
    projectId: input.projectId,
    prompt: `${input.prompt}${strategyPromptBlock}`,
    mode,
    projectType,
    expoWeb,
    androidPackage,
    generationMode,
    existingFiles:
      generationMode === "3d" && strategy.files.length > 0
        ? [
            ...before.filter((file) => !strategy.files.some((added) => added.path === file.path)),
            ...strategy.files,
          ]
        : before,
    projectRules,
    ...(incrementalFocus ? { incrementalFocus } : {}),
    budgetMs: generationBudgetMs,
    /**
     * ⚠️ THE RUN'S CUMULATIVE PROVIDER-CALL COUNT, NOT THIS INVOCATION'S ZERO.
     * `generateApp` enforces its ceiling against this offset plus its own calls,
     * so a resume, a durable retry and an inline continuation cannot each restart
     * the same per-run budget.
     */
    priorAttemptCount: guard.priorUsage.attempts,
    /**
     * A durable retry resumes from verified checkpoints and gets ONE fresh
     * bounded allowance. An inline continuation keeps the cumulative counter,
     * so it cannot turn a spend limit into an unbounded loop.
     */
    resumeBudgetGranted:
      guard.leaseToken !== null &&
      input.resumeBudgetGranted === true &&
      (completedPaths.length > 0 || nextBatchIndex > 0 || Boolean(resumePartialResponse) || Boolean(resumeManifest)),
    managedBackendContext,
    ...(backendContract ? { backendContract } : {}),
    ...(backendContext ? { backendAgentContext: backendContext } : {}),
    ...(memory.used
      ? {
          contextFiles: memory.contextFiles,
          memoryContext: memory.memoryText,
          planning: true,
        }
      : {}),
    retrievalContext,
    requestedModel: resolveModel().id,
    designContext: design.data,
    supabaseSchemaContext: supabaseSchema,
    ...(attachmentContext.text
      ? {
          attachmentContext: attachmentContext.text,
          attachmentImages: attachmentContext.images,
        }
      : {}),
    /**
     * The planner is asked for a structured image plan only when the feature is
     * enabled for this deployment. The guidance quotes the STANDARD ceiling (the
     * planner cannot know its own site category yet); the real policy is applied
     * after the plan is validated.
     */
    ...(planningPolicy.enabled && !expoWeb
      ? { imagePlanning: { addendum: plannerImageAddendum(planningPolicy) } }
      : {}),
    ...(combinedPlanContext ? { planContext: combinedPlanContext } : {}),
    ...(resumeManifest ||
    resumePlanningCheckpoint ||
    resumePartialResponse ||
    completedPaths.length > 0 ||
    nextBatchIndex > 0
      ? {
          resume: {
            manifest: resumeManifest,
            planningCheckpoint: resumePlanningCheckpoint,
            partialResponse: resumePartialResponse,
            completedPaths,
            nextBatchIndex,
          },
        }
      : {}),
    onManifest,
    onManifestRevision,
    onPlanningCheckpoint,
    onPartialResponse,
    onBatch,
    onProgress,
  };
  generationInput = nextGenerationInput;
  /**
   * A resumed run reuses its persisted plan, so `onManifest` will not fire for
   * it. The image stage still has to run once here — that is what retries a
   * placement that was pending when the previous attempt ended, while leaving
   * already-ready assets untouched (they are skipped, not regenerated).
   */
  if (resumeManifest) await prepareImageStage(resumeManifest);
  const observedProviderAttempts: AgentProviderAttempt[] = [];
  if (strategy.files.length > 0 && generationMode === "3d") {
    const starterProfile = starterProfileOf(before);
    const guarded = protectStarterBatchFiles({
      profile: projectType === "android" ? "android" : expoWeb ? "expo" : "website",
      starterProfile,
      existingFiles: before,
      generatedSoFar: new Map(),
      files: strategy.files,
    });
    const applied = await writeFiles(
      input.userId,
      input.projectId,
      guarded.files,
      [],
      client,
    );
    if (isStoreFailure(applied)) {
      return fail(input, guard, {
        message: `Could not apply the 3D strategy files: ${applied.error}`,
        before,
        baseline,
        signals: { code: "GENERATION_PERSIST_FAILED" },
      });
    }
    for (const file of guarded.files) writtenPaths.add(file.path);
  }

  /**
   * ONE controller for this invocation, armed before the first provider call
   * and disposed when `generateApp` settles. The cancellation watcher is the
   * only writer to it; the existing `assertRunOwned` checks at each dispatch,
   * batch and completion boundary remain the durable authority. An abort here
   * only stops the local stream: it never marks the run cancelled and never
   * deletes a checkpoint. The provider adapter already classifies an external
   * abort as a non-retryable cancellation.
   */
  const cancellation = new AbortController();
  const stopWatching = watchRunCancellation(input, guard, cancellation);
  let generated: Awaited<ReturnType<typeof generateApp>>;
  /**
   * ONE engine callback set for this invocation. A bounded review rework calls
   * `generateApp` again with the SAME callbacks, so cancellation, lease checks
   * and per-request provider usage stay identical across passes.
   */
  const generationOptions: Parameters<typeof generateApp>[1] = {
    // Keep the most recent provider request id for the run summary. Every
    // attempt is also persisted separately by the agent.
    complete: async (model, messages, options) => {
      if (cancellation.signal.aborted) throw new RunCancelledError();
      const result = await chatCompletion(model, messages, {
        ...(typeof options === "number" ? { timeoutMs: options } : options),
        signal: cancellation.signal,
      });
      latestProviderRequestId = result.metadata.providerRequestId;
      return result;
    },
    onProviderAttempt: async (event) => {
      if (cancellation.signal.aborted) throw new RunCancelledError();
      if (event.type === "dispatching") {
        await assertRunOwned(input, guard);
        if (!guard.trackProviderUsage || !guard.client || !guard.leaseToken) return;
        const inputForStart = {
          attemptId: event.attemptId,
          runId,
          leaseToken: guard.leaseToken,
          userId: input.userId,
          projectId: input.projectId,
          workflowId: null,
          // Planning calls stay `engineering`. Coder batch/repair calls carry
          // the server-derived role and surface from `generateApp`; a client
          // cannot supply either value.
          role: event.role ?? "engineering",
          taskKey: event.taskKey ?? `generation:${event.phase}`,
          attemptIndex: event.attempt,
          phase: event.phase,
          model: event.model,
        };
        let started = await beginProviderAttempt(inputForStart, guard.client);
        if (started.ok === false) {
          started = await beginProviderAttempt(inputForStart, guard.client);
        }
        if (
          started.ok === false &&
          !guard.requireProviderAttemptTracking &&
          started.code === "MIGRATION_REQUIRED"
        ) {
          /**
           * Non-credit behavior is unchanged when migration 32 is absent:
           * the bounded run attempt and provider-usage log still carry the
           * exact role/task/model. A credit-enabled run takes the fail-closed
           * branch below because its reservation safety depends on this RPC.
           */
          emitGenerationEvent("credits.usage_recorded", {
            traceId: guard.traceId,
            runId,
            projectId: input.projectId,
            reason: started.code,
            status: "deferred",
          });
          return;
        }
        if (started.ok === false || started.data !== "started") {
          throw new RunStoreError(
            started.ok === false
              ? `Provider attempt could not be recorded: ${started.code}`
              : "Provider attempt already exists; refusing duplicate dispatch.",
          );
        }
        return;
      }

      /**
       * Attach INR evidence at the trusted boundary. The agent is pure and
       * never reads operator FX configuration; this is the one server-owned
       * place that turns a provider-reported USD amount into auditable paise
       * and its ₹0.35 credit equivalent. Unknown stays unknown.
       */
      const attempt: AgentProviderAttempt = {
        ...event.attempt,
        costEvidence: generationCostEvidence(event.attempt.costUsd, process.env),
      };
      observedProviderAttempts.push(attempt);

      // A real provider response (or a real classified failure) arrived.
      await publishActivity(activityContext, {
        type: attempt.errorCode ? "issue_detected" : "provider_response_received",
        stage: "provider",
        status: attempt.errorCode ? "failed" : "completed",
        messageKey: attempt.errorCode ? "issue_detected" : "provider_response_received",
        messageParams: {
          attempt: attempt.runAttempt,
          ...(attempt.errorCode ? { reason: attempt.errorCode } : {}),
        },
        evidence: { attempt: attempt.runAttempt, operationId: attempt.providerRequestId ?? undefined },
        // Console dimensions: only values this real attempt already carries.
        eventName: attempt.errorCode ? "ai.request.failed" : "ai.request.completed",
        agent: attempt.role ?? null,
        provider: "openrouter",
        model: attempt.model ?? attempt.requestedModel ?? null,
        attemptId: attempt.providerAttemptId ?? null,
        durationMs: attempt.latencyMs ?? null,
        errorCode: attempt.errorCode ?? null,
        metadata: {
          phase: attempt.phase ?? null,
          httpStatus: attempt.status ?? null,
          finishReason: attempt.finishReason ?? null,
          retryReason: attempt.retryReason ?? null,
          ...(attempt.timeoutClassification
            ? { timeoutClassification: attempt.timeoutClassification }
            : {}),
        },
      });

      emitGenerationEvent("generation.provider_attempt", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        attempt: attempt.runAttempt,
        runAttempt: attempt.runAttempt,
        phaseAttempt: attempt.attempt,
        stage: attempt.phase,
        status: attempt.errorCode ?? "completed",
        model: attempt.model ?? attempt.requestedModel,
        role: attempt.role ?? null,
        taskKey: attempt.taskKey ?? null,
        surface: attempt.surface ?? null,
        providerRequestId: attempt.providerRequestId,
        providerAttemptId: attempt.providerAttemptId,
        startedAt: attempt.startedAt,
        endedAt: attempt.endedAt,
        latencyMs: attempt.latencyMs,
        remainingBudgetMs: attempt.remainingBudgetMs,
        httpStatus: attempt.status,
        finishReason: attempt.finishReason,
        timeoutClassification: attempt.timeoutClassification,
        retryReason: attempt.retryReason,
        promptTokens: attempt.promptTokens,
        completionTokens: attempt.completionTokens,
        totalTokens: attempt.totalTokens,
        reasoningTokens: attempt.reasoningTokens,
        costUsd: attempt.costUsd,
        costKnown: attempt.costUsd !== null,
        inrPaise: attempt.costEvidence?.inrPaise ?? null,
        inrCredits: attempt.costEvidence?.credits ?? null,
        inrEvidenceCode: attempt.costEvidence?.code ?? null,
        inrKnown:
          typeof attempt.costEvidence?.known === "boolean"
            ? attempt.costEvidence.known
            : null,
        instructionProfile: attempt.instructionProfile ?? null,
        instructionHash: attempt.instructionHash ?? null,
        instructionChars: attempt.instructionChars ?? null,
        projectContextChars: attempt.projectContextChars ?? null,
        contextFileCount: attempt.contextFileCount ?? null,
      });

      /**
       * One durable row per real outbound call, independent of credits. This
       * is what distinguishes a Mavly retry from an OpenRouter generation
       * record and a reported upstream provider; it never changes the run's
       * terminal outcome or invents an upstream attempt count.
       */
      await persistProviderRequestUsage({
        runId,
        projectId: input.projectId,
        userId: input.userId,
        traceId: guard.traceId,
        attempt,
      });

      if (guard.client) {
        const totals = observedProviderAttempts.reduce(
          (current, recorded) => ({
            promptTokens: current.promptTokens + (recorded.promptTokens ?? 0),
            completionTokens: current.completionTokens + (recorded.completionTokens ?? 0),
            totalTokens: current.totalTokens + (recorded.totalTokens ?? 0),
            reasoningTokens: current.reasoningTokens + (recorded.reasoningTokens ?? 0),
          }),
          {
            promptTokens: guard.priorUsage.promptTokens,
            completionTokens: guard.priorUsage.completionTokens,
            totalTokens: guard.priorUsage.totalTokens,
            reasoningTokens: guard.priorUsage.reasoningTokens,
          },
        );
        const attemptsPersisted = await heartbeatRun(
          runId,
          {
            attemptCount: guard.priorUsage.attempts + observedProviderAttempts.length,
            promptTokens: totals.promptTokens,
            completionTokens: totals.completionTokens,
            totalTokens: totals.totalTokens,
            reasoningTokens: totals.reasoningTokens,
            providerAttempts: [...guard.priorAttempts, ...observedProviderAttempts].slice(-60),
            providerRequestId:
              attempt.providerRequestId ?? latestProviderRequestId ?? undefined,
            ...(guard.leaseToken
              ? { expectedLeaseToken: guard.leaseToken, leaseSeconds: WORKER_LEASE_SECONDS }
              : { expectedClaimedAt: guard.claimedAt ?? undefined }),
          },
          guard.client,
        );
        if (!attemptsPersisted) {
          emitGenerationEvent("generation.heartbeat_failed", {
            traceId: guard.traceId,
            runId,
            projectId: input.projectId,
            workerId: guard.workerId,
            reason: "provider_attempt_persist_failed",
          });
        }
      }

      if (
        !guard.trackProviderUsage ||
        !guard.client ||
        !guard.leaseToken ||
        !attempt.providerAttemptId
      ) {
        return;
      }
      const completed = await completeProviderAttempt(
        {
          attemptId: attempt.providerAttemptId,
          runId,
          model: attempt.model,
          providerRequestId: attempt.providerRequestId,
          status: attempt.status,
          finishReason: attempt.finishReason,
          promptTokens: attempt.promptTokens,
          completionTokens: attempt.completionTokens,
          cachedReadTokens: attempt.cachedReadTokens,
          cachedWriteTokens: attempt.cachedWriteTokens,
          reasoningTokens: attempt.reasoningTokens,
          totalTokens: attempt.totalTokens,
          errorCode: attempt.errorCode,
          retryAfterMs: attempt.retryAfterMs,
          actualCostUsd: attempt.costUsd,
          uncertain:
            attempt.status === null ||
            attempt.errorCode === "TIMEOUT" ||
            attempt.errorCode === "NETWORK" ||
            attempt.errorCode === "UNKNOWN",
        },
        guard.client,
      );
      if (completed.ok === false) {
        emitGenerationEvent("credits.usage_recorded", {
          traceId: guard.traceId,
          runId,
          projectId: input.projectId,
          reason: completed.code,
          status: "deferred",
        });
      }
    },
  };
  try {
    /**
     * A durable manifest is a plan, not execution. This event is emitted at the
     * actual engine boundary so a plan that stalls in pre-batch preparation can
     * never be narrated as "Starting execution" before code generation starts.
     */
    await publishActivity(activityContext, {
      type: "execution_started",
      stage: "files",
      status: "started",
      messageKey: "execution_started",
    });
    generated = await generateApp(nextGenerationInput, generationOptions);
  } finally {
    stopWatching();
  }

  if (isGenerationFailure(generated)) {
    /**
     * ⚠️ A LOCALLY ABORTED CALL IS NOT A RETRYABLE TIMEOUT. The transport reports
     * an external abort as `TIMEOUT`/`external`, which the failure taxonomy would
     * otherwise treat as a transient provider timeout and schedule a new attempt
     * for. The abort only fires after the authoritative row says cancelled or
     * finished, so this re-read decides the truth: a cancelled run stays
     * cancelled, and anything else is a fenced no-op rather than a retry.
     */
    if (cancellation.signal.aborted) {
      const latest = await getRun(input.projectId, input.runId, guard.client);
      if (!isStoreFailure(latest)) {
        const current = latest.data;
        if (!current) return { status: "skipped", runId: input.runId, reason: "run_missing" };
        if (current.stage === "cancelled" || current.cancellation_requested_at) {
          return { status: "cancelled", runId: input.runId };
        }
        if (current.finished_at) {
          return { status: "skipped", runId: input.runId, reason: "already_finished" };
        }
      }
      return { status: "skipped", runId: input.runId, reason: "cancelled_locally" };
    }
    return fail(input, guard, {
      message: generated.error,
      before,
      baseline,
      failure: generated,
    });
  }

  await assertRunOwned(input, guard);

  /**
   * The backend outcome is stated separately from the generation outcome. A
   * ready backend, a blocked request and a static site are three different
   * facts, and none of them may read as "CRUD works" when it does not.
   */
  let resultWithBackendBoundary = managedBackendSummary
    ? {
        ...generated.result,
        message: `${generated.result.message}\n\n${managedBackendSummary}`,
      }
    : generated.result;

  if (generated.result.deletedPaths.length > 0) {
    const deleted = await writeFiles(
      input.userId,
      input.projectId,
      [],
      generated.result.deletedPaths,
      client,
    );
    if (isStoreFailure(deleted)) {
      return fail(input, guard, {
        message: `Could not apply the generated deletions: ${deleted.error}`,
        before,
        baseline,
        /**
         * The generation itself SUCCEEDED; only persisting the deletions failed.
         * `failure` carries an `AgentGenerationFailure`, so passing the success
         * outcome here would be a type lie. The code alone classifies this as a
         * retryable persistence failure, matching the other persist-failure
         * sites above.
         */
        signals: { code: "GENERATION_PERSIST_FAILED" },
      });
    }
  }

  /**
   * ═══ GLOBAL SELECTION STYLING — SERVER POST-PROCESSING ═════════════════════
   *
   * The prompt asks for the black-background/white-text selection rule, but a
   * model can forget. This adds it to the project's EXISTING global stylesheet
   * after the generated files are persisted. It never creates a stylesheet the
   * project does not have and never rewrites the rest of the file.
   *
   * The helper is intentionally reusable: an adaptive-review rework runs the
   * SAME `generateApp` engine again, so the final pass must re-apply the rule
   * before any completion verification.
   */
  async function ensureSelectionRule(): Promise<{
    ok: boolean;
    error: string | null;
    path: string | null;
    updated: boolean;
  }> {
    if (projectType !== "website" || expoWeb) {
      return { ok: true, error: null, path: null, updated: false };
    }
    const afterGeneration = await readCurrentFiles(input.projectId, client);
    const selection = await applySelectionRule({
      userId: input.userId,
      projectId: input.projectId,
      client,
      files: afterGeneration,
    });
    if (selection.ok === false) {
      console.warn(
        `[mavly] run ${runId}: global selection rule could not be added:`,
        selection.error,
      );
      return { ok: false, error: selection.error, path: null, updated: false };
    }
    return {
      ok: true,
      error: null,
      path: selection.path,
      updated: selection.updated && !!selection.path,
    };
  }

  const initialSelection = await ensureSelectionRule();
  if (!initialSelection.ok || !initialSelection.path) {
    return fail(input, guard, {
      message:
        initialSelection.error ??
        "The website has no recognized global stylesheet, so Mavly could not apply the required text-selection styling.",
      before,
      baseline,
      signals: { code: "GENERATION_PERSIST_FAILED" },
    });
  }
  let selectionRuleEnsured = initialSelection.updated;
  let selectionRulePath = initialSelection.path;
  let selectionRuleError = initialSelection.error;
  if (initialSelection.updated) writtenPaths.add(initialSelection.path);

  /**
   * ⚠️ THE IMAGE OUTCOME IS STATED SEPARATELY FROM THE GENERATION OUTCOME. A
   * partial or deferred image set must never read as a complete website image
   * set, and a failed image must not be hidden behind "built successfully".
   */
  let resultWithImages =
    imageStageSummary === null
      ? resultWithBackendBoundary
      : {
          ...resultWithBackendBoundary,
          message: `${resultWithBackendBoundary.message}\n\n${imageStageSummary}`,
        };

  /**
   * ═══ OPTIONAL ADAPTIVE REVIEW GATE ON THE NORMAL DURABLE RUN ════════════════
   *
   * This does NOT replace `generateApp`. When explicitly enabled for this
   * project, the existing adaptive orchestrator attaches to the finished engine
   * pass, may request bounded rework, and can block completion on a real
   * finding. Every rework pass calls the SAME engine with the SAME callbacks and
   * a fresh lease check; the orchestrator never edits source itself.
   */
  const gateConfig = normalGenerationAgentsConfig();
  /**
   * Re-read before preflight: heartbeat renews `lease_expires_at` on the row,
   * so the row captured at claim time can no longer decide whether this lease
   * is live when the review gate opens.
   */
  const gateEarlyRunResult = await getRun(input.projectId, input.runId, guard.client);
  if (isStoreFailure(gateEarlyRunResult)) {
    return fail(input, guard, {
      message: `Could not re-read the run before adaptive review preflight: ${gateEarlyRunResult.error}`,
      before,
      baseline,
      signals: { code: "GENERATION_PERSIST_FAILED" },
    });
  }
  const gateEarlyRun = gateEarlyRunResult.data;
  if (!gateEarlyRun) {
    emitGenerationEvent("generation.agent_review_gate", {
      traceId: guard.traceId,
      runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      status: "skipped",
      reason: "run_missing",
    });
  }
  const gatePreflight = gateEarlyRun
    ? await normalGenerationGatePreflight({
        projectId: input.projectId,
        config: gateConfig,
        run: gateEarlyRun,
        leaseToken: guard.leaseToken,
        signal: cancellation.signal,
      })
    : { applicable: false, reason: "run_missing" };
  if (!gatePreflight.applicable) {
    emitGenerationEvent("generation.agent_review_gate", {
      traceId: guard.traceId,
      runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      status: "skipped",
      reason: gatePreflight.reason,
    });
  } else {
    const stopReviewWatching = watchRunCancellation(input, guard, cancellation);
    try {
      const gateBatches = await listRunBatches(runId, guard.client);
      if (isStoreFailure(gateBatches)) {
        return fail(input, guard, {
          message: `Could not verify the generated source before adaptive review: ${gateBatches.error}`,
          before,
          baseline,
          signals: { code: "GENERATION_PERSIST_FAILED" },
        });
      }
      const latestGateBatch = gateBatches.data
        .filter((batch) => batch.status === "done")
        .sort((left, right) => right.batch_index - left.batch_index)[0];
      if (!latestGateBatch || !/^[a-f0-9]{64}$/.test(latestGateBatch.source_hash)) {
        return fail(input, guard, {
          message: "The generated source has no verified durable batch for adaptive review.",
          before,
          baseline,
          signals: { code: "GENERATION_INCOMPLETE" },
        });
      }

      await assertRunOwned(input, guard);
      const gateRunResult = await getRun(input.projectId, input.runId, guard.client);
      if (isStoreFailure(gateRunResult)) {
        return fail(input, guard, {
          message: `Could not re-read the run before adaptive review: ${gateRunResult.error}`,
          before,
          baseline,
          signals: { code: "GENERATION_PERSIST_FAILED" },
        });
      }
      const gateRun = gateRunResult.data;
      if (!gateRun) {
        return { status: "skipped", runId, reason: "run_missing" };
      }
      if (guard.leaseToken && gateRun.lease_token !== guard.leaseToken) {
        throw new RunLeaseLostError();
      }
      const gateFiles = await readCurrentFiles(input.projectId, guard.client);

      const gate = await runNormalGenerationGate({
        projectId: input.projectId,
        runId,
        userId: input.userId,
        prompt: input.prompt,
        conversationId: activityContext.conversationId,
        leaseToken: guard.leaseToken,
        claimedAt: guard.claimedAt,
        idempotencyKey: gateRun.idempotency_key,
        snapshotId: baseline?.id ?? null,
        sourceHash: latestGateBatch.source_hash,
        reviewSequence: Math.max(0, gateRun.job_attempt - 1),
        files: gateFiles,
        run: gateRun,
        config: gateConfig,
        signal: cancellation.signal,
        contextBlock: combinedPlanContext,
        rework: async ({ cycle, findings }) => {
          if (cancellation.signal.aborted) return { status: "cancelled" };
          await assertRunOwned(input, guard);

          const reworkRunResult = await getRun(input.projectId, input.runId, guard.client);
          if (
            isStoreFailure(reworkRunResult) ||
            !reworkRunResult.data ||
            (guard.leaseToken && reworkRunResult.data.lease_token !== guard.leaseToken)
          ) {
            return { status: "not_applied", reason: "lease_lost" };
          }
          const reworkBatches = await listRunBatches(runId, guard.client);
          if (isStoreFailure(reworkBatches)) {
            return { status: "not_applied", reason: "checkpoint_unavailable" };
          }
          const nextReworkBatchIndex =
            reworkBatches.data.reduce((highest, batch) => Math.max(highest, batch.batch_index), -1) + 1;
          const remaining = Math.max(0, remainingRunMs(guard.budget, Date.now()));
          if (remaining < 30_000) {
            return { status: "not_applied", reason: "insufficient_budget" };
          }

          const correction = findings
            .slice(0, 4)
            .map((finding) => {
              const evidencePaths = [
                ...new Set((finding.evidence ?? []).map((evidence) => evidence.path)),
              ]
                .slice(0, 3)
                .join(", ");
              return (
                `- [${finding.severity}/${finding.category}] ${finding.claim}` +
                (evidencePaths ? `\n  Evidence: ${evidencePaths}` : "") +
                `\n  Required: ${finding.requiredCorrection}`
              );
            })
            .join("\n")
            .slice(0, 6_000);
          const currentFiles = await readCurrentFiles(input.projectId, guard.client);
          /**
           * Reuse the persisted manifest so rework cannot silently become a new
           * planning pass. Findings with durable paths regenerate only those
           * manifest files; with no usable path the whole manifest is reworked.
           */
          const completedPathsForRework = reworkCompletedPaths(
            resumeManifest?.files.map((file) => file.path) ?? [],
            findings,
          );
          const reworkInput: AgentGenerationInput = {
            ...nextGenerationInput,
            prompt: `${input.prompt}\n\nSubordinate adaptive-review rework, cycle ${cycle}. The original request still governs the result; apply only the evidence-backed corrections below:\n${correction}`,
            existingFiles: currentFiles,
            budgetMs: remaining,
            priorAttemptCount: guard.priorUsage.attempts + observedProviderAttempts.length,
            resumeBudgetGranted: false,
            resume: {
              manifest: resumeManifest,
              planningCheckpoint: null,
              partialResponse: null,
              completedPaths: completedPathsForRework,
              nextBatchIndex: nextReworkBatchIndex,
            },
          };

          let reworkGenerated: Awaited<ReturnType<typeof generateApp>>;
          try {
            reworkGenerated = await generateApp(reworkInput, generationOptions);
          } catch (error) {
            if (
              error instanceof RunCancelledError ||
              error instanceof RunSupersededError ||
              error instanceof RunLeaseLostError
            ) {
              throw error;
            }
            return { status: "not_applied", reason: "engine_error" };
          }
          if (cancellation.signal.aborted) return { status: "cancelled" };
          if (isGenerationFailure(reworkGenerated)) {
            return { status: "not_applied", reason: reworkGenerated.code };
          }

          if (reworkGenerated.result.deletedPaths.length > 0) {
            const deleted = await writeFiles(
              input.userId,
              input.projectId,
              [],
              reworkGenerated.result.deletedPaths,
              guard.client,
            );
            if (isStoreFailure(deleted)) {
              return { status: "not_applied", reason: "delete_persist_failed" };
            }
          }
          const reworkSelection = await ensureSelectionRule();
          if (!reworkSelection.ok || !reworkSelection.path) {
            return { status: "not_applied", reason: "selection_rule_failed" };
          }
          /** Preserve an initial-pass write; a later no-op must not erase it. */
          selectionRuleEnsured = selectionRuleEnsured || reworkSelection.updated;
          selectionRulePath = reworkSelection.path;
          selectionRuleError = reworkSelection.error;
          if (reworkSelection.updated) writtenPaths.add(reworkSelection.path);

          for (const file of reworkGenerated.result.files) writtenPaths.add(file.path);
          const refreshedFiles = await readCurrentFiles(input.projectId, guard.client);
          /** Accumulate across cycles: the previous value already includes pass 1 and earlier cycles. */
          const accumulatedResult = resultWithBackendBoundary;
          const combinedModels = [
            ...new Set([
              ...(accumulatedResult.modelsUsed ?? [accumulatedResult.model.id]),
              ...(reworkGenerated.result.modelsUsed ?? [reworkGenerated.result.model.id]),
            ]),
          ];
          resultWithBackendBoundary = {
            ...reworkGenerated.result,
            files: refreshedFiles,
            usage: addUsage(accumulatedResult.usage, reworkGenerated.result.usage),
            attempts: [...accumulatedResult.attempts, ...reworkGenerated.result.attempts],
            modelsUsed: combinedModels,
            message: `${accumulatedResult.message}\n\n${reworkGenerated.result.message}`,
          };
          /** The backend summary is already present in `accumulatedResult.message`. */
          resultWithImages =
            imageStageSummary === null
              ? resultWithBackendBoundary
              : {
                  ...resultWithBackendBoundary,
                  message: `${resultWithBackendBoundary.message}\n\n${imageStageSummary}`,
                };

          return {
            status: "applied",
            evidence: reviewEvidence(refreshedFiles),
            changeSummary: `Cycle ${cycle}: the existing generateApp engine persisted ${reworkGenerated.result.files.length} file(s) and ${reworkGenerated.result.deletedPaths.length} deletion(s) under this run's live lease.`,
          };
        },
      });

      emitGenerationEvent("generation.agent_review_gate", {
        traceId: guard.traceId,
        runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        status: gate.status,
        reason: gate.reason,
        verdict: gate.verdict,
        taskId: gate.taskId,
        noteCount: gate.notes.length,
      });
      if (gate.status === "blocked" || gate.status === "failed") {
        const detail = gate.notes.slice(-2).join("; ");
        return fail(input, guard, {
          message:
            `Adaptive review ${gate.status}${gate.reason ? `: ${gate.reason}` : " did not pass"}.` +
            (detail ? ` ${detail}` : ""),
          before,
          baseline,
          signals: {
            code:
              gate.status === "blocked" ? "GENERATION_REVIEW_BLOCKED" : "GENERATION_REVIEW_FAILED",
          },
        });
      }

    } finally {
      stopReviewWatching();
    }
  }
  /**
   * A Stop observed only after the engine pass is still authoritative. The
   * watcher may have been detached while a skipped gate did no agent work, so
   * re-read the run instead of letting a late completion win the fence.
   */
  if (cancellation.signal.aborted) {
    const latest = await getRun(input.projectId, input.runId, guard.client);
    if (!isStoreFailure(latest)) {
      const current = latest.data;
      if (!current) return { status: "skipped", runId, reason: "run_missing" };
      if (current.stage === "cancelled" || current.cancellation_requested_at) {
        return { status: "cancelled", runId };
      }
      if (current.finished_at) return { status: "skipped", runId, reason: "already_finished" };
    }
  }
  /**
   * ⚠️ A RUN IS NOT COMPLETE UNTIL EVERY PLANNED FILE IS VERIFIED. The failed
   * AUREX run had 15 written files and a 24-file partial snapshot while
   * `app/page.tsx` was still starter content. Path presence alone cannot be the
   * completion rule: a truncated response must never become a usable website.
   *
   * ⚠️ AND THE EVIDENCE MUST BE FRESH. `completedPaths` was computed from the
   * batches that existed BEFORE this invocation generated anything, so a cold
   * run that wrote and checkpointed every planned file still handed the gate an
   * empty set and failed `GENERATION_INCOMPLETE`. The gate is now given a set
   * derived from the batches and file contents as they exist NOW. A path counts
   * only when its persisted content still matches its checkpoint hash, so this is
   * verification, not an assumption that anything written was correct.
   */
  const afterCompletionGateFiles = await readCurrentFiles(input.projectId, guard.client);
  const finalBatches = await listRunBatches(runId, guard.client);
  let verifiedCompletedPaths = completedPaths;
  if (isStoreFailure(finalBatches)) {
    /**
     * Fail closed. Without the batches there is no checkpoint evidence, and
     * treating every written path as verified would be a false success.
     */
    return fail(input, guard, {
      message: `Could not verify the saved checkpoints before completion: ${finalBatches.error}`,
      before,
      baseline,
      signals: { code: "GENERATION_PERSIST_FAILED" },
    });
  }
  {
    const verified = verifyCheckpointBatches(finalBatches.data, afterCompletionGateFiles);
    verifiedCompletedPaths = verified.completedPaths;
    if (verified.mismatchedPaths.length > 0) {
      console.warn(
        `[mavly] run ${runId}: ${verified.mismatchedPaths.length} checkpointed path(s) no longer match at completion and are not counted as verified`,
      );
    }
  }
  const completionGate = verifyRunCompletion({
    manifest: resumeManifest,
    files: afterCompletionGateFiles,
    mode,
    profile: projectType === "android" ? "android" : expoWeb ? "expo" : "website",
    completedPaths: verifiedCompletedPaths,
    /**
     * ⚠️ TRUNCATION EVIDENCE COMES FROM THE ENGINE, NOT FROM A GUESS. A path with
     * a saved partial response was started and cut off; a path with nothing was
     * never written. Only the first is worth a durable retry, and the gate needs
     * the distinction to say which is which.
     */
    truncatedPaths: [
      ...(generated.result.truncatedPaths ?? []),
    ],
  });
  if (!completionGate.ok) {
    /**
     * ═══ A TRUNCATION IS NOT A DEAD LETTER ═══════════════════════════════════
     *
     * `GENERATION_INCOMPLETE` is classified terminal. That is correct for work the
     * model never produced, and wrong for work it ran out of room for: the durable
     * worker is exactly the mechanism that can retry the remainder with a narrower
     * request, and it was being denied the chance.
     *
     * When the gate's incomplete set is ENTIRELY truncation evidence, the run is
     * reported as `GENERATION_TRUNCATED`, which
     * `classifyGenerationFailure` retries when recoverable progress exists.
     */
    /**
     * ⚠️⚠️ TRUNCATION EVIDENCE IS WHAT DECIDES, NOT WHETHER IT IS THE ONLY KIND.
     *
     * This used to require `missingPaths.length === 0`, so a run that truncated
     * one file AND never wrote another was classified `GENERATION_INCOMPLETE` —
     * terminal. That is the common shape in practice: the budget runs out
     * mid-batch, so the file being written is truncated and the rest of the batch
     * is missing. The condition therefore excluded exactly the case it was
     * written for.
     *
     * Retry safety does not depend on this flag. `classifyGenerationFailure`
     * gates `GENERATION_TRUNCATED` on `hasRecoverableProgress` (verified
     * checkpoints that a resumed attempt can skip, plus a multi-file remainder),
     * so a lone oversized file still ends terminal and stays owner-resumable.
     * The classification only has to stop lying about WHY the run failed.
     */
    const hasTruncationEvidence = completionGate.truncatedPaths.length > 0;
    return fail(input, guard, {
      message: `The generated project is incomplete: ${completionGate.reason ?? "planned files were not verified"}`,
      before,
      baseline,
      signals: {
        code: hasTruncationEvidence ? "GENERATION_TRUNCATED" : "GENERATION_INCOMPLETE",
      },
      truncatedPaths: completionGate.truncatedPaths,
    });
  }

  /**
   * ⚠️ PRESENCE IS NOT USABILITY. A project can contain every planned file and
   * still not build, because one of them imports a module the model never wrote.
   * This runs on the same freshly-read contents, after the checkpoint gate, so a
   * run that would fail at build time is reported as incomplete here instead of
   * being delivered as a success the user has to discover is broken.
   */
  const importGate = checkImports(afterCompletionGateFiles);
  if (!importGate.ok) {
    return fail(input, guard, {
      message: `The generated project has unresolved imports: ${importGate.reason ?? "a generated file imports a module that does not exist"}`,
      before,
      baseline,
      signals: { code: "GENERATION_INCOMPLETE" },
    });
  }

  /**
   * ═══ THE PREVIEW IS DERIVED, NOT DEMANDED ══════════════════════════════════
   *
   * `preview.html` is no longer a required generated file, so a first build no
   * longer pays for a second hand-written mock of the site with the pipeline's
   * largest timeout. The workspace still needs a document to render, so it is
   * produced here from the app the model actually wrote.
   *
   * ⚠️ IT RUNS AFTER EVERY GATE, ON PURPOSE. The completion gate judges the files
   * the MODEL produced; a derived preview is Mavly's own output and must never be
   * counted as model work, nor be able to satisfy a gate the model failed.
   *
   * ⚠️ IT NEVER OVERWRITES A GOOD GENERATED PREVIEW. `derivePreviewDocument`
   * prefers the model's own complete document and only falls back to a derivation
   * when there is none.
   *
   * ⚠️ AND IT NEVER FAILS THE RUN. A preview is a view of the work, not the work;
   * a persistence problem here must not turn a finished website into an error.
   */
  if (projectType === "website" && !expoWeb) {
    const previewFiles = await readCurrentFiles(input.projectId, client);
    const derived = derivePreviewDocument(
      previewFiles.map((file) => ({ path: file.path, content: file.content })),
    );
    const existingPreview = previewFiles.find((file) => file.path === PREVIEW_ENTRY_PATH);
    if (derived.origin !== "generated" || !existingPreview) {
      const stored = await writeFiles(
        input.userId,
        input.projectId,
        [{ path: PREVIEW_ENTRY_PATH, content: derived.html }],
        [],
        client,
      );
      if (isStoreFailure(stored)) {
        console.warn(
          `[mavly] run ${runId}: the derived preview could not be stored (${stored.error}); the generated site is unaffected`,
        );
      } else {
        writtenPaths.add(PREVIEW_ENTRY_PATH);
      }
    }
  }

  return complete(
    input,
    guard,
    resultWithImages,
    before,
    baseline,
    writtenPaths.size,
    latestProviderRequestId,
    projectType,
    expoWeb,
    mode,
    workClass,
    selectionRuleEnsured,
    selectionRulePath,
    selectionRuleError,
    generationTemperature,
    generationMode,
    strategy.metadata,
  );
}

// ── Independent generation engine path ──────────────────────────────────────

interface EngineExecutionContext {
  eligibility: Extract<EngineEligibility, { eligible: true }>;
  config: EngineConfig;
  before: readonly SnapshotFile[];
  baseline: SnapshotSummary | null;
  mode: "create" | "update";
  workClass: ReturnType<typeof classifyChange> | null;
  temperature: ExecutionTemperature;
}

/**
 * Map engine aggregate usage onto Mavly's run accounting. The engine reports
 * provider requests and tokens as totals, so per-request attempt rows are never
 * invented; cost is known only when the engine says it is.
 */
function engineUsageEvidence(
  priorCost: ReportedCost | null,
  result: EngineResultV1 | null,
): { usage: AgentUsageTotals; cost: ReportedCost } | null {
  if (!result) return null;
  const promptTokens = result.usage.promptTokens ?? 0;
  const completionTokens = result.usage.completionTokens ?? 0;
  const costUsd =
    result.usage.costKnown && typeof result.usage.costUsd === "number"
      ? result.usage.costUsd
      : null;
  return {
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: promptTokens + completionTokens,
      reasoningTokens: 0,
      costUsd: costUsd ?? 0,
      /** One unit per engine provider request, which is what the engine reports. */
      attempts: result.usage.providerRequests,
      retries: 0,
    },
    cost: combineReportedCost(priorCost, [{ costUsd }]),
  };
}

/**
 * ═══ ONE ENGINE RUN, PERSISTED LIKE A PLATFORM RUN ══════════════════════════
 *
 * The engine REPLACES generation; it does not replace Mavly's finalization. The
 * returned files are written through the same RLS-scoped store call, then the
 * existing `complete()` pipeline applies Mavly's own security review, static
 * verification, work log, result snapshot, terminal write, credit settlement,
 * usage record and verification hand-off.
 *
 * ⚠️ NO AUTOMATIC REPEAT. Once a submit was sent, every later attempt polls the
 * durable handle (see `generation-engine/runner.ts`). An uncertain submit is
 * terminal; a failed engine run is terminal. Only an incomplete *poll* stays
 * resumable, because its run handle is already recorded.
 */
async function executeOnGenerationEngine(
  input: RunAgentInput,
  run: RunRow,
  guard: RunGuard,
  context: EngineExecutionContext,
): Promise<RunAgentOutcome> {
  const { eligibility, config, before, baseline, mode, workClass, temperature } = context;
  const startedAtMs = Date.now();
  const totalStop = startEngineStage();

  await assertRunOwned(input, guard);

  const request = buildEngineRequest({
    projectId: input.projectId,
    runId: input.runId,
    prompt: eligibility.prompt,
    framework: eligibility.framework,
    modelId: ENGINEERING_MODEL_ID,
    limits: eligibility.limits,
    idempotencyKey: engineIdempotencyKey(input.runId),
  });
  const limits = eligibility.limits;
  const checkpoint = readEngineCheckpoint(run.generation_manifest);

  recordEngineStage("engine.submit", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    status: checkpoint ? "reused" : "submitting",
    model: ENGINEERING_MODEL_ID,
  });

  const deadlineAt = Math.min(
    workDeadlineAt(guard.budget),
    Date.now() + config.maxWaitSeconds * 1_000,
  );

  const outcome = await runEngineRun({
    config,
    request,
    limits,
    checkpoint,
    deadlineAt,
    onCheckpoint: async (next) => {
      const saved = await setRunManifest(
        input.runId,
        engineCheckpointManifest(next),
        guard.claimedAt ?? undefined,
        guard.leaseToken ?? undefined,
        guard.client,
      );
      return !isStoreFailure(saved);
    },
    isCancelled: async () => {
      const latest = await getRun(input.projectId, input.runId, guard.client);
      if (isStoreFailure(latest)) return false;
      const current = latest.data;
      return (
        !!current &&
        (current.stage === "cancelled" ||
          !!current.cancellation_requested_at ||
          !!current.finished_at)
      );
    },
  });

  if (outcome.status === "cancelled") {
    recordEngineStage("engine.total", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      status: "cancelled",
      durationMs: totalStop(),
    });
    const finished = await finishRun(
      input.runId,
      "cancelled",
      "The run was cancelled by the user.",
      {
        stage: "cancelled",
        errorCode: "RUN_CANCELLED",
        ...guardPatch(guard),
      },
      guard.client,
    );
    if (finished) {
      await releaseRunCredits({
        runId: input.runId,
        projectId: input.projectId,
        traceId: guard.traceId,
        client: guard.client,
        reason: "Engine run cancelled before completion",
      });
      await recordRunUsage({
        runId: input.runId,
        projectId: input.projectId,
        traceId: guard.traceId,
        client: guard.client,
      });
    }
    return { status: "cancelled", runId: input.runId };
  }

  if (outcome.status === "pending") {
    recordEngineStage("engine.total", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      status: "pending",
      durationMs: totalStop(),
      providerRequestId: outcome.view.runId,
    });
    return fail(input, guard, {
      message:
        "The generation engine is still working on this request. Its run is recorded, so a later attempt checks the same run instead of starting a second paid one.",
      signals: { code: "GENERATION_TIMEOUT" },
      terminal: false,
    });
  }

  if (outcome.status === "uncertain") {
    recordEngineStage("engine.total", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      status: "uncertain",
      errorClass: outcome.code,
      durationMs: totalStop(),
    });
    const pollOnly = outcome.stage === "poll";
    return fail(input, guard, {
      message: pollOnly
        ? "The generation engine run could not be checked. Its run is recorded and will be rechecked; Mavly did not submit a second run."
        : "The generation engine may have started this request, but its outcome could not be confirmed. Mavly did not submit a second run, so no duplicate paid execution was started.",
      signals: { code: "GENERATION_ENGINE_UNCERTAIN" },
      terminal: !pollOnly,
    });
  }

  if (outcome.status === "rejected") {
    recordEngineStage("engine.total", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      status: "rejected",
      errorClass: outcome.code,
      durationMs: totalStop(),
    });
    return fail(input, guard, {
      message: `The generation engine refused this request before starting a run (${outcome.code}). No paid run was created.`,
      signals: { code: "GENERATION_ENGINE_FAILED" },
      terminal: true,
    });
  }

  if (outcome.status === "failed") {
    recordEngineStage("engine.total", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      status: "failed",
      errorClass: outcome.view.failure?.class ?? "internal",
      durationMs: totalStop(),
      providerRequestId: outcome.view.runId,
    });
    /**
     * A failed engine run still spent provider money. Its aggregate usage is
     * recorded so the terminal write is truthful; per-attempt rows are not
     * fabricated because the engine reports only totals.
     */
    const failedEvidence = engineUsageEvidence(guard.priorCost, outcome.view.result);
    return fail(input, guard, {
      message: `The generation engine could not complete this website: ${outcome.view.failure?.message ?? "the engine reported a failure"}.`,
      before,
      baseline,
      signals: {
        code: "GENERATION_ENGINE_FAILED",
        attemptErrorCode: outcome.view.failure?.class ?? "internal",
      },
      terminal: true,
      ...(failedEvidence
        ? { usageOverride: failedEvidence.usage, costOverride: failedEvidence.cost }
        : {}),
    });
  }

  /**
   * ── Terminal success from the engine ─────────────────────────────────────
   * The engine's own result is re-checked here even though the client parsed it:
   * `engineOutcomeIsSuccess` is the single authority for "the agent says done".
   */
  const engineResult = outcome.view.result;
  if (!engineResult) {
    recordEngineStage("engine.total", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      status: "missing_result",
      durationMs: totalStop(),
    });
    return fail(input, guard, {
      message: "The generation engine reported completion without a result.",
      signals: { code: "GENERATION_ENGINE_FAILED" },
      terminal: true,
    });
  }
  const verdict = engineOutcomeIsSuccess(engineResult);
  if (!verdict.success) {
    recordEngineStage("engine.total", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      status: "not_accepted",
      reason: verdict.reason,
      durationMs: totalStop(),
    });
    return fail(input, guard, {
      message: `The generation engine's result did not satisfy Mavly's acceptance rule (${verdict.reason}). Nothing was marked successful.`,
      before,
      baseline,
      signals: { code: "GENERATION_ENGINE_FAILED" },
      terminal: true,
    });
  }

  emitEngineStageTimings(input, guard, engineResult);
  recordEngineStage("engine.total", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    status: "completed",
    durationMs: totalStop(),
    providerRequests: engineResult.usage.providerRequests,
    providerRequestId: outcome.view.runId,
    cleanupComplete: engineResult.cleanupScheduled,
  });

  /**
   * Persist the engine's evidence next to its handle. Best effort: it is
   * diagnostics, never the acceptance authority, and the run's terminal write
   * remains the source of truth.
   */
  await setRunManifest(
    input.runId,
    {
      engine: {
        runId: outcome.view.runId,
        idempotencyKey: engineIdempotencyKey(input.runId),
        submittedAt: outcome.view.createdAt,
        verification: engineResult.verification,
        timing: engineResult.timing,
        usage: engineResult.usage,
        cleanupScheduled: engineResult.cleanupScheduled,
        contractVersion: engineResult.contractVersion,
      },
    },
    guard.claimedAt ?? undefined,
    guard.leaseToken ?? undefined,
    guard.client,
  );

  const engineFiles = engineResult.files.map((file) => ({
    path: file.path,
    content: file.content,
  }));
  const enginePaths = new Set(engineFiles.map((file) => file.path));
  /**
   * A create-mode engine run replaces the starter. Control files Mavly owns are
   * never deleted, and a path the engine did not return is removed so the saved
   * project matches exactly what the engine verified.
   */
  const deletedPaths = before
    .filter((file) => !isAgentControlPath(file.path) && !enginePaths.has(file.path))
    .map((file) => file.path);

  const stored = await writeFiles(
    input.userId,
    input.projectId,
    engineFiles,
    deletedPaths,
    guard.client,
  );
  if (isStoreFailure(stored)) {
    return fail(input, guard, {
      message: `The generated source could not be saved: ${stored.error}`,
      before,
      baseline,
      signals: { code: "GENERATION_PERSIST_FAILED" },
      terminal: true,
    });
  }

  let writtenPaths = engineFiles.length;

  /**
   * The same server-authored selection rule the platform path applies. It is
   * style state, not model output, and a storage failure is a real failure.
   */
  const selectionFiles = await readCurrentFiles(input.projectId, guard.client);
  const selection = await applySelectionRule({
    userId: input.userId,
    projectId: input.projectId,
    client: guard.client,
    files: selectionFiles,
  });
  if (selection.ok === false) {
    return fail(input, guard, {
      message:
        selection.error ??
        "The website has no recognized global stylesheet, so Mavly could not apply the required text-selection styling.",
      before,
      baseline,
      signals: { code: "GENERATION_PERSIST_FAILED" },
      terminal: true,
    });
  }
  const selectionRulePath = selection.path ?? null;
  const selectionRuleEnsured = selection.updated === true && !!selectionRulePath;
  if (selectionRuleEnsured) writtenPaths += 1;

  /**
   * The workspace always needs a document to render. The derived preview is
   * Mavly's own output and never counts as engine work or satisfies a gate.
   */
  const previewFiles = await readCurrentFiles(input.projectId, guard.client);
  const derived = derivePreviewDocument(
    previewFiles.map((file) => ({ path: file.path, content: file.content })),
  );
  const existingPreview = previewFiles.find((file) => file.path === PREVIEW_ENTRY_PATH);
  if (derived.origin !== "generated" || !existingPreview) {
    const previewStored = await writeFiles(
      input.userId,
      input.projectId,
      [{ path: PREVIEW_ENTRY_PATH, content: derived.html }],
      [],
      guard.client,
    );
    if (!isStoreFailure(previewStored)) writtenPaths += 1;
  }

  /**
   * ⚠️ TOKEN COUNTS ARE NOT INVENTED. The contract allows `null`; the run row
   * stores integers, so an unreported count is recorded as zero and the honest
   * cost currency is `costKnown`. Provider spend is never estimated.
   */
  const evidence = engineUsageEvidence(guard.priorCost, engineResult)!;
  const usage = evidence.usage;
  const cost = evidence.cost;

  const engineMessage =
    "The website was generated by the Mavly generation engine and saved to the project. " +
    "Engine-reported checks: dependency install, production build, runtime start and health request all passed, and its sandbox cleanup was scheduled. " +
    "Mavly re-verified the saved source with its own static checks. This is not a deployment.";

  const generationResult: AgentGenerationResult = {
    message: engineMessage,
    files: engineFiles,
    deletedPaths,
    model: ENGINEERING_MODEL,
    manifest: {
      message: engineMessage,
      files: engineResult.files.map((file) => ({
        path: file.path,
        estimatedBytes: file.bytes,
      })),
      deletedPaths,
    },
    usage,
    /** ⚠️ No per-request rows are fabricated: the engine only reports totals. */
    attempts: [],
    batches: 1,
    modelsUsed: [ENGINEERING_MODEL_ID],
  };

  emitStageSample(input, guard, "batch", startedAtMs, temperature);

  return complete(
    input,
    guard,
    generationResult,
    before,
    baseline,
    writtenPaths,
    outcome.view.runId,
    "website",
    false,
    mode,
    workClass,
    selectionRuleEnsured,
    selectionRulePath,
    null,
    temperature,
    "standard",
    { strategy: "standard", deterministicTransforms: 0 },
    cost,
  );
}

/** One telemetry line per engine stage that actually reported a duration. */
function emitEngineStageTimings(
  input: RunAgentInput,
  guard: RunGuard,
  result: EngineResultV1,
): void {
  const stages: ReadonlyArray<[string, number | null]> = [
    ["engine.init", result.timing.initMs],
    ["engine.agent", result.timing.agentMs],
    ["engine.install", result.timing.installMs],
    ["engine.build", result.timing.buildMs],
    ["engine.runtime", result.timing.runtimeMs],
    ["engine.health", result.timing.healthMs],
    ["engine.cleanup", result.timing.cleanupMs],
  ];
  for (const [stage, durationMs] of stages) {
    if (durationMs === null) continue;
    recordEngineStage(stage as Parameters<typeof recordEngineStage>[0], {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      durationMs,
      providerRequests: result.usage.providerRequests,
    });
  }
}

// ── Terminal transitions ────────────────────────────────────────────────────

/**
 * The run finished and the files were written. The result state is captured as
 * its own recovery point, and the message is linked to the baseline so the
 * chat's restore action undoes THIS run.
 *
 * ⚠️ THE TERMINAL WRITE IS LAST AND FENCED. A completion that another attempt
 * or a cancellation won is reported as skipped, never as a success.
 */
async function complete(
  input: RunAgentInput,
  guard: RunGuard,
  result: AgentGenerationResult,
  before: readonly SnapshotFile[],
  baseline: SnapshotSummary | null,
  filesWritten: number,
  latestProviderRequestId: string | null,
  projectType: AgentProjectType,
  expoWeb: boolean,
  mode: "create" | "update",
  workClass: ReturnType<typeof classifyChange> | null,
  selectionRuleEnsured: boolean,
  selectionRulePath: string | null,
  selectionRuleError: string | null,
  temperature: ExecutionTemperature,
  generationMode: GenerationMode,
  strategyMetadata: StrategyGuidance["metadata"],
  /**
   * The engine path's provider spend, already combined with the row's prior
   * total. The platform path passes nothing and derives it from real attempts.
   */
  overrideCost?: ReportedCost | null,
): Promise<RunAgentOutcome> {
  const completionStartedAt = Date.now();
  await assertRunOwned(input, guard);

  const after = await readCurrentFiles(input.projectId, guard.client);
  const diff = diffSource(before, after);
  const security = securityReview(
    after.filter((file) => !isAgentControlPath(file.path)),
  );
  const criticalFinding = security.findings.find(
    (finding) => finding.severity === "critical",
  );
  emitGenerationEvent("generation.security_review", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    status: criticalFinding ? "blocked" : "passed",
    findingCount: security.findings.length,
    criticalFindingCount: security.findings.filter(
      (finding) => finding.severity === "critical",
    ).length,
    highFindingCount: security.findings.filter(
      (finding) => finding.severity === "high",
    ).length,
  });
  if (criticalFinding) {
    return fail(input, guard, {
      message:
        `Deterministic security review blocked completion: ${criticalFinding.title} ` +
        `(${criticalFinding.path}:${criticalFinding.line}). The matched value was not recorded.`,
      before,
      baseline,
      signals: { code: "GENERATION_CONTRACT_INVALID" },
    });
  }

  if (generationMode === "3d") {
    const performanceCheck = checkPerformanceBudget(after, DEFAULT_PERFORMANCE_BUDGET);
    if (!performanceCheck.ok) {
      return fail(input, guard, {
        message: `The generated 3D source exceeded its bounded performance budget: ${performanceCheck.reason ?? "unknown budget violation"}.`,
        before,
        baseline,
        signals: { code: "GENERATION_CONTRACT_INVALID" },
      });
    }
  }

  const staticVerificationStartedAt = Date.now();
  const websiteVerification =
    projectType === "website" && !expoWeb
      ? runStaticVerification({
          files: after.filter((file) => !isAgentControlPath(file.path)),
          projectType: "website",
          ...(mode === "create"
            ? { requiredPaths: requiredCreatePathsForProfile("website") }
            : {}),
        })
      : null;
  if (websiteVerification) {
    emitStageSample(
      input,
      guard,
      "static_verification",
      staticVerificationStartedAt,
      temperature,
    );
  }
  if (websiteVerification && websiteVerification.status !== "structurally_valid") {
    return fail(input, guard, {
      message: `The generated website did not pass Mavly's static verification: ${websiteVerification.summary}`,
      before,
      baseline,
      signals: { code: "GENERATION_INCOMPLETE" },
    });
  }

  /**
   * ═══ THE WORK LOG IS WRITTEN BEFORE TERMINAL SUCCESS ═══════════════════════
   *
   * `.mavly/.agentwork.md` is Mavly's bounded work history. The run supplies the
   * paths it actually persisted and the static checks it actually performed; no
   * model writes this file, and no build/render/test claim is invented here. A
   * failure to persist the required record fails the run rather than claiming
   * a completed website update without its required project state.
   */
  let afterWithWork = after;
  if (projectType === "website" && workClass) {
    const work = await updateProjectWorkState({
      userId: input.userId,
      projectId: input.projectId,
      client: guard.client,
      entry: {
        runId: input.runId,
        prompt: input.prompt,
        changeClass: workClass,
        summary: result.message,
        changedPaths: diffPaths(diff).filter((path) => !isAgentControlPath(path)),
        deletedPaths: diff.removed.filter((path) => !isAgentControlPath(path)),
        verification: {
          status: websiteVerification?.status ?? "unavailable",
          summary: websiteVerification?.summary ?? "Static website verification was unavailable.",
        },
        selectionApplicable: !expoWeb,
        selectionRuleEnsured: expoWeb ? false : selectionRuleEnsured,
        selectionRulePath: expoWeb ? null : selectionRulePath,
        selectionRuleError: expoWeb ? null : selectionRuleError,
      },
    });
    if (work.ok) {
      afterWithWork = [
        ...after.filter((file) => file.path !== AGENT_WORK_PATH),
        { path: AGENT_WORK_PATH, content: work.content },
      ];
    } else {
      return fail(input, guard, {
        message: `The website was generated, but its required work-state file could not be saved: ${(work as { ok: false; error: string }).error}`,
        before,
        baseline,
        signals: { code: "GENERATION_PERSIST_FAILED" },
      });
    }
  }

  /**
   * ⚠️ SNAPSHOT THE FINAL STATE, INCLUDING THE WORK LOG. The work log is
   * written after generation, so the diff taken before it would omit the log
   * from `changed_paths` and a run whose only change is the log would capture
   * no result snapshot at all.
   */
  const finalDiff = diffSource(before, afterWithWork);
  const changed = diffPaths(finalDiff).some((path) => !isAgentControlPath(path));

  let resultSnapshot: SnapshotSummary | null = null;
  if (changed) {
    resultSnapshot = await captureResult(
      input,
      guard.client,
      afterWithWork,
      diffPaths(finalDiff),
      "The source this run produced",
      guard.traceId,
    );
  }
  // A changed source without a persisted result snapshot is NOT a successful
  // generation. Fail before any terminal success, assistant message, credit
  // settlement or verification hand-off can claim otherwise.
  const observedState: FinalizationSourceState = classifyFinalizationSource({
    changedPaths: diffPaths(finalDiff),
    isControlPath: isAgentControlPath,
    resultSnapshot,
  });
  const completionDecision = finalizationCompletionDecision(observedState);
  if (completionDecision.status === "failed") {
    emitGenerationEvent("generation.finalization_failed", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      reason: "result_snapshot_unavailable",
    });
    return fail(input, guard, {
      message: completionDecision.message!,
      before,
      baseline,
      signals: { code: completionDecision.errorCode! },
    });
  }

  /**
   * ⚠️ THE RUN'S TOTAL, NOT THIS INVOCATION'S. `guard.prior*` was seeded ONCE
   * from the claimed row and extended only by work whose usage was not yet
   * persisted (the inline continuation). Adding this invocation's attempts to it
   * reports every provider call the run ever made, without re-reading the row
   * and counting this write twice.
   *
   * ⚠️ COST IS COMBINED FROM THE ROW'S PERSISTED TOTAL, NOT FROM THE RETAINED
   * ATTEMPT LIST. `provider_attempts` keeps only the newest 60 records, so a
   * total derived from it silently loses earlier spend — and can even report a
   * truncated total as known. An earlier unreported cost keeps this run's total
   * unknown, never zero.
   */
  const usage = addUsage(guard.priorUsage, result.usage);
  const attempts = [...guard.priorAttempts, ...result.attempts];
  const cost = overrideCost ?? combineReportedCost(guard.priorCost, result.attempts);

  /**
   * ⚠️ THE RESTORE TARGET IS THE BASELINE — the state BEFORE the run. A user
   * who clicks "Restore Code" wants the code they had, not the code the agent
   * just produced.
   */
  await persistRunProviderCost(input, guard, usage, cost);

  // Publish the terminal activity BEFORE the fenced finishRun: migration 89
  // checks the live lease and refuses new events once finished_at is set.
  const completionLocale = await readRunLocale(input.runId);
  await publishActivity(
    {
      runId: input.runId,
      conversationId: completionLocale.ok ? completionLocale.data.conversationId : null,
      projectId: input.projectId,
      locale: completionLocale.ok ? completionLocale.data.locale : "en",
      target: projectType === "android" ? "android_app"
        : generationMode === "3d" ? "immersive_3d_web" : "standard_web",
      requestId: guard.traceId ?? input.runId,
      guard: {
        leaseToken: guard.leaseToken,
        claimedAt: guard.claimedAt,
        leaseSeconds: WORKER_LEASE_SECONDS,
      },
    },
    {
      type: "execution_completed",
      stage: "completion",
      status: "completed",
      messageKey: "execution_completed",
      safeDetails: { filesWritten },
      eventName: "generation.completed",
      durationMs: elapsedMs(completionStartedAt, Date.now()),
      metadata: { filesWritten },
    },
  );

  const finished = await finishRun(
    input.runId,
    "done",
    undefined,
    {
      ...metadataPatch(usage, attempts, null),
      stage: "completed",
      filesWritten,
      providerRequestId: latestProviderRequestId ?? lastProviderRequestId(attempts),
      reportedCostUsd: cost.costUsd,
      costKnown: cost.known,
      ...guardPatch(guard),
    },
    guard.client,
  );

  if (!finished) {
    /**
     * ⚠️ THE TERMINAL EVENT CANNOT BE MOVED AFTER THIS WRITE. Migration 89
     * raises `RUN_FINISHED` for any event appended once `finished_at` is set, so
     * the completion activity MUST be published while the run is still live.
     * That ordering is a database invariant, not an oversight.
     *
     * What is fixed here is the report: a lost fence must never be described as
     * a bare "skipped". The authoritative run row decides what actually
     * happened, so the caller reports that instead of implying success.
     */
    const latest = await getRun(input.projectId, input.runId, guard.client);
    if (!isStoreFailure(latest) && latest.data) {
      const current = latest.data;
      if (current.cancellation_requested_at || current.stage === "cancelled") {
        return { status: "cancelled", runId: input.runId };
      }
      if (current.stage === "failed" || current.error_code) {
        return {
          status: "failed",
          runId: input.runId,
          errorClass: String(current.error_code ?? "GENERATION_FAILED"),
        };
      }
      if (current.finished_at) {
        return { status: "skipped", runId: input.runId, reason: "already_finished" };
      }
    }
    // A cancellation, a recovery, or a newer attempt finalized the run first.
    return { status: "skipped", runId: input.runId, reason: "finish_not_applied" };
  }

  emitStageSample(input, guard, "completion", completionStartedAt, temperature);
  emitUsageSummary(input, guard, usage, cost, attempts);

  await reconcileWorkflowOutcome(input, guard);

  /**
   * ⚠️ CREDIT SIDE EFFECTS FOLLOW THE TERMINAL RUN WRITE, NEVER PRECEDE IT.
   * Only the invocation that won the fenced completion may consume the hold.
   * A failure here is reported and repaired by the durable worker sweep or the
   * owner's next balance read; the run itself stays completed.
   */
  await settleRunCredits({
    runId: input.runId,
    projectId: input.projectId,
    traceId: guard.traceId,
    client: guard.client,
  });
  await recordRunUsage({
    runId: input.runId,
    projectId: input.projectId,
    traceId: guard.traceId,
    client: guard.client,
  });

  await insertMessage(
    input.projectId,
    "agent",
    result.message,
    "finished",
    changed ? baseline?.id ?? null : null,
    guard.client,
  );

  if (projectType === "android" && changed) {
    await insertMessage(
      input.projectId,
      "agent",
      "The Kotlin/Compose source is saved. This run did not build an APK or AAB; an isolated Android debug build can be requested from the workspace only when it is enabled for this project. Release signing, store publishing and Android hosting are not implemented.",
      "regular",
      null,
      guard.client,
    );
  }

  emitGenerationEvent("generation.completed", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    workerId: guard.workerId,
    attempt: guard.jobAttempt,
    durationMs: Date.now() - guard.startedAtMs,
    filesWritten,
    checkpoints: result.batches,
    model: result.model?.id,
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    costUsd: cost.costUsd,
    costKnown: cost.known,
    generationMode,
    strategy: strategyMetadata,
  });

  if (projectType === "website" && !expoWeb) {
    /**
     * ⚠️ NOTHING TO VERIFY WHEN NOTHING THE USER OWNS CHANGED. The work log is
     * server-authored and differs on every run, so it is excluded: a run whose
     * only source change is that log would otherwise pay for a sandbox build of
     * the same application again. A change to any real file still verifies.
     */
    if (
      canHandOffVerification({
        worker: Boolean(input.worker),
        state: observedState,
        resultSnapshot,
      })
    ) {
      await handOffVerification(input, guard, resultSnapshot);
    } else {
      emitVerificationEvent("verification.enqueue_skipped", {
        traceId: guard.traceId,
        runId: input.runId,
        projectId: input.projectId,
        reason: observedState === "source_unchanged" ? "source_unchanged" : "snapshot_unavailable",
      });
    }
  }

  return { status: "completed", runId: input.runId };
}

/**
 * ═══ FIRST PAINT BEFORE THE FIRST FILE ══════════════════════════════════════
 *
 * A real build takes minutes. Until now the workspace showed a spinner for all of
 * it, so a user had no evidence that anything was happening — and no way to tell a
 * slow build from a dead one.
 *
 * As soon as the plan is durable, this writes a skeleton document built from the
 * plan itself: the site's real sections and headings, in the real order, in a
 * neutral shell. It is replaced by the derived preview when generation finishes.
 *
 * ⚠️ IT IS LABELLED. The document says it is a structural preview, because a
 * skeleton presented as a finished site would be a lie about what was built.
 *
 * ⚠️ IT NEVER FAILS THE RUN. It is a view of progress, not progress.
 */
function skeletonPreviewDocument(manifest: AgentManifest): string {
  /**
   * The plan's own file names are the only structure available before any file
   * exists. They are turned into readable section labels, never into invented
   * marketing copy.
   */
  const sections = manifest.files
    .map((entry) => entry.path)
    .filter((path) => path.startsWith("app/") && path.endsWith("/page.tsx"))
    .map((path) => path.replace(/^app\//, "").replace(/\/page\.tsx$/, "").replace(/^page\.tsx$/, "home"))
    .filter((label) => label.length > 0)
    .slice(0, 8);

  const blocks = (sections.length > 0 ? sections : ["home"])
    .map(
      (label) => `
    <section class="block">
      <div class="bar w-40"></div>
      <div class="bar w-80 tall"></div>
      <div class="bar w-64"></div>
      <div class="row">
        <div class="card"></div>
        <div class="card"></div>
        <div class="card"></div>
      </div>
      <div class="label">${escapeHtml(label)}</div>
    </section>`,
    )
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Building your site</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; font-family: ui-sans-serif, system-ui, sans-serif; background: #fff; color: #16161a; }
  .banner { padding: 0.75rem 1.25rem; background: #f2f2f4; border-bottom: 1px solid #e5e5e8; font-size: 0.8125rem; color: #6b6b73; }
  .wrap { max-width: 72rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; }
  .block { padding: 2rem 0; border-bottom: 1px solid #f0f0f2; }
  .bar { height: 0.75rem; border-radius: 0.375rem; background: #ececef; margin-bottom: 0.75rem; }
  .bar.tall { height: 2rem; }
  .w-40 { width: 40%; } .w-64 { width: 64%; } .w-80 { width: 80%; }
  .row { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1rem; margin-top: 1.5rem; }
  .card { height: 7rem; border-radius: 0.5rem; background: #f7f7f8; border: 1px solid #ececef; }
  .label { margin-top: 1rem; font-size: 0.75rem; letter-spacing: 0.08em; text-transform: uppercase; color: #a0a0a8; }
  @media (max-width: 640px) { .row { grid-template-columns: 1fr; } }
</style>
</head>
<body>
<div class="banner">Structural preview — Mavly is writing the files for this site. This is the plan's layout, not the finished design.</div>
<div class="wrap">${blocks}
</div>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Hand the completed source to the durable verification queue.
 *
 * ⚠️ ONLY THE SNAPSHOT THIS RUN STORED MAY BE VERIFIED. The pre-run baseline is
 * a valid immutable snapshot of the PREVIOUS source; verifying it would label
 * another state's build result as this run's outcome. A changed run whose result
 * snapshot could not be stored therefore skips verification with a visible
 * reason instead of falling back.
 *
 * ⚠️ ONLY THE WORKER HAND-OFF EXISTS. Inline runs have no durable worker to
 * advance a verification, so enqueueing one would leave a row that never runs.
 */
async function handOffVerification(
  input: RunAgentInput,
  guard: RunGuard,
  snapshot: SnapshotSummary | null,
): Promise<void> {
  const decision = verificationHandoffDecision({
    worker: Boolean(input.worker),
    resultSnapshotId: snapshot?.id ?? null,
  });

  if (decision.handoff === false) {
    emitVerificationEvent("verification.enqueue_skipped", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      reason: decision.reason,
    });
    return;
  }

  if (!snapshot) return;

  /**
   * A verification failure of any kind is reported as an event and never
   * changes the run's completed status.
   */
  await maybeEnqueueVerification({
    client: input.worker.client,
    projectId: input.projectId,
    runId: input.runId,
    snapshotId: snapshot.id,
    sourceHash: snapshot.sourceHash,
    traceId: guard.traceId,
  });
}

/**
 * The attempt failed. The worker classifies it, schedules a bounded retry when
 * that can plausibly help, and otherwise writes one terminal failure. The
 * inline path keeps its existing terminal behaviour.
 */
async function fail(
  input: RunAgentInput,
  guard: RunGuard,
  options: FailInput,
): Promise<RunAgentOutcome> {
  const { message, before, baseline, failure, signals, truncatedPaths } = options;

  const latest = await getRun(input.projectId, input.runId, guard.client);
  if (isStoreFailure(latest)) {
    // Write nothing: we cannot prove we still own the row. If this worker dies,
    // expired-lease recovery advances the job without deleting it.
    emitGenerationEvent("generation.worker_error", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      reason: "finalize_unavailable",
    });
    return { status: "skipped", runId: input.runId, reason: "finalize_unavailable" };
  }

  const current = latest.data;
  if (!current) return { status: "skipped", runId: input.runId, reason: "run_missing" };
  if (current.stage === "cancelled" || current.cancellation_requested_at) {
    return { status: "cancelled", runId: input.runId };
  }
  if (current.finished_at) {
    return { status: "skipped", runId: input.runId, reason: "already_finished" };
  }
  if (guard.leaseToken && current.lease_token !== guard.leaseToken) {
    return { status: "skipped", runId: input.runId, reason: "lease_lost" };
  }
  if (!guard.leaseToken && guard.claimedAt && current.claimed_at !== guard.claimedAt) {
    return { status: "skipped", runId: input.runId, reason: "superseded" };
  }

  const classification = classifyGenerationFailure({
    code: failure?.code,
    attemptErrorCode: signals?.attemptErrorCode ?? lastAttemptErrorCode(failure?.attempts),
    message,
    retryAfterSeconds:
      signals?.retryAfterSeconds ?? lastAttemptRetryAfterSeconds(failure?.attempts),
    /**
     * ⚠️ WHAT MAKES A TRUNCATION WORTH RETRYING. Verified checkpoints must be
     * skippable AND more than one planned path must remain; a lone oversized
     * file has already exhausted the agent's narrower split/compact attempts.
     */
    hasRecoverableProgress: hasRecoverableTruncationProgress(
      failure?.partial.completedPaths ?? [],
      parseManifest(current.generation_manifest)?.files.map((file) => file.path) ?? [],
      {
        hasPartialCheckpoint:
          !!generationCheckpointParts(current.generation_manifest).partialResponse ||
          (truncatedPaths?.length ?? 0) > 0,
      },
    ),
  });

  /**
   * ⚠️ TWO AUDIENCES, TWO STRINGS. `classification.summary` stays the technical,
   * bounded, redacted text persisted on the run and emitted in structured logs.
   * The chat message is the user-facing sentence: a raw provider body such as
   * "OpenRouter request failed (401): User not found." is not actionable and
   * reads as if the user's own account were missing.
   */
  const userMessage = userFacingGenerationError(classification, message);

  /**
   * ⚠️ CUMULATIVE, AND COMPUTED ONCE. `guard.prior*` is what the run had before
   * this invocation; `failure` is what THIS invocation spent. The sum is what
   * the terminal write and the retry hand-off must carry. It is derived here
   * instead of re-reading the row so a repeated finalization cannot count the
   * same provider calls twice.
   */
  const usage = options.usageOverride
    ? addUsage(guard.priorUsage, options.usageOverride)
    : failure
      ? addUsage(guard.priorUsage, failure.usage)
      : guard.priorUsage;
  const attempts = failure
    ? [...guard.priorAttempts, ...failure.attempts]
    : [...guard.priorAttempts];
  /**
   * The same rule as completion: the row's persisted cost is the base, this
   * invocation's attempts are added once. A failed run reports what it actually
   * spent, or unknown when the provider never reported a price.
   */
  const cost =
    options.costOverride ?? combineReportedCost(guard.priorCost, failure?.attempts ?? []);

  if (classification.errorClass === "cancelled") {
    return { status: "cancelled", runId: input.runId };
  }
  if (classification.errorClass === "lease_lost") {
    return { status: "skipped", runId: input.runId, reason: "lease_lost" };
  }

  /**
   * ── Inline: ONE bounded continuation, no scheduler ────────────────────────
   *
   * The inline `after()` path has no queue to wait on and no lease to renew, so
   * a retry must happen immediately inside the same wall-clock budget. Only the
   * classes that are expected to behave differently on an immediate retry are
   * eligible (timeout, transient, truncation — where checkpoints narrow the
   * work). Rate limits need a wait and persistence failures need a healthy
   * store; both stay terminal here and remain resumable by the user or worker.
   *
   * ⚠️ NOTHING IS WRITTEN BEFORE THIS RETURN. No error message, no terminal
   * state and no "partial source of a failed run" snapshot: the run has not
   * failed yet, it is about to continue.
   */
  if (
    !options.terminal &&
    !guard.leaseToken &&
    classification.retryable &&
    isInlineRecoverable(classification.errorClass) &&
    guard.recoveryAttempts < MAX_INLINE_RECOVERY_ATTEMPTS &&
    remainingRunMs(guard.budget, Date.now()) >= MIN_INLINE_RECOVERY_WINDOW_MS
  ) {
    console.warn(
      `[mavly] agent run ${input.runId} will continue once inline (${classification.errorClass}).`,
    );
    emitGenerationEvent("generation.retry_scheduled", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      attempt: guard.recoveryAttempts + 1,
      maxAttempts: MAX_INLINE_RECOVERY_ATTEMPTS,
      errorClass: classification.errorClass,
      reason: "inline_recovery",
      retryAfterSeconds: 0,
    });
    return {
      status: "retry",
      runId: input.runId,
      errorClass: classification.errorClass,
      retryAfterSeconds: 0,
      /** The loop carries this into the continuation; it is not persisted yet. */
      usage,
      attempts,
    };
  }

  /**
   * ⚠️ AN INLINE RUN THAT CANNOT FINISH IS NOT AUTOMATICALLY A FAILED RUN.
   *
   * This is the last point before a terminal write, and it is reached only when
   * the inline path has no continuation left to make (no window, or its single
   * continuation already used). If this deployment's durable worker is configured
   * for this project, the run is handed over instead: `retry_wait`, manifest and
   * verified checkpoints intact, so the worker resumes the REMAINING paths. That
   * is the whole reason the queue exists, and it is why the budget constants do
   * not have to be inflated to fake a larger inline window.
   */
  const handedOff = options.terminal
    ? null
    : await maybeHandoffToWorker(
        input,
        guard,
        classification,
        usage,
        cost,
        attempts,
      );
  if (handedOff) return handedOff;

  console.error(
    `[mavly] agent run ${input.runId} failed (${classification.errorClass}):`,
    classification.summary,
  );

  let restoreTarget: string | null = null;
  if (before) {
    const after = await readCurrentFiles(input.projectId, guard.client);
    const diff = diffSource(before, after);
    if (!diff.unchanged) {
      await captureResult(
        input,
        guard.client,
        after,
        diffPaths(diff),
        "The partial source of a failed run",
        guard.traceId,
      );
      restoreTarget = baseline?.id ?? null;
    }
  }

  // ── Worker: bounded retry, then dead letter ───────────────────────────────
  if (
    !options.terminal &&
    guard.leaseToken &&
    guard.client &&
    classification.retryable &&
    guard.jobAttempt < guard.maxAttempts
  ) {
    const retryAfterSeconds = retryDelaySeconds(guard.jobAttempt);
    /**
     * ⚠️ PERSIST BEFORE THE RETRY IS SCHEDULED. A worker retry is a NEW
     * invocation with a NEW guard, so usage held only in memory would be lost.
     * These are absolute cumulative counters — the next claim seeds from this
     * row — and the attempt records ride along so the eventual cost is still
     * derived from real provider numbers instead of an estimate. A failed write
     * means the lease is no longer ours: do not schedule, let lease recovery
     * advance the job.
     */
    const usagePersisted = await heartbeatRun(
      input.runId,
      {
        attemptCount: usage.attempts,
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
        totalTokens: usage.totalTokens,
        reasoningTokens: usage.reasoningTokens,
        providerAttempts: attempts,
        /**
         * ⚠️ THE COST TRAVELS WITH THE COUNTERS. The next claim only sees the row,
         * and the attempt list is bounded, so persisting the cumulative reported
         * cost here is what keeps the run's total (and its known/unknown state)
         * intact across a durable retry.
         */
        reportedCostUsd: cost.costUsd,
        costKnown: cost.known,
        expectedLeaseToken: guard.leaseToken,
        leaseSeconds: WORKER_LEASE_SECONDS,
      },
      guard.client,
    );
    if (!usagePersisted) {
      emitGenerationEvent("generation.worker_error", {
        traceId: guard.traceId,
        runId: input.runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        reason: "retry_state_persist_failed",
      });
      return { status: "skipped", runId: input.runId, reason: "retry_state_persist_failed" };
    }

    const scheduled = await scheduleGenerationRetry(guard.client, {
      runId: input.runId,
      leaseToken: guard.leaseToken,
      errorClass: classification.errorClass,
      errorSummary: classification.summary,
      retryAfterSeconds,
    });

    if (isStoreFailure(scheduled)) {
      // The lease is still ours and the run remains unfinished; the next
      // recovery pass or the scheduler can retry it. Never claim a retry here.
      emitGenerationEvent("generation.worker_error", {
        traceId: guard.traceId,
        runId: input.runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        reason: "retry_schedule_failed",
      });
      return { status: "skipped", runId: input.runId, reason: "retry_schedule_failed" };
    }

    if (scheduled.data.status === "retry") {
      emitGenerationEvent("generation.retry_scheduled", {
        traceId: guard.traceId,
        runId: input.runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        attempt: scheduled.data.attempt,
        maxAttempts: guard.maxAttempts,
        errorClass: classification.errorClass,
        retryAfterSeconds: scheduled.data.retryAfterSeconds,
      });
      return {
        status: "retry",
        runId: input.runId,
        errorClass: classification.errorClass,
        retryAfterSeconds: scheduled.data.retryAfterSeconds,
      };
    }

    if (scheduled.data.status === "dead_letter") {
      await reconcileWorkflowOutcome(input, guard);
      const note =
        guard.jobAttempt >= guard.maxAttempts
          ? ` The generation stopped after ${guard.jobAttempt} attempt(s). You can resume this run from the workspace.`
          : "";
      await insertMessage(
        input.projectId,
        "agent",
        `${userMessage}${note}`,
        "error",
        restoreTarget,
        guard.client,
      );
      emitGenerationEvent("generation.dead_letter", {
        traceId: guard.traceId,
        runId: input.runId,
        projectId: input.projectId,
        workerId: guard.workerId,
        attempt: guard.jobAttempt,
        maxAttempts: guard.maxAttempts,
        errorClass: classification.errorClass,
        reason: failure?.code ?? null,
      });
      emitUsageSummary(input, guard, usage, cost, attempts);
      await persistRunProviderCost(input, guard, usage, cost);
      return {
        status: "dead_letter",
        runId: input.runId,
        errorClass: classification.errorClass,
      };
    }

    return { status: "skipped", runId: input.runId, reason: "lease_lost" };
  }

  /**
   * A retryable failure with no attempt budget left is the real dead-letter
   * path; `schedule_generation_retry` only sees that branch if the guard's
   * attempt count is stale. Record the timestamp so recovery queries and
   * operator alerts agree.
   */
  const exhausted =
    !!guard.leaseToken &&
    classification.retryable &&
    guard.jobAttempt >= guard.maxAttempts;

  // ── Terminal failure ──────────────────────────────────────────────────────
  /**
   * The aggregate is reported ONCE, at the terminal failure write — not on a
   * scheduled retry, which is not the end of the run.
   */
  emitUsageSummary(input, guard, usage, cost, attempts);
  await persistRunProviderCost(input, guard, usage, cost);
  // Publish the terminal failure activity BEFORE the fenced finishRun: migration
  // 89 refuses new events once finished_at is set. The target must reflect the
  // project type, not only the generation mode, and `fail` is a top-level
  // function, so the type is read from the owned project row. A row that cannot
  // be read is reported and the activity is skipped: a guessed target would
  // label an Android failure as a website one.
  const failureProject = await getProject(input.userId, input.projectId, guard.client);
  const failureProjectType: AgentProjectType | null =
    isStoreFailure(failureProject) || !failureProject.data
      ? null
      : failureProject.data.project_type === "android"
        ? "android"
        : "website";
  const failureLocale = await readRunLocale(input.runId);
  if (!failureProjectType) {
    emitGenerationEvent("generation.agent_activity_unavailable", {
      runId: input.runId,
      projectId: input.projectId,
      stage: "completion",
      status: "project_type_unavailable",
    });
  } else {
    const failureTarget: "standard_web" | "immersive_3d_web" | "android_app" =
      failureProjectType === "android"
        ? "android_app"
        : generationCheckpointParts(current.generation_manifest).generationMode === "3d"
          ? "immersive_3d_web"
          : "standard_web";
    await publishActivity(
      {
        runId: input.runId,
        conversationId: failureLocale.ok ? failureLocale.data.conversationId : null,
        projectId: input.projectId,
        locale: failureLocale.ok ? failureLocale.data.locale : "en",
        target: failureTarget,
        requestId: guard.traceId ?? current.trace_id ?? null,
        guard: {
          leaseToken: guard.leaseToken,
          claimedAt: guard.claimedAt,
          leaseSeconds: WORKER_LEASE_SECONDS,
        },
      },
      {
        type: exhausted ? "execution_blocked" : "execution_failed",
        stage: "completion",
        status: exhausted ? "blocked" : "failed",
        messageKey: exhausted ? "execution_blocked" : "execution_failed",
        messageParams: { reason: classification.errorClass },
        // The compact operator log drops messageParams. Carry the machine-readable
        // reason in safeDetails too, so a `stage: completion / status: blocked`
        // line can be correlated with the exact failure class.
        safeDetails: {
          errorClass: classification.errorClass,
          retryable: classification.retryable,
          attempt: guard.jobAttempt,
          maxAttempts: guard.maxAttempts,
        },
        eventName: exhausted ? "generation.blocked" : "generation.failed",
        errorCode: failure?.code ?? classification.errorClass,
        durationMs: elapsedMs(Date.parse(current.started_at), Date.now()),
        metadata: {
          errorClass: classification.errorClass,
          retryable: classification.retryable,
          attempt: guard.jobAttempt,
          maxAttempts: guard.maxAttempts,
        },
      },
    );
  }

  const finished = await finishRun(
    input.runId,
    "error",
    userMessage,
    {
      /**
       * ⚠️ EVERY TERMINAL FAILURE CARRIES THE PROVIDER ATTEMPTS IT ACTUALLY MADE.
       * Gating this on `failure` silently dropped the attempt records and usage
       * of a run that failed after real provider calls (a checkpoint or
       * persistence failure), which then looked like a free run.
       */
      ...(attempts.length > 0
        ? metadataPatch(usage, attempts, failure?.code ?? null)
        : { stage: "failed" as const }),
      stage: "failed",
      errorClass: classification.errorClass,
      errorSummary: classification.summary,
      reportedCostUsd: cost.costUsd,
      costKnown: cost.known,
      ...(exhausted ? { deadLetter: true } : {}),
      ...guardPatch(guard),
    },
    guard.client,
  );

  if (!finished) {
    return { status: "skipped", runId: input.runId, reason: "finish_not_applied" };
  }

  await reconcileWorkflowOutcome(input, guard);

  /**
   * ⚠️ A TERMINAL FAILURE RELEASES ITS HOLD. The RPC re-reads the run row and
   * refuses anything that is not genuinely terminal and unsuccessful, so this
   * call cannot un-charge a completed run.
   */
  await releaseRunCredits({
    runId: input.runId,
    projectId: input.projectId,
    traceId: guard.traceId,
    client: guard.client,
    reason: `Run failed before completion (${classification.errorClass})`,
  });
  await recordRunUsage({
    runId: input.runId,
    projectId: input.projectId,
    traceId: guard.traceId,
    client: guard.client,
  });

  await insertMessage(
    input.projectId,
    "agent",
    userMessage,
    "error",
    restoreTarget,
    guard.client,
  );
  await touchProject(input.userId, input.projectId, guard.client);

  emitGenerationEvent("generation.failed", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    workerId: guard.workerId,
    attempt: guard.jobAttempt,
    maxAttempts: guard.maxAttempts,
    errorClass: classification.errorClass,
    reason: failure?.code ?? null,
    durationMs: Date.now() - guard.startedAtMs,
    filesWritten: writtenCount(before, failure),
    costUsd: cost.costUsd,
    costKnown: cost.known,
    generationMode: generationCheckpointParts(current.generation_manifest).generationMode,
  });

  if (exhausted) {
    emitGenerationEvent("generation.dead_letter", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      workerId: guard.workerId,
      attempt: guard.jobAttempt,
      maxAttempts: guard.maxAttempts,
      errorClass: classification.errorClass,
    });
  }

  return { status: "failed", runId: input.runId, errorClass: classification.errorClass };
}

/**
 * Move a live inline run onto the durable worker queue when, and only when, that
 * is safe and useful. Returns the run outcome when the hand-off happened, and
 * `null` when the caller must continue with its normal terminal handling.
 *
 * ⚠️ THE PRECONDITIONS ARE THE SAFETY PROPERTY, NOT POLITENESS:
 *
 *   · inline only — a worker attempt already owns the queue;
 *   · retryable only — a rejected/unsafe/content-filtered generation is not a
 *     scheduling problem, so the worker would reproduce the same failure;
 *   · `dispatchModeForProject` says `worker` — local development and previews
 *     stay inline, so handing off from those runtimes would park a run on a
 *     queue they do not drain;
 *   · the RPC itself re-verifies ownership, the exact `claimed_at` fence, the
 *     persisted manifest and at least one verified checkpoint.
 *
 * Every refusal falls through to the existing terminal behaviour, so a deployment
 * without migration 36, or a run with nothing checkpointed, fails exactly as it
 * did before.
 */
async function maybeHandoffToWorker(
  input: RunAgentInput,
  guard: RunGuard,
  classification: FailureClassification,
  usage: AgentUsageTotals,
  cost: ReportedCost,
  attempts: readonly AgentProviderAttempt[],
): Promise<RunAgentOutcome | null> {
  const workerConfig = generationWorkerConfig();
  const decision = handoffDecision({
    leaseToken: guard.leaseToken,
    claimedAt: guard.claimedAt,
    retryable: classification.retryable,
    workerDispatchSelected: dispatchModeForProject(input.projectId, workerConfig) === "worker",
  });
  /** A refusal is the normal inline terminal path; the caller keeps failing honestly. */
  if (!decision.handoff || !guard.claimedAt) return null;

  /**
   * ⚠️ PERSIST THE SPEND BEFORE THE QUEUE MOVE. A worker retry is a NEW
   * invocation whose guard is seeded from the row; usage held only in this
   * process would disappear from the run's totals and its reported cost. This
   * write is also the last proof that this invocation still holds the claim —
   * after the hand-off `claimed_at` is cleared on purpose.
   */
  /**
   * ⚠️ AND SO DOES THE REPORTED COST. The heartbeat below uses the OWNER client,
   * whose UPDATE grant excludes the worker-only cost columns, and the attempt
   * list is bounded to 60 records — so without this write the inline spend
   * would be absent from the run's total for every later worker attempt. This is
   * the last moment the inline claim fence still exists.
   */
  await persistRunProviderCost(input, guard, usage, cost);

  const usagePersisted = await heartbeatRun(
    input.runId,
    {
      attemptCount: usage.attempts,
      promptTokens: usage.promptTokens,
      completionTokens: usage.completionTokens,
      totalTokens: usage.totalTokens,
      reasoningTokens: usage.reasoningTokens,
      providerAttempts: attempts,
      providerRequestId: lastProviderRequestId(attempts),
      expectedClaimedAt: guard.claimedAt,
    },
    guard.client,
  );
  if (!usagePersisted) {
    emitGenerationEvent("generation.handoff_skipped", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      reason: "usage_persist_failed",
      dispatchMode: "inline",
    });
    return null;
  }

  const handed = await handoffRunToWorker({
    projectId: input.projectId,
    runId: input.runId,
    claimedAt: guard.claimedAt,
  });

  if (!handed.ok) {
    emitGenerationEvent("generation.handoff_skipped", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      reason: (handed as { ok: false; code?: string }).code === "MIGRATION_REQUIRED" ? "migration_required" : "handoff_unavailable",
      dispatchMode: "inline",
    });
    return null;
  }

  if (handed.data.status === "handed_off") {
    emitGenerationEvent("generation.handoff_scheduled", {
      traceId: guard.traceId,
      runId: input.runId,
      projectId: input.projectId,
      attempt: guard.jobAttempt,
      checkpoints: handed.data.checkpoints,
      errorClass: classification.errorClass,
      dispatchMode: "worker",
      reason: "inline_deadline_handoff",
    });
    return { status: "skipped", runId: input.runId, reason: "handed_off_to_worker" };
  }

  emitGenerationEvent("generation.handoff_skipped", {
    traceId: guard.traceId,
    runId: input.runId,
    projectId: input.projectId,
    reason: handed.data.status,
    dispatchMode: "inline",
  });
  return null;
}

function guardPatch(guard: RunGuard): Partial<RunFinishPatch> {
  if (guard.leaseToken) return { expectedLeaseToken: guard.leaseToken };
  if (guard.claimedAt) return { expectedClaimedAt: guard.claimedAt };
  return {};
}

function metadataPatch(
  usage: AgentUsageTotals,
  attempts: readonly AgentProviderAttempt[],
  errorCode: string | null,
): RunFinishPatch {
  const last =
    [...attempts].reverse().find((attempt) => !!attempt.providerRequestId) ??
    attempts[attempts.length - 1] ??
    null;

  return {
    errorCode,
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    reasoningTokens: usage.reasoningTokens,
    attemptCount: usage.attempts,
    providerAttempts: attempts,
    providerRequestId: last?.providerRequestId ?? null,
    modelUsed: last?.model ?? null,
    finishReason: last?.finishReason ?? null,
    retryAfterSeconds:
      last?.retryAfterMs !== null && last?.retryAfterMs !== undefined
        ? Math.ceil(last.retryAfterMs / 1_000)
        : null,
  };
}

function lastProviderRequestId(attempts: readonly AgentProviderAttempt[]): string | null {
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const id = attempts[index]?.providerRequestId;
    if (id) return id;
  }
  return null;
}

function lastAttemptErrorCode(
  attempts: readonly AgentProviderAttempt[] | undefined,
): string | null {
  if (!attempts || attempts.length === 0) return null;
  for (let index = attempts.length - 1; index >= 0; index -= 1) {
    const code = attempts[index]?.errorCode;
    if (code) return code;
  }
  return null;
}

function lastAttemptRetryAfterSeconds(
  attempts: readonly AgentProviderAttempt[] | undefined,
): number | null {
  if (!attempts || attempts.length === 0) return null;
  const retryAfterMs = attempts[attempts.length - 1]?.retryAfterMs;
  return typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs)
    ? Math.max(0, Math.ceil(retryAfterMs / 1_000))
    : null;
}

function writtenCount(
  before: readonly SnapshotFile[] | undefined,
  failure: AgentGenerationFailure | undefined,
): number {
  // The run row already holds the durable checkpoint count; this event field is
  // informational only. Completed paths are the only verified count available
  // without another read.
  if (before && failure) return failure.partial.completedPaths.length;
  return 0;
}

/** The project's files right now. A read failure is an empty list, not a crash. */
async function readCurrentFiles(
  projectId: string,
  client: SupabaseClient | null,
): Promise<SnapshotFile[]> {
  const current = await listFiles(projectId, client);
  if (isStoreFailure(current)) return [];
  return current.data.map((file) => ({ path: file.path, content: file.content }));
}

/**
 * Capture the state this run started from, unless this run already has one.
 *
 * ⚠️ A FAILED SNAPSHOT IS REPORTED IN THE CHAT. The run is not abandoned — the
 * work would be lost — but the user is told, in the conversation, that this
 * particular change cannot be undone from here.
 */
async function ensureBaseline(
  input: RunAgentInput,
  files: readonly SnapshotFile[],
  client: SupabaseClient | null,
  traceId: string | null,
): Promise<SnapshotSummary | null> {
  const existing = await listSnapshots(input.projectId, { limit: 200 }, client);
  if (!isSnapshotFailure(existing)) {
    const baseline = existing.data.find(
      (snapshot) => snapshot.runId === input.runId && snapshot.kind === "baseline",
    );
    if (baseline) return baseline;
  }

  const snapshot = await createSnapshot(
    {
      userId: input.userId,
      projectId: input.projectId,
      kind: "baseline",
      description: `Before this run: ${input.prompt.slice(0, 200)}`,
      files,
      runId: input.runId,
    },
    client,
  );

  if (isSnapshotFailure(snapshot)) {
    emitGenerationEvent("generation.finalization_failed", {
      traceId,
      runId: input.runId,
      projectId: input.projectId,
      stage: "baseline_snapshot",
      reason: snapshot.code,
    });
    await insertMessage(
      input.projectId,
      "agent",
      "Warning: we could not save a recovery point for this run, so this change cannot be undone from the chat.",
      "error",
      null,
      client,
    );
    return null;
  }
  return snapshot.data;
}

/** Capture a source state as a recovery point. */
async function captureResult(
  input: RunAgentInput,
  client: SupabaseClient | null,
  files: readonly SnapshotFile[],
  changedPaths: readonly string[],
  description: string,
  traceId: string | null,
): Promise<SnapshotSummary | null> {
  const snapshot = await createSnapshot(
    {
      userId: input.userId,
      projectId: input.projectId,
      kind: "result",
      description,
      files,
      changedPaths,
      runId: input.runId,
    },
    client,
  );

  if (isSnapshotFailure(snapshot)) {
    emitGenerationEvent("generation.finalization_failed", {
      traceId,
      runId: input.runId,
      projectId: input.projectId,
      stage: "result_snapshot",
      reason: snapshot.code,
    });
    console.error("[mavly] result snapshot failed:", snapshot.error);
    return null;
  }
  return snapshot.data;
}

function parseManifest(value: unknown): AgentManifest | null {
  const manifest = generationCheckpointParts(value).manifest;
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return null;
  const record = manifest as Record<string, unknown>;
  if (!Array.isArray(record.files) || record.files.length === 0) return null;

  const files: AgentManifest["files"] = [];
  for (const entry of record.files) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const file = entry as Record<string, unknown>;
    const path = sanitizeProjectPath(file.path);
    if (!path) return null;
    const estimated =
      typeof file.estimatedBytes === "number" && Number.isFinite(file.estimatedBytes)
        ? file.estimatedBytes
        : 8_000;
    files.push({ path, estimatedBytes: Math.max(0, Math.floor(estimated)) });
  }

  const deletedPaths: string[] = [];
  if (Array.isArray(record.deletedPaths)) {
    for (const raw of record.deletedPaths) {
      const path = sanitizeProjectPath(raw);
      if (path && !deletedPaths.includes(path)) deletedPaths.push(path);
    }
  }

  const rawBackendRequirement = record.backendRequirement;
  const backendRecord =
    rawBackendRequirement &&
    typeof rawBackendRequirement === "object" &&
    !Array.isArray(rawBackendRequirement)
      ? rawBackendRequirement as Record<string, unknown>
      : null;

  /**
   * ⚠️ THE IMAGE PLAN SURVIVES A RESUME. Without this, a resumed run would
   * silently lose its approved image plan and its pending placements would
   * never be retried. The array is re-validated, never trusted as stored.
   */
  const resumeImages = validateImagePlan({
    siteType: record.imageSiteType,
    images: record.images,
  });

  /**
   * A resumed run must keep the validated data model it was planned with;
   * otherwise the managed-backend stage would block a run that already has a
   * usable plan. It is re-validated, never trusted as stored.
   */
  const resumeModel = parseAppDataModel(record.dataModel);
  const resumeModelFields =
    backendRecord?.requiresDatabase === true && resumeModel.ok
      ? { dataModel: resumeModel.model }
      : backendRecord?.requiresDatabase === true
        ? { dataModelIssue: (resumeModel as { ok: false; error: string }).error }
        : {};

  return {
    message:
      typeof record.message === "string"
        ? record.message.slice(0, 8_000)
        : "Updated the project.",
    ...(resumeImages.ok && resumeImages.plan.images.length > 0
      ? {
          images: resumeImages.plan.images,
          imageSiteType: resumeImages.plan.siteType,
          /**
           * A resumed plan is still `imagesRequired: true` — the planner approved
           * it before the interruption. The explanation is server-authored (the
           * stored model reasoning is not replayed as a fresh decision), and the
           * durable authorization is re-recorded and consumed for this run.
           */
          imagesRequired: true as const,
          imageReasoning: "Resuming the image plan approved for this run.",
        }
      : {}),
    ...(typeof record.plan === "string" && record.plan.trim()
      ? { plan: record.plan.trim().slice(0, 2_000) }
      : {}),
    ...(backendRecord
      ? {
          backendRequirement: {
            requiresDatabase: backendRecord.requiresDatabase === true,
            reason:
              typeof backendRecord.reason === "string"
                ? backendRecord.reason.trim().slice(0, 240)
                : "",
          },
        }
      : {}),
    ...resumeModelFields,
    files,
    deletedPaths,
  };
}

function parsePlanningCheckpoint(value: unknown): AgentPlanningCheckpoint | null {
  const checkpoint = generationCheckpointParts(value).planningCheckpoint;
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) return null;
  const record = checkpoint as Record<string, unknown>;
  if (
    record.type !== "mavly_planning_checkpoint" ||
    record.version !== 1 ||
    record.nextAttempt !== "compact"
  ) {
    return null;
  }
  return {
    type: "mavly_planning_checkpoint",
    version: 1,
    nextAttempt: "compact",
  };
}
