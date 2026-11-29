/**
 * ═══ ADAPTIVE REVIEW GATE FOR THE NORMAL DURABLE RUN ══════════════════════════
 *
 * This service attaches the existing adaptive orchestrator to a generation run
 * that has ALREADY executed through `generateApp`. It is opt-in and worker-only.
 * It never admits a run, never writes `project_files`, never starts a second
 * generation pipeline, and never makes a completion decision by itself.
 *
 * The caller receives a truthful gate result and decides whether the run may
 * reach its own fenced `complete()` transition. A blocking finding, a failed
 * agent, cancellation or an unavailable durable binding refuses completion.
 */

import { createHash } from "node:crypto";

import { generationCostEvidence } from "@/lib/credits/generation-cost-evidence";
import { GENERATION_WORKER_ID } from "@/lib/generation/worker-config";
import type { RunRow } from "@/lib/mavly/store";
import { sanitizeProjectPath, type AgentFile } from "@/lib/ai/agent";

import { coderEvidenceFromRun, type CoderExecutionSpec } from "./coder-evidence";
import { coderRoutingPlan } from "./coder-routing";
import { blockingFindings, type Finding } from "./findings";
import { planForSignals } from "./task-assessment";
import type { AgentEvidenceFile, ReviewProviderAttempt } from "./review-service";
import {
  runEngineeringReview,
  type OrchestrationResult,
  type ReworkOutcome,
} from "./orchestrator";
import {
  normalGenerationAgentsCapability,
  type NormalGenerationAgentsConfig,
} from "./normal-generation-config";
import {
  beginNormalGenerationReview,
  claimNormalGenerationReviewStart,
  findNormalGenerationReviewForRun,
  finishNormalGenerationReview,
  normalGenerationSchemaVersion,
  recordNormalGenerationHandoff,
  recordNormalGenerationReviewUsage,
  type NormalGenerationBeginResult,
  type NormalGenerationReviewBinding,
} from "./normal-generation-store";

export const NORMAL_GENERATION_SCHEMA_MARKER = 94;

export type NormalGenerationGateStatus =
  | "completed"
  | "blocked"
  | "failed"
  | "skipped";

export interface NormalGenerationGateResult {
  status: NormalGenerationGateStatus;
  reason: string | null;
  taskId: string | null;
  verdict: OrchestrationResult["verdict"] | null;
  notes: readonly string[];
}

export interface NormalGenerationGateInput {
  projectId: string;
  runId: string;
  userId: string;
  /** The original user request, never a paraphrase. */
  prompt: string;
  /** Server-derived from the immutable run/conversation record. */
  conversationId: string | null;
  /** Exact lease re-read from the run immediately before the gate. */
  leaseToken: string | null;
  claimedAt: string | null;
  /** The run's own idempotency identity, echoed only for audit binding. */
  idempotencyKey: string | null;
  /** The baseline snapshot of THIS run, when one was durably created. */
  snapshotId: string | null;
  /** Exact `source_hash` from the latest durable batch of this run. */
  sourceHash: string;
  /** Increments after each engine-applied rework pass; part of the submission key. */
  reviewSequence: number;
  /** Current authoritative source after the engine pass. */
  files: readonly AgentFile[];
  /** Re-fenced run row. */
  run: RunRow;
  config: NormalGenerationAgentsConfig;
  signal?: AbortSignal;
  contextBlock?: string | null;
  /**
   * Bounded engine-owned rework. The callback must invoke `generateApp` again;
   * this service only requests it and re-reads the result.
   */
  rework: (request: {
    cycle: number;
    findings: OrchestrationResult["findings"];
    reason: string;
  }) => Promise<ReworkOutcome>;
}

const MAX_EVIDENCE_FILES = 40;

/** Files that must never be sent to a review agent. */
export function excludedFromReviewEvidence(path: string): boolean {
  const lower = path.toLowerCase();
  if (lower.startsWith(".mavly/")) return true;
  if (lower.startsWith(".git/") || lower.includes("node_modules/")) return true;
  if (lower.startsWith(".env") || lower.includes("/.env")) return true;
  if (/(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/.test(lower)) return true;
  if (/\.(pem|key|p12|jks|keystore|apk|aab)$/.test(lower)) return true;
  return false;
}

/** Deterministic, bounded evidence from the CURRENT saved source. */
export function reviewEvidence(files: readonly AgentFile[]): AgentEvidenceFile[] {
  return files
    .filter((file) => !excludedFromReviewEvidence(file.path))
    .slice(0, MAX_EVIDENCE_FILES)
    .map((file) => ({ path: file.path, content: file.content }));
}

export type NormalGenerationSignals = ReturnType<typeof normalGenerationSignals>;

/** Translate diagnostics into the existing `TaskSignals` authority vocabulary. */
export function normalGenerationTaskSignals(
  signals: NormalGenerationSignals,
  evidenceCount: number,
): {
  requirements: readonly [];
  securitySensitive: boolean;
  databaseChange: boolean;
  paymentChange: boolean;
  estimatedFiles: number;
  crossCutting: boolean;
} {
  return {
    requirements: [],
    securitySensitive: signals.securitySensitive,
    databaseChange: signals.databaseChange,
    paymentChange: signals.paymentSensitive,
    estimatedFiles: Math.max(0, evidenceCount),
    crossCutting:
      signals.complexity === "complex" ||
      signals.externalIntegration ||
      signals.dataModelChange ||
      signals.performanceSensitive,
  };
}

/** Pure server-derived signals; no model call and no browser-supplied weight. */
export function normalGenerationSignals(
  prompt: string,
  files: readonly AgentFile[],
): {
  complexity: "trivial" | "simple" | "moderate" | "complex";
  risk: "low" | "medium" | "high" | "critical";
  securitySensitive: boolean;
  databaseChange: boolean;
  paymentSensitive: boolean;
  externalIntegration: boolean;
  dataModelChange: boolean;
  performanceSensitive: boolean;
} {
  const text = prompt.toLowerCase();
  const securitySensitive =
    /\b(auth|login|signin|sign-in|permission|permissions|role|roles|secret|secrets|token|credential|credentials|ownership|rls|session|cookie)\b/.test(
      text,
    );
  const databaseChange =
    /\b(database|schema|migration|table|tables|query|queries|sql|crud|postgres|supabase)\b/.test(
      text,
    );
  const paymentSensitive =
    /\b(payment|payments|checkout|razorpay|stripe|refund|invoice|billing)\b/.test(text);
  const externalIntegration =
    /\b(webhook|api key|oauth|integration|third-party|github|figma|cloudflare)\b/.test(text);
  const dataModelChange =
    /\b(data model|relationship|foreign key|one-to-many|many-to-many)\b/.test(text);
  const performanceSensitive =
    /\b(performance|latency|cache|caching|pagination|large dataset|concurren)\b/.test(text);

  const complexWords =
    /\b(architect|architecture|full-stack|fullstack|workflow|multi-step|complex|redesign|migrate|migration)\b/.test(
      text,
    );
  const complexity =
    complexWords || files.length > 60
      ? "complex"
      : files.length > 20 || securitySensitive || databaseChange
        ? "moderate"
        : files.length > 6
          ? "simple"
          : "trivial";
  const risk =
    paymentSensitive || (securitySensitive && databaseChange)
      ? "critical"
      : securitySensitive || databaseChange || externalIntegration
        ? "high"
        : complexity === "complex"
          ? "medium"
          : "low";

  return {
    complexity,
    risk,
    securitySensitive,
    databaseChange,
    paymentSensitive,
    externalIntegration,
    dataModelChange,
    performanceSensitive,
  };
}

/** Server-derived idempotency for one review submission. Never browser-supplied. */
export function normalGenerationSubmissionKey(input: {
  projectId: string;
  runId: string;
  conversationId: string | null;
  /** The run's persisted clientRequestId identity, never a browser value. */
  idempotencyKey: string | null;
  sourceHash: string;
  reviewSequence: number;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.projectId,
        input.runId,
        input.conversationId ?? "",
        input.idempotencyKey ?? "",
        input.sourceHash,
        Math.max(0, Math.floor(input.reviewSequence)),
      ]),
    )
    .digest("hex");
}

/**
 * A reused submission is not automatically a pass. Only one terminal, completed
 * verdict may let the durable run proceed; an in-flight or non-completed review
 * blocks so no run can complete on an unfinished or blocking review.
 */
export type NormalGenerationReuseDecision =
  | { kind: "proceed" }
  | { kind: "skip_completed" }
  | { kind: "block"; reason: string };

export function normalGenerationReuseDecision(
  begin: NormalGenerationBeginResult,
): NormalGenerationReuseDecision {
  if (begin.created) return { kind: "proceed" };
  /**
   * A reused task may only permit completion when it really reached a completed
   * verdict AND at least one review handoff was durably recorded. An empty or
   * unstarted terminal row is not evidence of a review.
   */
  if (
    begin.status === "completed" &&
    begin.verdict === "completed" &&
    begin.started &&
    begin.handoffCount > 0
  ) {
    return { kind: "skip_completed" };
  }
  if (begin.status === "running" || begin.started || begin.handoffCount === 0) {
    return { kind: "block", reason: "review_already_in_flight" };
  }
  return {
    kind: "block",
    reason: `review_previously_${begin.status}_${begin.verdict ?? "unknown"}`,
  };
}

/**
 * Rework regenerates only manifest paths named by a finding when the reviewer
 * supplied usable evidence. With no usable path it regenerates the manifest
 * rather than pretending a targeted correction happened.
 */
export function reworkCompletedPaths(
  manifestPaths: readonly string[],
  findings: readonly Finding[],
): string[] {
  const manifest = [...new Set(
    manifestPaths
      .map((path) => sanitizeProjectPath(path))
      .filter((path): path is string => typeof path === "string" && path.length > 0),
  )];
  const allowed = new Set(manifest);
  const targeted = new Set<string>();
  for (const finding of findings) {
    for (const evidence of finding.evidence ?? []) {
      const path = sanitizeProjectPath(evidence.path);
      if (path && allowed.has(path)) targeted.add(path);
    }
  }
  if (targeted.size === 0) return [];
  return manifest.filter((path) => !targeted.has(path));
}

function binding(input: NormalGenerationGateInput): NormalGenerationReviewBinding {
  return {
    projectId: input.projectId,
    runId: input.runId,
    userId: input.userId,
    workerId: GENERATION_WORKER_ID,
    leaseToken: input.leaseToken ?? "",
    claimedAt: input.claimedAt,
    submissionKey: "",
    conversationId: input.conversationId,
    idempotencyKey: input.idempotencyKey,
    sourceHash: input.sourceHash,
    snapshotId: input.snapshotId,
  };
}

/**
 * Migration 94's proof RPCs are service-role and Railway-only. An inline run
 * has no lease token, so attaching review there would either fabricate a claim
 * or fail closed after wasting provider work. Skip before any agent call.
 */
export function normalGenerationWorkerEligible(input: {
  run: RunRow;
  leaseToken: string | null;
}): boolean {
  const leaseExpiresAt = Date.parse(input.run.lease_expires_at ?? "");
  return (
    input.run.dispatch_mode === "worker" &&
    input.run.worker_id === GENERATION_WORKER_ID &&
    typeof input.leaseToken === "string" &&
    /^[0-9a-f-]{36}$/i.test(input.leaseToken) &&
    input.run.lease_token === input.leaseToken &&
    Number.isFinite(leaseExpiresAt) &&
    leaseExpiresAt > Date.now() &&
    input.run.cancellation_requested_at === null &&
    input.run.finished_at === null
  );
}

/**
 * Preflight before the caller does ANY extra work. This prevents an inline run,
 * an out-of-cohort project or an unapplied migration from paying for review
 * evidence or failing a completed generation for a gate that cannot run.
 */
export async function normalGenerationGatePreflight(input: {
  projectId: string;
  config: NormalGenerationAgentsConfig;
  run: RunRow;
  leaseToken: string | null;
  signal?: AbortSignal;
}): Promise<{ applicable: boolean; reason: string | null }> {
  const capability = normalGenerationAgentsCapability(input.projectId, input.config);
  if (!capability.enabled) return { applicable: false, reason: capability.reason };
  if (input.signal?.aborted) return { applicable: false, reason: "cancelled" };
  if (!normalGenerationWorkerEligible(input)) {
    return { applicable: false, reason: "worker_lease_required" };
  }
  if ((await normalGenerationSchemaVersion()) !== NORMAL_GENERATION_SCHEMA_MARKER) {
    return { applicable: false, reason: "migration_required" };
  }
  return { applicable: true, reason: null };
}

/**
 * Run the bounded gate. The returned status is the ONLY authority the caller
 * should use before its own terminal run transition.
 */
export async function runNormalGenerationGate(
  input: NormalGenerationGateInput,
): Promise<NormalGenerationGateResult> {
  if (input.signal?.aborted) {
    return {
      status: "blocked",
      reason: "cancelled",
      taskId: null,
      verdict: null,
      notes: ["The run was stopped before review admission."],
    };
  }
  const preflight = await normalGenerationGatePreflight(input);
  if (!preflight.applicable) {
    return {
      status: "skipped",
      reason: preflight.reason,
      taskId: null,
      verdict: null,
      notes: [],
    };
  }

  if (!/^[a-f0-9]{64}$/.test(input.sourceHash)) {
    return {
      status: "failed",
      reason: "invalid_source_hash",
      taskId: null,
      verdict: null,
      notes: [],
    };
  }

  const evidence = reviewEvidence(input.files);
  if (evidence.length === 0) {
    return {
      status: "failed",
      reason: "no_reviewable_source",
      taskId: null,
      verdict: null,
      notes: [],
    };
  }

  const signals = normalGenerationSignals(input.prompt, input.files);
  /**
   * Translate the server-derived classification into the EXISTING task-assessment
   * vocabulary. The richer signals are diagnostics; `planForSignals` alone owns
   * which roles are staffed. A trivial, low-risk change plans no independent
   * review, so no extra Architect/Reviewer/Tester call is made.
   */
  const taskSignals = normalGenerationTaskSignals(signals, evidence.length);
  const adaptivePlan = planForSignals({
    action: evidence.length > 0 ? "MODIFY_PROJECT" : "CREATE_PROJECT",
    ...taskSignals,
  });
  if (!adaptivePlan.plan.requiresIndependentReview) {
    return {
      status: "skipped",
      reason: "adaptive_review_not_required",
      taskId: null,
      verdict: null,
      notes: [],
    };
  }

  const routing = coderRoutingPlan({
    request: input.prompt,
    paths: evidence.map((file) => file.path),
  });
  const spec: CoderExecutionSpec = {
    projectId: input.projectId,
    runId: input.runId,
    conversationId: input.conversationId,
    idempotencyKey: input.idempotencyKey,
    contextRefs: evidence.map((file) => file.path),
    routing,
  };
  const coderEvidence = coderEvidenceFromRun(spec, input.run);
  const provisionalSubmissionKey = normalGenerationSubmissionKey({
    projectId: input.projectId,
    runId: input.runId,
    conversationId: input.conversationId,
    idempotencyKey: input.idempotencyKey,
    sourceHash: input.sourceHash,
    reviewSequence: input.reviewSequence,
  });
  /**
   * ⚠️ RESUME RESTORES THE EXISTING BINDING. A second worker attempt often sees
   * a newer batch hash after engine-owned rework; deriving a fresh key there
   * would allow a second paid review of the same run. The persisted task id,
   * submission key and source hash are authoritative when they still name this
   * run's conversation and snapshot.
   */
  const existing = await findNormalGenerationReviewForRun({
    binding: {
      ...binding(input),
      submissionKey: provisionalSubmissionKey,
    },
  });
  if ("reason" in existing) {
    return {
      status: "failed",
      reason: `review_resume_${existing.reason}`,
      taskId: null,
      verdict: null,
      notes: [],
    };
  }
  if (
    existing.value &&
    ((existing.value.conversationId ?? null) !== (input.conversationId ?? null) ||
      (existing.value.idempotencyKey ?? null) !== (input.idempotencyKey ?? null) ||
      (existing.value.snapshotId ?? null) !== (input.snapshotId ?? null))
  ) {
    return {
      status: "failed",
      reason: "review_binding_conflict",
      taskId: existing.value.taskId,
      verdict: null,
      notes: [],
    };
  }
  const submissionKey = existing.value?.submissionKey ?? provisionalSubmissionKey;
  const effectiveSourceHash = existing.value?.sourceHash ?? input.sourceHash;
  const reviewBindingBase: NormalGenerationReviewBinding = {
    ...binding(input),
    submissionKey,
    sourceHash: effectiveSourceHash,
  };

  const started = await beginNormalGenerationReview({
    binding: reviewBindingBase,
    objective: input.prompt.slice(0, 4000),
    action: evidence.length > 0 ? "MODIFY_PROJECT" : "CREATE_PROJECT",
    complexity: signals.complexity,
    risk: signals.risk,
    /** The task stores the ADAPTIVE workflow, not the coder routing plan. */
    plan: adaptivePlan.plan,
  });
  if ("reason" in started) {
    return {
      status: "failed",
      reason: `review_admission_${started.reason}`,
      taskId: null,
      verdict: null,
      notes: [],
    };
  }
  const taskId = started.value.taskId;
  const reviewBinding: NormalGenerationReviewBinding = reviewBindingBase;

  /**
   * ⚠️ DUPLICATE DELIVERY IS NOT A SECOND REVIEW. Only a previously completed
   * review may let this run proceed; an in-flight or non-completed submission
   * blocks. The atomic `review_started_at` claim below is the only path to a
   * paid provider call.
   */
  const reuse = normalGenerationReuseDecision(started.value);
  if (reuse.kind === "skip_completed") {
    return {
      status: "skipped",
      reason: "review_already_completed",
      taskId,
      verdict: started.value.verdict,
      notes: [],
    };
  }
  if (reuse.kind === "block") {
    return {
      status: "blocked",
      reason: reuse.reason,
      taskId,
      verdict: started.value.verdict,
      notes: [],
    };
  }
  if (input.signal?.aborted) {
    return {
      status: "blocked",
      reason: "cancelled",
      taskId,
      verdict: null,
      notes: ["The run was stopped after review admission."],
    };
  }
  const claimed = await claimNormalGenerationReviewStart({ binding: reviewBinding, taskId });
  if ("reason" in claimed) {
    return {
      status: "failed",
      reason: `review_claim_${claimed.reason}`,
      taskId,
      verdict: null,
      notes: [],
    };
  }
  if (!claimed.value) {
    return {
      status: "blocked",
      reason: "review_start_claim_lost",
      taskId,
      verdict: null,
      notes: [],
    };
  }

  let reviewUsageWriteFailures = 0;
  let reviewHandoffWriteFailures = 0;
  const result = await runEngineeringReview({
    taskId,
    projectId: input.projectId,
    runId: input.runId,
    request: input.prompt,
    action: evidence.length > 0 ? "MODIFY_PROJECT" : "CREATE_PROJECT",
    signals: taskSignals,
    evidence,
    changeSummary: `The durable generateApp run ${input.runId} persisted ${coderEvidence.filesWritten} file(s) across ${coderEvidence.batchCount} batch(es).`,
    contextBlock: input.contextBlock ?? null,
    coderEvidence,
    coderSpec: spec,
    coderRouting: routing,
    coderRequired: true,
    maxInvocations: input.config.maxInvocations,
    maxReworkCycles: input.config.maxReworkCycles,
    ...(input.signal ? { signal: input.signal } : {}),
    onProviderAttempt: async (attempt: ReviewProviderAttempt) => {
      const recorded = await recordNormalGenerationReviewUsage({
        binding: reviewBinding,
        taskId,
        attempt,
        evidence: generationCostEvidence(attempt.usage.costUsd),
      });
      if (!recorded.ok) reviewUsageWriteFailures += 1;
    },
    persist: async (handoff, _decision, cycle) => {
      const saved = await recordNormalGenerationHandoff({
        binding: reviewBinding,
        taskId,
        handoff,
        cycle,
      });
      if (!saved.ok) reviewHandoffWriteFailures += 1;
    },
    rework: input.rework,
  });

  const verdict =
    result.verdict === "completed" ||
    result.verdict === "rework_required" ||
    result.verdict === "blocked" ||
    result.verdict === "failed"
      ? result.verdict
      : "blocked";
  const notes = [...result.notes];
  if (reviewUsageWriteFailures > 0) {
    notes.push(`review_usage_persist_failed:${reviewUsageWriteFailures}`);
  }
  if (reviewHandoffWriteFailures > 0) {
    notes.push(`review_handoff_persist_failed:${reviewHandoffWriteFailures}`);
  }

  /** A Stop after the last agent call is still authoritative: persist nothing. */
  if (input.signal?.aborted) {
    notes.push("The run was stopped before the review verdict was persisted.");
    return { status: "blocked", reason: "cancelled", taskId, verdict, notes };
  }

  const finished = await finishNormalGenerationReview({
    binding: reviewBinding,
    taskId,
    verdict,
    blocker:
      result.blockedReason ??
      (result.ok ? null : `orchestrator_${result.verdict}`) ??
      null,
    reworkCycles: result.cycles,
    findingsCount: result.findings.length,
    blockingCount: blockingFindings(result.findings).length,
  });

  if ("reason" in finished) notes.push(`review_result_persist_failed:${finished.reason}`);
  /**
   * Stop can arrive while the terminal RPC is in flight. The SQL lease proof
   * re-checks cancellation when it starts, and this second signal check refuses
   * the gate's own success even if that RPC committed just before the Stop was
   * observed. The durable run still re-reads the row before completion.
   */
  const stoppedDuringFinish = input.signal?.aborted === true;
  if (stoppedDuringFinish) {
    notes.push("The run was stopped while the review verdict was being persisted.");
  }
  const blocked =
    !result.ok ||
    !finished.ok ||
    (finished.ok && finished.value === "refused") ||
    stoppedDuringFinish ||
    reviewUsageWriteFailures > 0 ||
    reviewHandoffWriteFailures > 0 ||
    result.verdict !== "completed";
  if (blocked) {
    const reason = stoppedDuringFinish
      ? "cancelled"
      : reviewUsageWriteFailures > 0
        ? "review_usage_persist_failed"
        : reviewHandoffWriteFailures > 0
          ? "review_handoff_persist_failed"
          : !finished.ok
            ? `review_result_persist_${"reason" in finished ? finished.reason : "unknown"}`
            : finished.ok && finished.value === "refused"
              ? "review_result_conflict"
              : result.blockedReason ?? "review_not_completed";
    return { status: "blocked", reason, taskId, verdict, notes };
  }
  return { status: "completed", reason: null, taskId, verdict, notes };
}
