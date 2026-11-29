/**
 * ═══ WORKER-SAFE PERSISTENCE FOR NORMAL-GENERATION REVIEW ═════════════════════
 *
 * Migration 94 is the only writer boundary used by the normal durable run. It
 * accepts the Railway claim proof and the exact live lease, derives the owner
 * inside SQL, and never relies on `auth.uid()`. Migration 90's owner-only RPCs
 * remain the boundary for the separate engineering-review API and are untouched.
 *
 * This module is server-only. It never accepts a project id, run id, user id,
 * lease or source hash from a browser: the trusted `run-agent` supplies values
 * it already re-read and fenced through `assertRunOwned`.
 */

import type { AgentHandoff } from "./handoff";
import type { ReviewProviderAttempt } from "./review-service";
import type { GenerationCostEvidence } from "@/lib/credits/generation-cost-evidence";
import {
  GENERATION_WORKER_ID,
  WORKER_CLAIM_SECRET_ENV,
} from "@/lib/generation/worker-config";
import { createSupabaseWorkerClient } from "@/lib/supabase/worker";

export interface NormalGenerationReviewBinding {
  projectId: string;
  runId: string;
  userId: string;
  workerId: typeof GENERATION_WORKER_ID;
  leaseToken: string;
  claimedAt: string | null;
  submissionKey: string;
  conversationId: string | null;
  /** The run's own persisted idempotency identity, echoed for audit binding. */
  idempotencyKey: string | null;
  sourceHash: string;
  snapshotId: string | null;
}

export interface NormalGenerationBeginResult {
  taskId: string;
  created: boolean;
  status: "running" | "completed" | "blocked" | "failed";
  verdict: "completed" | "rework_required" | "blocked" | "failed" | null;
  started: boolean;
  handoffCount: number;
}

/** The persisted binding a resumed worker attempt must reuse, never reinvent. */
export interface NormalGenerationExistingReview extends NormalGenerationBeginResult {
  submissionKey: string;
  sourceHash: string;
  conversationId: string | null;
  idempotencyKey: string | null;
  snapshotId: string | null;
}

export type NormalGenerationPersistenceResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: "migration_required" | "claim_unavailable" | "forbidden" | "invalid" | "conflict" | "write_failed" };

function claimSecret(): string | null {
  const value = process.env[WORKER_CLAIM_SECRET_ENV]?.trim() ?? "";
  return value.length >= 32 ? value : null;
}

function reasonFromError(error: { code?: unknown; message?: unknown }): Extract<
  NormalGenerationPersistenceResult<never>,
  { ok: false }
>["reason"] {
  const code = typeof error.code === "string" ? error.code : "";
  const message = typeof error.message === "string" ? error.message : "";
  if (["42883", "42P01", "PGRST202", "PGRST204"].includes(code)) return "migration_required";
  if (["42501", "PGRST301", "PGRST302"].includes(code)) return "forbidden";
  if (["22023", "23514"].includes(code)) return "invalid";
  if (["40001", "23505"].includes(code)) return "conflict";
  if (message.includes("LEASE_NOT_OWNED") || message.includes("CLAIM_STALE")) return "forbidden";
  return "write_failed";
}

function bounded(value: string | null | undefined, max = 200): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function positiveInt(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : null;
}

function nonNegativeInt(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

/** The application-side preflight; a missing marker is reported, never assumed. */
export async function normalGenerationSchemaVersion(): Promise<number | null> {
  const client = createSupabaseWorkerClient();
  if (!client) return null;
  try {
    const { data, error } = await client.rpc("normal_generation_orchestration_schema_version");
    if (error) return null;
    return typeof data === "number" ? data : null;
  } catch {
    return null;
  }
}

export async function beginNormalGenerationReview(input: {
  binding: NormalGenerationReviewBinding;
  objective: string;
  action: string;
  complexity: string;
  risk: string;
  plan: unknown;
}): Promise<NormalGenerationPersistenceResult<NormalGenerationBeginResult>> {
  const client = createSupabaseWorkerClient();
  const secret = claimSecret();
  if (!client || !secret) return { ok: false, reason: "claim_unavailable" };

  const { binding } = input;
  try {
    const { data, error } = await client.rpc("begin_normal_generation_review", {
      p_claim_secret: secret,
      p_worker_id: GENERATION_WORKER_ID,
      p_project_id: binding.projectId,
      p_run_id: binding.runId,
      p_user_id: binding.userId,
      p_lease_token: binding.leaseToken,
      p_claimed_at: binding.claimedAt,
      p_submission_key: binding.submissionKey,
      p_conversation_id: binding.conversationId,
      p_idempotency_key: binding.idempotencyKey,
      p_source_hash: binding.sourceHash,
      p_snapshot_id: binding.snapshotId,
      p_objective: input.objective,
      p_action: input.action,
      p_complexity: input.complexity,
      p_risk: input.risk,
      p_plan: input.plan,
    });
    if (error) return { ok: false, reason: reasonFromError(error) };
    if (!data || typeof data !== "object") return { ok: false, reason: "invalid" };
    const record = data as {
      task_id?: unknown;
      created?: unknown;
      status?: unknown;
      verdict?: unknown;
      started?: unknown;
      handoff_count?: unknown;
    };
    const taskId = typeof record.task_id === "string" ? record.task_id : null;
    const status =
      record.status === "running" ||
      record.status === "completed" ||
      record.status === "blocked" ||
      record.status === "failed"
        ? record.status
        : null;
    const verdict =
      record.verdict === "completed" ||
      record.verdict === "rework_required" ||
      record.verdict === "blocked" ||
      record.verdict === "failed"
        ? record.verdict
        : record.verdict === null
          ? null
          : undefined;
    const handoffCount =
      typeof record.handoff_count === "number" && Number.isFinite(record.handoff_count)
        ? Math.max(0, Math.floor(record.handoff_count))
        : null;
    if (
      !taskId ||
      typeof record.created !== "boolean" ||
      !status ||
      verdict === undefined ||
      typeof record.started !== "boolean" ||
      handoffCount === null
    ) {
      return { ok: false, reason: "invalid" };
    }
    return {
      ok: true,
      value: {
        taskId,
        created: record.created,
        status,
        verdict,
        started: record.started,
        handoffCount,
      },
    };
  } catch (error) {
    return { ok: false, reason: reasonFromError(error as { code?: unknown; message?: unknown }) };
  }
}

/**
 * Resume must continue the SAME review task. A new worker attempt cannot derive
 * a fresh key from a reworked source hash, because that could pay twice after an
 * interruption. Migration 94 re-reads the task through the current live lease.
 */
export async function findNormalGenerationReviewForRun(input: {
  binding: NormalGenerationReviewBinding;
}): Promise<NormalGenerationPersistenceResult<NormalGenerationExistingReview | null>> {
  const client = createSupabaseWorkerClient();
  const secret = claimSecret();
  if (!client || !secret) return { ok: false, reason: "claim_unavailable" };

  const { binding } = input;
  try {
    const { data, error } = await client.rpc("get_normal_generation_review_for_run", {
      p_claim_secret: secret,
      p_worker_id: GENERATION_WORKER_ID,
      p_project_id: binding.projectId,
      p_run_id: binding.runId,
      p_lease_token: binding.leaseToken,
      p_claimed_at: binding.claimedAt,
    });
    if (error) return { ok: false, reason: reasonFromError(error) };
    if (data === null) return { ok: true, value: null };
    if (!data || typeof data !== "object") return { ok: false, reason: "invalid" };
    const record = data as {
      task_id?: unknown;
      submission_key?: unknown;
      source_hash?: unknown;
      conversation_id?: unknown;
      idempotency_key?: unknown;
      snapshot_id?: unknown;
      status?: unknown;
      verdict?: unknown;
      started?: unknown;
      handoff_count?: unknown;
    };
    const taskId = typeof record.task_id === "string" ? record.task_id : null;
    const submissionKey = typeof record.submission_key === "string" ? record.submission_key : null;
    const sourceHash = typeof record.source_hash === "string" ? record.source_hash : null;
    const conversationId =
      typeof record.conversation_id === "string" ? record.conversation_id : null;
    const idempotencyKey =
      typeof record.idempotency_key === "string" ? record.idempotency_key : null;
    const snapshotId = typeof record.snapshot_id === "string" ? record.snapshot_id : null;
    const status =
      record.status === "running" ||
      record.status === "completed" ||
      record.status === "blocked" ||
      record.status === "failed"
        ? record.status
        : null;
    const verdict =
      record.verdict === "completed" ||
      record.verdict === "rework_required" ||
      record.verdict === "blocked" ||
      record.verdict === "failed"
        ? record.verdict
        : record.verdict === null
          ? null
          : undefined;
    const handoffCount =
      typeof record.handoff_count === "number" && Number.isFinite(record.handoff_count)
        ? Math.max(0, Math.floor(record.handoff_count))
        : null;
    if (
      !taskId || !submissionKey || !sourceHash ||
      !/^[a-f0-9]{64}$/.test(submissionKey) ||
      !/^[a-f0-9]{64}$/.test(sourceHash) ||
      !status || verdict === undefined ||
      typeof record.started !== "boolean" || handoffCount === null
    ) {
      return { ok: false, reason: "invalid" };
    }
    return {
      ok: true,
      value: {
        taskId,
        created: false,
        status,
        verdict,
        started: record.started,
        handoffCount,
        submissionKey,
        sourceHash,
        conversationId,
        idempotencyKey,
        snapshotId,
      },
    };
  } catch (error) {
    return { ok: false, reason: reasonFromError(error as { code?: unknown; message?: unknown }) };
  }
}

/**
 * Exactly one duplicate delivery may start the paid review. The SQL column is
 * `review_started_at`; the in-memory result is deliberately boolean so the gate
 * cannot mistake an in-flight review for a completed one.
 */
export async function claimNormalGenerationReviewStart(input: {
  binding: NormalGenerationReviewBinding;
  taskId: string;
}): Promise<NormalGenerationPersistenceResult<boolean>> {
  const client = createSupabaseWorkerClient();
  const secret = claimSecret();
  if (!client || !secret) return { ok: false, reason: "claim_unavailable" };

  const { binding } = input;
  try {
    const { data, error } = await client.rpc("claim_normal_generation_review_start", {
      p_claim_secret: secret,
      p_worker_id: GENERATION_WORKER_ID,
      p_task_id: input.taskId,
      p_project_id: binding.projectId,
      p_run_id: binding.runId,
      p_lease_token: binding.leaseToken,
      p_claimed_at: binding.claimedAt,
    });
    if (error) return { ok: false, reason: reasonFromError(error) };
    if (typeof data !== "boolean") return { ok: false, reason: "invalid" };
    return { ok: true, value: data };
  } catch (error) {
    return { ok: false, reason: reasonFromError(error as { code?: unknown; message?: unknown }) };
  }
}

export async function recordNormalGenerationHandoff(input: {
  binding: NormalGenerationReviewBinding;
  taskId: string;
  handoff: AgentHandoff;
  cycle: number;
}): Promise<NormalGenerationPersistenceResult<string>> {
  const client = createSupabaseWorkerClient();
  const secret = claimSecret();
  if (!client || !secret) return { ok: false, reason: "claim_unavailable" };

  const { binding, handoff } = input;
  try {
    const { data, error } = await client.rpc("record_normal_generation_handoff", {
      p_claim_secret: secret,
      p_worker_id: GENERATION_WORKER_ID,
      p_task_id: input.taskId,
      p_project_id: binding.projectId,
      p_run_id: binding.runId,
      p_lease_token: binding.leaseToken,
      p_claimed_at: binding.claimedAt,
      p_agent: handoff.agent,
      p_model_id: bounded(handoff.modelId),
      p_provider: bounded(handoff.provider, 64),
      p_routing_reason: bounded(handoff.routingReason),
      p_cycle: Math.max(0, Math.floor(input.cycle)),
      p_status: handoff.status,
      p_objective: handoff.objective,
      p_analysis: handoff.analysis,
      p_decisions: handoff.decisions,
      p_assumptions: handoff.assumptions,
      p_files_inspected: handoff.filesInspected,
      p_files_changed: handoff.filesChanged,
      p_risks: handoff.risks,
      p_open_questions: handoff.openQuestions,
      p_acceptance_criteria: handoff.acceptanceCriteria,
      p_recommended_next_action: bounded(handoff.recommendedNextAction, 800),
      p_findings: handoff.findings,
      p_test_evidence: handoff.testEvidence ?? {},
      p_confidence: handoff.confidence,
      p_prompt_tokens: handoff.tokenUsage?.promptTokens ?? 0,
      p_completion_tokens: handoff.tokenUsage?.completionTokens ?? 0,
      p_total_tokens: handoff.tokenUsage?.totalTokens ?? 0,
      p_cost_usd: handoff.costUsd,
      p_cost_known: handoff.costKnown,
      p_started_at: handoff.startedAt,
      p_completed_at: handoff.completedAt ?? handoff.startedAt,
    });
    if (error) return { ok: false, reason: reasonFromError(error) };
    if (typeof data !== "string") return { ok: false, reason: "invalid" };
    return { ok: true, value: data };
  } catch (error) {
    return { ok: false, reason: reasonFromError(error as { code?: unknown; message?: unknown }) };
  }
}

export async function recordNormalGenerationReviewUsage(input: {
  binding: NormalGenerationReviewBinding;
  taskId: string;
  attempt: ReviewProviderAttempt;
  evidence: GenerationCostEvidence;
}): Promise<NormalGenerationPersistenceResult<"recorded" | "duplicate">> {
  const client = createSupabaseWorkerClient();
  const secret = claimSecret();
  if (!client || !secret) return { ok: false, reason: "claim_unavailable" };

  const { binding, attempt, evidence } = input;
  const costKnown = evidence.known && attempt.usage.costUsd !== null;
  try {
    const { data, error } = await client.rpc("record_normal_generation_review_usage", {
      p_claim_secret: secret,
      p_worker_id: GENERATION_WORKER_ID,
      p_task_id: input.taskId,
      p_project_id: binding.projectId,
      p_run_id: binding.runId,
      p_lease_token: binding.leaseToken,
      p_claimed_at: binding.claimedAt,
      p_attempt_id: attempt.providerAttemptId,
      p_agent: attempt.role,
      p_requested_model: bounded(attempt.requestedModel),
      p_model: bounded(attempt.servedModel),
      p_upstream_provider: bounded(attempt.providerName, 64),
      p_response_id: bounded(attempt.responseId),
      p_generation_id: bounded(attempt.generationId),
      p_provider_request_id: bounded(attempt.providerRequestId),
      p_status: nonNegativeInt(attempt.status),
      p_finish_reason: bounded(attempt.finishReason, 100),
      p_prompt_tokens: nonNegativeInt(attempt.usage.promptTokens),
      p_completion_tokens: nonNegativeInt(attempt.usage.completionTokens),
      p_total_tokens: nonNegativeInt(attempt.usage.totalTokens),
      p_reasoning_tokens: nonNegativeInt(attempt.usage.reasoningTokens),
      p_cached_read_tokens: nonNegativeInt(attempt.usage.cachedReadTokens),
      p_cached_write_tokens: nonNegativeInt(attempt.usage.cachedWriteTokens),
      p_max_tokens: positiveInt(attempt.maxTokens),
      p_actual_cost_usd: costKnown ? attempt.usage.costUsd : null,
      p_cost_known: costKnown,
      p_error_code: bounded(attempt.errorCode, 100),
      p_cost_evidence: evidence,
      p_started_at: attempt.startedAt,
      p_ended_at: attempt.endedAt,
      p_latency_ms: nonNegativeInt(attempt.latencyMs) ?? 0,
    });
    if (error) return { ok: false, reason: reasonFromError(error) };
    if (data === "recorded" || data === "duplicate") {
      return { ok: true, value: data };
    }
    return { ok: false, reason: "invalid" };
  } catch (error) {
    return { ok: false, reason: reasonFromError(error as { code?: unknown; message?: unknown }) };
  }
}

export async function finishNormalGenerationReview(input: {
  binding: NormalGenerationReviewBinding;
  taskId: string;
  verdict: "completed" | "rework_required" | "blocked" | "failed";
  blocker: string | null;
  reworkCycles: number;
  findingsCount: number;
  blockingCount: number;
}): Promise<NormalGenerationPersistenceResult<"recorded" | "duplicate" | "refused">> {
  const client = createSupabaseWorkerClient();
  const secret = claimSecret();
  if (!client || !secret) return { ok: false, reason: "claim_unavailable" };

  const { binding } = input;
  try {
    const { data, error } = await client.rpc("finish_normal_generation_review", {
      p_claim_secret: secret,
      p_worker_id: GENERATION_WORKER_ID,
      p_task_id: input.taskId,
      p_project_id: binding.projectId,
      p_run_id: binding.runId,
      p_lease_token: binding.leaseToken,
      p_claimed_at: binding.claimedAt,
      p_verdict: input.verdict,
      p_blocker: input.blocker,
      p_rework_cycles: nonNegativeInt(input.reworkCycles) ?? 0,
      p_findings_count: nonNegativeInt(input.findingsCount) ?? 0,
      p_blocking_count: nonNegativeInt(input.blockingCount) ?? 0,
    });
    if (error) return { ok: false, reason: reasonFromError(error) };
    const status = data && typeof data === "object" ? (data as { status?: unknown }).status : null;
    if (status === "recorded" || status === "duplicate" || status === "refused") {
      return { ok: true, value: status };
    }
    return { ok: false, reason: "invalid" };
  } catch (error) {
    return { ok: false, reason: reasonFromError(error as { code?: unknown; message?: unknown }) };
  }
}
