/**
 * ═══ ONE WORKER TICK: RECOVER, CLAIM, EXECUTE, RENEW ═════════════════════════
 *
 * This module is the durable worker's orchestration boundary. It performs one
 * bounded unit of work per invocation:
 *
 *   1. PREFLIGHT  — Railway claim credential and schema marker 71 must be installed.
 *   2. RECOVER    — expired leases become bounded retries or dead letters.
 *   3. RECONCILE  — close retained workflow history from confirmed terminal runs.
 *   4. CLAIM      — one ready job, atomically, with `FOR UPDATE SKIP LOCKED`.
 *   5. VERIFY     — re-read the project and re-check its owner.
 *   6. EXECUTE    — `runAgent` with the lease token and service-role client.
 *   7. RENEW      — a timer keeps the lease alive during long provider calls.
 *
 * ⚠️ THE SERVICE-ROLE CLIENT IS CONFINED TO THIS MODULE AND THE SCHEDULED
 * WORKER. The worker re-verifies ownership itself; a claim answer is never
 * treated as proof. RLS is unchanged for every user-facing path.
 *
 * ⚠️ ONE JOB PER TICK. The existing admission cap (2 per user, 8 global
 * unfinished runs) is the concurrency control. A loop here would multiply the
 * work an invocation performs and make its execution budget unpredictable;
 * scheduler parallelism is the scale knob.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { runAgent } from "@/lib/mavly/run-agent";
import { checkOpenRouterModelAccess } from "@/lib/ai/provider-model-check";
import {
  openRouterCredentialFingerprint,
  railwayGenerationRuntimeId,
  recordEngineeringModelVerification,
} from "@/lib/ai/model-verification";
import {
  accountRestrictionSchemaVersion,
  claimWorkerJob,
  generationWorkerSchemaVersion,
  getProject,
  insertMessage,
  isStoreFailure,
  recoverExpiredGenerationLeases,
  recoverOrphanedQueuedRuns,
  renewWorkerLease,
  scheduleGenerationRetry,
  verifyWorkerClaimAuthorization,
} from "@/lib/mavly/store";
import {
  isWorkflowStoreFailure,
  reconcileTerminalWorkflows,
} from "@/lib/orchestration/store";
import { createSupabaseWorkerClient } from "@/lib/supabase/worker";
import { emitGenerationEvent, emitVerificationEvent } from "@/lib/observability/events";
import { maintainCreditsForWorker } from "@/lib/credits/service";
import type { CreditReconciliation } from "@/lib/credits/store";
import {
  recoveryBacklog,
  runRecoveryScanSafely,
  type RecoveryBacklog,
} from "./recovery-coordinator";
import { runVerificationTick } from "@/lib/sandbox/verification";
import { readVerificationQueueWait } from "@/lib/sandbox/store";
import { verificationSandboxConfig } from "@/lib/sandbox/config";
import {
  runAndroidBuildTick,
  type AndroidBuildTickSummary,
} from "@/lib/android/build-worker";
import { androidBuildConfig } from "@/lib/android/build-config";
import {
  LEASE_RENEW_INTERVAL_MS,
  ORPHANED_RUN_STALE_SECONDS,
  WORKER_LEASE_SECONDS,
} from "./leases";
import {
  isWorkerSchemaReady,
  parseClaimResult,
  verifyClaimedProject,
  type ClaimedGenerationJob,
} from "./verification";
import {
  BATCH_TIMEOUT_MS,
  MANIFEST_TIMEOUT_MS,
  PREVIEW_TIMEOUT_MS,
} from "@/lib/ai/agent";
import {
  checkPipelineFitsBudget,
  workerGenerationBudgetMs,
} from "@/lib/ai/budget";
import {
  generationWorkerConfig,
  type GenerationWorkerConfig,
} from "./worker-config";
import { planWorkerTurn } from "./scheduling";

/**
 * A verification turn that found no claimable row may hand the tick to the
 * generation claim (otherwise an unclaimable verification head would block
 * generation forever). That hand-off is only safe when the verification turn was
 * cheap: the generation pipeline has its own 240 s budget inside a 300 s route,
 * so a long verification turn must end the invocation instead.
 */
export const VERIFICATION_TURN_FALLTHROUGH_LIMIT_MS = 30_000;

export type WorkerTickStatus =
  | "completed"
  | "failed"
  | "retry"
  | "dead_letter"
  | "cancelled"
  | "skipped"
  | "empty"
  | "unavailable"
  | "error";

export interface WorkerTickResult {
  status: WorkerTickStatus;
  runId?: string;
  errorClass?: string;
  retryAfterSeconds?: number;
  reason?: string;
  recovered?: number;
  /** Present only when this tick advanced the verification queue instead. */
  verification?: WorkerVerificationSummary;
  /** Present only when the credit sweep ran (settled/released/backfilled). */
  credits?: CreditReconciliation;
  /** Present only when this tick advanced the Android build queue instead. */
  androidBuild?: AndroidBuildTickSummary;
  /**
   * The recovery backlog this tick observed. Counts only: it is a report, not an
   * action. Present whenever the bounded recovery scan completed.
   */
  recovery?: RecoveryBacklog;
}

export interface WorkerVerificationSummary {
  status: string;
  verificationId?: string;
  outcome?: string;
  reason?: string;
  recovered?: number;
  cleaned?: number;
}

export interface WorkerTickOptions {
  config?: GenerationWorkerConfig;
  /** Injectable for tests; production uses the service-role client. */
  client?: SupabaseClient | null;
}

export async function runGenerationWorkerOnce(
  options: WorkerTickOptions = {},
): Promise<WorkerTickResult> {
  const config = options.config ?? generationWorkerConfig();
  if (!config.ready) {
    emitGenerationEvent("generation.worker_unavailable", {
      workerId: config.workerId,
      reason: config.problems[0] ?? "misconfigured",
    });
    return { status: "unavailable", reason: "misconfigured" };
  }
  if (!config.railwayRuntime) {
    emitGenerationEvent("generation.worker_unavailable", {
      workerId: config.workerId,
      reason: "not_railway_runtime",
    });
    return { status: "unavailable", reason: "not_railway_runtime" };
  }
  if (!config.claimReady) {
    emitGenerationEvent("generation.worker_unavailable", {
      workerId: config.workerId,
      reason: "missing_worker_claim_secret",
    });
    return { status: "unavailable", reason: "missing_worker_claim_secret" };
  }

  const client = options.client ?? createSupabaseWorkerClient();
  if (!client) {
    emitGenerationEvent("generation.worker_unavailable", {
      workerId: config.workerId,
      reason: "missing_service_role",
    });
    return { status: "unavailable", reason: "missing_service_role" };
  }

  /**
   * ═══ THE PIPELINE MUST FIT THE BUDGET IT IS GIVEN ═════════════════════════
   *
   * The per-phase timeouts and the total generation budget live in different
   * modules and were never compared. They did not fit — one manifest call plus
   * one batch plus the dedicated preview batch already exceeded the whole budget,
   * and a real site needs several batches — so every run ended mid-way and was
   * then classified terminal.
   *
   * ⚠️ THIS IS A REPORT, NOT A REFUSAL. Refusing to work because a constant is
   * mis-sized would turn a degraded pipeline into a total outage. The event makes
   * the shortfall visible in logs and in the admin queue view, which is what was
   * missing when this shipped.
   */
  const fit = checkPipelineFitsBudget({
    generationBudgetMs: workerGenerationBudgetMs(0),
    manifestTimeoutMs: MANIFEST_TIMEOUT_MS,
    batchTimeoutMs: BATCH_TIMEOUT_MS,
    previewTimeoutMs: PREVIEW_TIMEOUT_MS,
  });
  if (!fit.fits) {
    emitGenerationEvent("generation.worker_error", {
      workerId: config.workerId,
      reason: "pipeline_budget_shortfall",
      errorClass: "configuration",
    });
    console.warn(`[mavly] generation worker: ${fit.detail}`);
  }

  /**
   * ⚠️ PREFLIGHT BEFORE ANY WRITE. A worker against a database without
   * marker 71 must not claim, execute or fabricate a status.
   */
  const schemaVersion = await generationWorkerSchemaVersion(client);
  if (!isWorkerSchemaReady(schemaVersion)) {
    emitGenerationEvent("generation.worker_unavailable", {
      workerId: config.workerId,
      reason: "schema_outdated",
    });
    return { status: "unavailable", reason: "schema_outdated" };
  }

  const restrictionSchemaVersion = await accountRestrictionSchemaVersion(client);
  if (restrictionSchemaVersion === null || restrictionSchemaVersion < 49) {
    emitGenerationEvent("generation.worker_unavailable", {
      workerId: config.workerId,
      reason: "account_restriction_schema_outdated",
    });
    return { status: "unavailable", reason: "account_restriction_schema_outdated" };
  }

  const claimAuthorization = await verifyWorkerClaimAuthorization(client, {
    workerId: config.workerId,
  });
  if (isStoreFailure(claimAuthorization)) {
    const reason =
      claimAuthorization.code === "WORKER_CLAIM_NOT_CONFIGURED"
        ? "worker_claim_not_provisioned"
        : claimAuthorization.code === "MIGRATION_REQUIRED"
          ? "schema_outdated"
          : "worker_claim_unauthorized";
    emitGenerationEvent("generation.worker_unavailable", {
      workerId: config.workerId,
      reason,
    });
    return { status: "unavailable", reason };
  }

  const recovered = await recoverExpired(client, config);

  /**
   * ⚠️ ORPHANED QUEUED RUNS ARE RECOVERED HERE, BEFORE THE VERIFICATION GATE.
   * A run that no worker ever claimed has no lease, so `recoverExpired` above
   * cannot see it. This sweep converts such a run into a terminal `interrupted`
   * row so the owner's existing resume path works again. It must run before the
   * gate because the gate is what creates orphans in the first place.
   *
   * Its own event (`generation.orphaned_run_recovered`) is emitted per run, so
   * the count is not folded into `recovered` — the two have different meanings
   * and an operator must be able to tell them apart in the logs.
   */
  await recoverOrphaned(client, config);

  /**
   * ═══ THE RECOVERY COORDINATOR'S BOUNDED PASS ══════════════════════════════
   *
   * The two sweeps above ACT on expired leases and never-claimed runs. Neither
   * can answer "what is stuck?", because each returns only what it just changed.
   * This pass reads one bounded page of unfinished runs and classifies them, so
   * a stalled queue is visible as a number instead of as an absence of work.
   *
   * ⚠️ IT SCHEDULES NOTHING. Every action it can name is already owned by an
   * existing sweep, and `delegatedToExistingSweep` is how it says so. A second
   * actor moving runs would be the duplicate recovery action this platform must
   * not have — two schedulers racing one row, or a credit hold released twice.
   *
   * ⚠️ IT RUNS AFTER THE SWEEPS AND BEFORE ANY CLAIM. Reading after them means
   * the backlog it reports is what remains, not what was about to be fixed. It
   * is one indexed read plus pure comparisons, and a failure is reported as an
   * event rather than raised, so it can never cost the tick its claim.
   */
  const recoveryScan = await runRecoveryScanSafely(client);
  const recovery = recoveryScan ? recoveryBacklog(recoveryScan.summary) : undefined;

  /**
   * Retry any prior workflow-history write that was interrupted after its
   * durable run reached a terminal state. The migration RPC derives the outcome
   * from the locked run row and bounds work so it cannot consume a queue loop.
   */
  let workflows: Awaited<ReturnType<typeof reconcileTerminalWorkflows>> | null;
  try {
    workflows = await reconcileTerminalWorkflows(client, 10);
  } catch {
    emitGenerationEvent("generation.worker_error", {
      workerId: config.workerId,
      reason: "workflow_reconciliation_failed",
      errorClass: "transport",
    });
    workflows = null;
  }
  if (workflows !== null) {
    if (isWorkflowStoreFailure(workflows)) {
      emitGenerationEvent("generation.worker_error", {
        workerId: config.workerId,
        reason: "workflow_reconciliation_failed",
        errorClass: workflows.code,
      });
    } else {
      if (workflows.data.reconciled > 0) {
        emitGenerationEvent("generation.workflow_reconciled", {
          workerId: config.workerId,
          recovered: workflows.data.reconciled,
        });
      }
      if (workflows.data.conflicts > 0 || workflows.data.errors > 0) {
        emitGenerationEvent("generation.worker_error", {
          workerId: config.workerId,
          reason: "workflow_reconciliation_inconsistent",
          status: workflows.data.conflicts > 0 ? "conflict" : "error",
        });
      }
    }
  }

  /**
   * ⚠️ CREDIT RECONCILIATION RUNS BEFORE CLAIMING. A previous tick may have
   * completed a run and died before settlement; the sweep repairs those holds
   * so an abandoned reservation cannot block the user's available balance.
   */
  const credits = await maintainCreditsForWorker(client);

  /**
   * Bounded live-preview cleanup. Expired runtime sandboxes are marked and
   * destroyed here; a failure is logged by the sweep and never affects a
   * generation claim, a credit settlement or this tick's status.
   */
  await sweepRuntimeSandboxesSafely(client);
  await recoverPreviewSandboxesSafely(client);

  const verificationEnv = { ...process.env };
  const modelAccess = await checkOpenRouterModelAccess(verificationEnv);
  const runtimeId = railwayGenerationRuntimeId(verificationEnv);

  /**
   * ⚠️ THE VERIFICATION RECORD IS A RAILWAY DUTY, NOT A UNIVERSAL GATE.
   *
   * `railwayGenerationRuntimeId()` returns null on every runtime that is not the
   * Railway generation worker. In production the tick route and the proof-gated
   * claim RPC already refuse local, Vercel and legacy processes, so no other host
   * may execute a worker run; the null branch exists for non-production callers
   * and tests. The record is only meaningful for Railway because the admin
   * Settings page reads it to explain *that* runtime's provider entitlement.
   *
   * Requiring the record unconditionally would make `verificationRecorded` false
   * on a non-Railway caller and return `unavailable` before a claim. The record is
   * therefore written and enforced only where it applies; the live `modelAccess`
   * check below remains unconditional and is always the actual generation gate.
   */
  if (runtimeId !== null) {
    const recorded = await recordEngineeringModelVerification(client, {
      runtimeId,
      credentialFingerprint: openRouterCredentialFingerprint(verificationEnv),
      status: modelAccess.status,
    });
    if (!recorded.ok) {
      emitGenerationEvent("generation.worker_unavailable", {
        workerId: config.workerId,
        reason: recorded.reason,
      });
      return {
        status: "unavailable",
        reason: recorded.reason,
        recovered,
        ...(credits ? { credits } : {}),
        ...(recovery ? { recovery } : {}),
      };
    }
  }
  if (!modelAccess.verified) {
    /**
     * ⚠️ THE STATUS ALONE IS NOT A DIAGNOSIS.
     *
     * `unauthorized` covers both a 401 (the runtime's key is missing, invalid or
     * revoked) and a 403 (the key authenticated but is not permitted to list the
     * account's models). They need opposite operator actions, so the provider's
     * own HTTP status travels with the event. It is a status code, never a
     * credential or response body.
     */
    emitGenerationEvent("generation.worker_unavailable", {
      workerId: config.workerId,
      reason: "engineering_model_unverified",
      providerStatus: modelAccess.status,
      providerHttpStatus: modelAccess.httpStatus,
    });
    return {
      status: "unavailable",
      reason: "engineering_model_unverified",
      recovered,
      ...(credits ? { credits } : {}),
      ...(recovery ? { recovery } : {}),
    };
  }

  /**
   * ═══ BOUNDED-FAIR QUEUE TURN ═════════════════════════════════════════════
   *
   * Generation keeps priority. A verification turn is taken first only when its
   * oldest claimable row has gone `VERIFICATION_STARVATION_BOUND_MS` without
   * progress — otherwise a continuously busy generation queue means a
   * verification can wait until its deadline and fail for a scheduling reason.
   *
   * ⚠️ THE DECISION IS DURABLE, NOT IN-MEMORY. It is derived from the row's own
   * `updated_at`, which every claim/renew/release/stage note writes. Any worker
   * that reads the same row makes the same decision after the same wait, and a
   * restart loses nothing. The claims remain `FOR UPDATE SKIP LOCKED`, so two
   * workers can never claim the same job.
   *
   * ⚠️ STILL ONE JOB PER TICK. When the verification turn does work, the tick
   * returns without claiming a generation job. When it finds nothing it falls
   * through to the normal generation claim — but only if the turn was cheap
   * enough to leave the 300 s route budget for a 240 s generation.
   */
  const verificationConfig = verificationSandboxConfig();
  const verificationEnabled =
    verificationConfig.requested &&
    verificationConfig.ready &&
    verificationConfig.provider !== null;
  const queueHead = verificationEnabled
    ? await readVerificationQueueWait(client, verificationConfig.cohort)
    : { ok: true, waitMs: null };
  const turn = planWorkerTurn({
    verificationEnabled,
    verificationLookupOk: queueHead.ok,
    verificationWaitMs: queueHead.ok ? queueHead.waitMs : null,
  });
  emitGenerationEvent("generation.scheduler.turn", {
    workerId: config.workerId,
    status: turn.turn,
    reason: turn.reason,
    queueLagMs: queueHead.ok ? queueHead.waitMs : null,
    recovered,
  });

  let verificationFirst: WorkerVerificationSummary | null = null;
  const verificationTurnStartedAt = Date.now();
  if (turn.turn === "verification") {
    verificationFirst = await runVerificationSafely(client, config.workerId);
    /**
     * Only actual progress (or cleanup) keeps the generation claim out of this
     * tick. An empty turn, a disabled/unavailable verification config and an
     * unexpected tick error all fall through, so a verification fault can never
     * cost generation its turn.
     */
    const verificationProgressed =
      verificationFirst !== null &&
      (verificationFirst.status === "advanced" ||
        verificationFirst.status === "completed" ||
        verificationFirst.status === "cleanup");
    if (verificationProgressed) {
      return {
        status: "empty",
        recovered,
        ...(credits ? { credits } : {}),
        ...(recovery ? { recovery } : {}),
        verification: verificationFirst,
      };
    }

    /**
     * Nothing to advance. Fall through to generation so an unclaimable
     * verification head cannot block the generation queue — unless this turn
     * already spent enough of the route's 300 s budget that a 240 s generation
     * would overrun it. The next tick retries either way; no job is lost.
     */
    if (Date.now() - verificationTurnStartedAt > VERIFICATION_TURN_FALLTHROUGH_LIMIT_MS) {
      return {
        status: "empty",
        recovered,
        ...(credits ? { credits } : {}),
        ...(recovery ? { recovery } : {}),
        ...(verificationFirst ? { verification: verificationFirst } : {}),
      };
    }
  }

  /** The claim RPC's own latency, distinct from queue wait and generation. */
  const claimStartedAt = Date.now();
  const claim = await claimWorkerJob(client, {
    workerId: config.workerId,
    leaseSeconds: WORKER_LEASE_SECONDS,
  });
  const claimDurationMs = Date.now() - claimStartedAt;
  if (isStoreFailure(claim)) {
    emitGenerationEvent("generation.worker_error", {
      workerId: config.workerId,
      reason: claim.code === "MIGRATION_REQUIRED" ? "schema_outdated" : "claim_failed",
    });
    return { status: "error", reason: "claim_failed", recovered };
  }

  const parsed = parseClaimResult(claim.data);
  if (parsed.status === "empty") {
    emitGenerationEvent("generation.worker_empty", {
      workerId: config.workerId,
      recovered,
    });
    /**
     * No generation job is ready. This invocation may advance one side queue:
     * the verification turn above already ran when it was due, so it is not
     * retried in the same tick.
     */
    const { verification, androidBuild } = await runIdleSideQueues(
      client,
      config.workerId,
      { skipVerification: turn.turn === "verification" },
    );
    return {
      status: "empty",
      recovered,
      ...(credits ? { credits } : {}),
      ...(recovery ? { recovery } : {}),
      ...(verification ? { verification } : {}),
      ...(androidBuild ? { androidBuild } : {}),
    };
  }
  if (parsed.status === "dead_letter") {
    emitGenerationEvent("generation.dead_letter", {
      workerId: config.workerId,
      reason: parsed.reason,
    });
    return { status: "dead_letter", reason: parsed.reason, recovered };
  }
  if (parsed.status === "invalid") {
    emitGenerationEvent("generation.claim_failed", {
      workerId: config.workerId,
      reason: parsed.reason,
    });
    return { status: "error", reason: parsed.reason, recovered };
  }

  const job = parsed.job;

  /**
   * ⚠️ A CLAIM IS NOT PROOF OF OWNERSHIP. Re-read the project with the service
   * client and refuse to execute unless the claim's owner is still the owner
   * before any execution.
   */
  const project = await getProject(job.userId, job.projectId, client);
  if (isStoreFailure(project)) {
    emitGenerationEvent("generation.worker_error", {
      traceId: job.traceId,
      runId: job.runId,
      projectId: job.projectId,
      workerId: config.workerId,
      reason: "store_unavailable",
    });
    return { status: "error", reason: "store_unavailable", recovered };
  }

  const verification = verifyClaimedProject({
    job,
    ownerId: project.data?.user_id ?? null,
  });
  /**
   * `=== false`, not `!verification.ok`: with this project's
   * `strictNullChecks: false`, the truthiness form does not narrow the union, so
   * `verification.reason` below would be a type error. The explicit literal
   * comparison narrows (the same pattern as `design.ok === false` above).
   */
  if (verification.ok === false) {
    await abandonClaim(client, job, config, verification.reason);
    return { status: "skipped", runId: job.runId, reason: verification.reason, recovered };
  }

  emitGenerationEvent("generation.claimed", {
    traceId: job.traceId,
    runId: job.runId,
    projectId: job.projectId,
    workerId: config.workerId,
    attempt: job.jobAttempt,
    maxAttempts: job.maxAttempts,
    model: job.model,
    queueLagMs: queueLagMs(job),
    /** Database claim latency, not time spent generating. */
    durationMs: claimDurationMs,
  });

  const renewal = startLeaseRenewal(client, job, config);

  let outcome;
  try {
    outcome = await runAgent({
      userId: job.userId,
      projectId: job.projectId,
      runId: job.runId,
      prompt: job.prompt,
      requestedModel: job.requestedModel,
      resume: job.jobAttempt > 1,
      // A durable retry resumes verified checkpoints with ONE fresh, still
      // bounded provider-call allowance. The first attempt gets none.
      resumeBudgetGranted: job.jobAttempt > 1,
      worker: {
        client,
        leaseToken: job.leaseToken,
        jobAttempt: job.jobAttempt,
        maxJobAttempts: job.maxAttempts,
        workerId: config.workerId,
        traceId: job.traceId,
      },
    });
  } finally {
    renewal.stop();
  }

  return {
    status: outcome.status,
    runId: outcome.runId,
    ...(outcome.status === "failed" || outcome.status === "dead_letter"
      ? { errorClass: outcome.errorClass }
      : {}),
    ...(outcome.status === "retry"
      ? { retryAfterSeconds: outcome.retryAfterSeconds }
      : {}),
    ...(outcome.status === "skipped" ? { reason: outcome.reason } : {}),
    recovered,
    ...(credits ? { credits } : {}),
    ...(recovery ? { recovery } : {}),
  };
}

/**
 * Side queues progress only after a generation-empty claim, or after a bounded
 * verification turn that found no claimable row.
 */
async function runIdleSideQueues(
  client: SupabaseClient,
  workerId: string,
  options: { skipVerification?: boolean } = {},
): Promise<{
  verification: WorkerVerificationSummary | null;
  androidBuild: AndroidBuildTickSummary | null;
}> {
  const verification = options.skipVerification
    ? null
    : await runVerificationSafely(client, workerId);
  /**
   * Only one durable side queue is advanced per tick; generation claims first
   * except on a bounded verification turn, and verification and Android builds
   * share the empty tick.
   */
  const verificationAdvanced =
    verification !== null &&
    verification.status !== "empty" &&
    verification.status !== "unavailable";
  const androidBuild = verificationAdvanced
    ? null
    : await runAndroidBuildSafely(client, workerId);
  return { verification, androidBuild };
}

/**
 * Persist/retry live-preview cleanup independently of the preview feature flag.
 * A sweep failure is never a generation failure, never affects a credit
 * settlement and never changes this tick's status.
 */
async function sweepRuntimeSandboxesSafely(client: SupabaseClient): Promise<void> {
  try {
    const { runtimeSandboxConfig } = await import("@/lib/runtime-sandbox/config");
    const config = runtimeSandboxConfig();
    // Cleanup continues while preview creation is disabled. Without an E2B key
    // the sweep still persists expired work and reports that it cannot destroy.
    const { sweepExpiredRuntimeSandboxes } = await import("@/lib/runtime-sandbox/service");
    const sweep = await sweepExpiredRuntimeSandboxes({ client, deps: { config }, limit: 5 });
    if (sweep.error) {
      console.warn(`[runtime-sandbox] expiry sweep: ${sweep.error}`);
    }
  } catch (error) {
    console.warn(
      "[runtime-sandbox] expiry sweep failed:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Bounded server-side preview recovery. A terminal runtime row can be restored
 * without a browser tab. It reuses the same ensure path as the workspace and
 * never touches generation, credits or project files.
 */
async function recoverPreviewSandboxesSafely(client: SupabaseClient): Promise<void> {
  try {
    const { reconcilePreviewSandboxes } = await import("@/lib/runtime-sandbox/reconciler");
    const summary = await reconcilePreviewSandboxes({ client, limit: 2 });
    if (summary.error) {
      console.warn(`[runtime-sandbox] recovery reconcile: ${summary.error}`);
    }
    if (summary.started > 0 || summary.reused > 0) {
      console.info("[runtime-sandbox] recovery reconcile", {
        started: summary.started,
        reused: summary.reused,
        waiting: summary.waiting,
        exhausted: summary.exhausted,
      });
    }
  } catch (error) {
    console.warn(
      "[runtime-sandbox] recovery reconcile failed:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function runVerificationSafely(
  client: SupabaseClient,
  workerId: string,
): Promise<WorkerVerificationSummary | null> {
  try {
    const tick = await runVerificationTick({ client, workerId });
    if (tick.status === "unavailable" && tick.reason === "disabled") return null;
    return {
      status: tick.status,
      ...(tick.verificationId ? { verificationId: tick.verificationId } : {}),
      ...(tick.outcome ? { outcome: tick.outcome } : {}),
      ...(tick.reason ? { reason: tick.reason } : {}),
      ...(tick.recovered !== undefined ? { recovered: tick.recovered } : {}),
      ...(tick.cleaned !== undefined ? { cleaned: tick.cleaned } : {}),
    };
  } catch {
    emitVerificationEvent("verification.error", { workerId, reason: "unhandled_tick" });
    return { status: "error", reason: "unhandled" };
  }
}

/**
 * Advance at most one Android build. A build failure never changes the
 * generation tick's status; a disabled/not-ready build config stays quiet.
 *
 * The tick is always invoked (when the worker runs) because its DB-only
 * recovery and artifact-retention sweep must still settle builds left
 * `running` after an operator disables the engine. The adapter is only created
 * when the config is ready, so a disabled deployment performs no provider call.
 */
async function runAndroidBuildSafely(
  client: SupabaseClient,
  workerId: string,
): Promise<AndroidBuildTickSummary | null> {
  try {
    const config = androidBuildConfig();
    const tick = await runAndroidBuildTick({ client, workerId, config });
    if (tick.status === "unavailable" && tick.reason === "disabled") {
      return (tick.recovered ?? 0) > 0 || (tick.cleaned ?? 0) > 0 ? tick : null;
    }
    return tick;
  } catch {
    emitGenerationEvent("generation.worker_error", {
      workerId,
      reason: "android_build_tick_failed",
    });
    return { status: "error", reason: "unhandled" };
  }
}

/**
 * The claimed project could not be verified. The claim is ours, so release it
 * through the normal bounded-retry path: the lease is cleared without deleting
 * accepted work, and the attempt budget eventually dead-letters an anomaly that
 * cannot be fixed by retrying.
 */
async function abandonClaim(
  client: SupabaseClient,
  job: ClaimedGenerationJob,
  config: GenerationWorkerConfig,
  reason: string,
): Promise<void> {
  emitGenerationEvent("generation.claim_failed", {
    traceId: job.traceId,
    runId: job.runId,
    projectId: job.projectId,
    workerId: config.workerId,
    reason,
  });

  const summary =
    reason === "owner_mismatch"
      ? "The project owner changed while the job was queued."
      : "The claimed project could not be verified.";

  const scheduled = await scheduleGenerationRetry(client, {
    runId: job.runId,
    leaseToken: job.leaseToken,
    errorClass: reason,
    errorSummary: summary,
    retryAfterSeconds: 5,
  });

  if (isStoreFailure(scheduled)) {
    emitGenerationEvent("generation.worker_error", {
      traceId: job.traceId,
      runId: job.runId,
      projectId: job.projectId,
      workerId: config.workerId,
      reason: "abandon_retry_schedule_failed",
    });
    return;
  }
  if (scheduled.data.status === "retry") {
    emitGenerationEvent("generation.retry_scheduled", {
      traceId: job.traceId,
      runId: job.runId,
      projectId: job.projectId,
      workerId: config.workerId,
      errorClass: reason,
      retryAfterSeconds: scheduled.data.retryAfterSeconds ?? null,
    });
    return;
  }
  if (scheduled.data.status !== "dead_letter") return;

  emitGenerationEvent("generation.dead_letter", {
    traceId: job.traceId,
    runId: job.runId,
    projectId: job.projectId,
    workerId: config.workerId,
    errorClass: reason,
    reason,
  });

  await insertMessage(
    job.projectId,
    "agent",
    "The generation stopped because this job could no longer be executed. You can resume it from the workspace.",
    "error",
    null,
    client,
  );
}

function startLeaseRenewal(
  client: SupabaseClient,
  job: ClaimedGenerationJob,
  config: GenerationWorkerConfig,
): { stop: () => void } {
  let stopped = false;
  let inFlight = false;
  let consecutiveFailures = 0;

  const timer = setInterval(() => {
    if (stopped || inFlight) return;
    inFlight = true;
    void renewWorkerLease(client, job.runId, job.leaseToken, WORKER_LEASE_SECONDS)
      .then((renewed) => {
        if (stopped) return;
        if (renewed) {
          consecutiveFailures = 0;
          return;
        }
        /**
         * A transient RPC error is not proof of lease loss. The RPC's token
         * equality already makes a wrong-owner renewal a no-op, and run-agent's
         * fenced writes are the authority. Keep renewing; only report repeated
         * rejection so one blip cannot permanently disable this safety net.
         */
        consecutiveFailures += 1;
        if (consecutiveFailures < 3) return;
        emitGenerationEvent("generation.lease_lost", {
          traceId: job.traceId,
          runId: job.runId,
          projectId: job.projectId,
          workerId: config.workerId,
          attempt: job.jobAttempt,
          reason: "renewal_rejected",
        });
      })
      .finally(() => {
        inFlight = false;
      });
  }, LEASE_RENEW_INTERVAL_MS);

  // A serverless invocation may end before the interval does; an unref'd timer
  // never keeps the process alive on its own.
  if (typeof timer.unref === "function") timer.unref();

  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function recoverExpired(
  client: SupabaseClient,
  config: GenerationWorkerConfig,
): Promise<number> {
  const recovered = await recoverExpiredGenerationLeases(client, 5);
  if (isStoreFailure(recovered)) {
    emitGenerationEvent("generation.worker_error", {
      workerId: config.workerId,
      reason: "recovery_failed",
    });
    return 0;
  }

  const record =
    recovered.data && typeof recovered.data === "object" && !Array.isArray(recovered.data)
      ? (recovered.data as Record<string, unknown>)
      : {};
  const entries = Array.isArray(record.recovered) ? record.recovered : [];

  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    emitGenerationEvent("generation.lease_recovered", {
      runId: typeof row.runId === "string" ? row.runId : null,
      workerId: config.workerId,
      status: typeof row.status === "string" ? row.status : null,
      errorClass:
        typeof row.errorClass === "string"
          ? row.errorClass
          : typeof row.error_code === "string"
            ? row.error_code
            : typeof row.last_error_class === "string"
              ? row.last_error_class
              : null,
      reason: typeof row.reason === "string" ? row.reason : null,
      attempt: typeof row.attempt === "number" ? row.attempt : null,
      retryAfterSeconds:
        typeof row.retryInSeconds === "number" ? row.retryInSeconds : null,
    });
  }

  return entries.length;
}

/**
 * ═══ ORPHANED QUEUED-RUN RECOVERY ════════════════════════════════════════════
 *
 * Runs AFTER lease recovery and BEFORE any claim. A run that no worker ever
 * claimed has no lease, so `recoverExpired` cannot see it; without this sweep it
 * stays `queued` forever and the owner's resume answers 409 CONFLICT.
 *
 * ⚠️ IT RUNS BEFORE THE VERIFICATION GATE ON PURPOSE. The gate is what stops the
 * worker from claiming, so a run orphaned BY that gate must still be recoverable
 * while the gate is failing. Sweeping after the gate would mean the one failure
 * mode that creates orphans is also the one that prevents repairing them.
 *
 * ⚠️ A MISSING MIGRATION IS NOT A TICK FAILURE. On a database without migration
 * 70 this is a no-op; generation keeps working exactly as before.
 */
async function recoverOrphaned(
  client: SupabaseClient,
  config: GenerationWorkerConfig,
): Promise<number> {
  const recovered = await recoverOrphanedQueuedRuns(client, 5, ORPHANED_RUN_STALE_SECONDS);
  if (isStoreFailure(recovered)) {
    /**
     * `MIGRATION_REQUIRED` is an expected, benign state on a database that has
     * not applied migration 70. Anything else is a real store problem and is
     * reported, but neither stops the tick: the queue must keep moving.
     */
    if (recovered.code !== "MIGRATION_REQUIRED") {
      emitGenerationEvent("generation.worker_error", {
        workerId: config.workerId,
        reason: "orphaned_recovery_failed",
      });
    }
    return 0;
  }

  const record =
    recovered.data && typeof recovered.data === "object" && !Array.isArray(recovered.data)
      ? (recovered.data as Record<string, unknown>)
      : {};
  const entries = Array.isArray(record.recovered) ? record.recovered : [];

  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    emitGenerationEvent("generation.orphaned_run_recovered", {
      runId: typeof row.runId === "string" ? row.runId : null,
      projectId: typeof row.projectId === "string" ? row.projectId : null,
      workerId: config.workerId,
      status: typeof row.status === "string" ? row.status : null,
      reason: typeof row.reason === "string" ? row.reason : null,
    });
  }

  return entries.length;
}

function queueLagMs(job: ClaimedGenerationJob): number | null {
  if (!job.claimedAt || !job.enqueuedAt) return null;
  const claimed = Date.parse(job.claimedAt);
  const enqueued = Date.parse(job.enqueuedAt);
  if (!Number.isFinite(claimed) || !Number.isFinite(enqueued)) return null;
  return Math.max(0, claimed - enqueued);
}
