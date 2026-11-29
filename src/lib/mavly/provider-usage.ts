/**
 * ═══ PER-REQUEST OPENROUTER USAGE PERSISTENCE ════════════════════════════════
 *
 * Migration 86 adds the missing columns to `ai_usage_attempts` and one narrow
 * service-role RPC. This module is the only caller of that RPC.
 *
 * It records ONE ROW PER MAVLY OUTBOUND CALL. The row is keyed by the stable
 * provider attempt UUID created before the request was sent, so a retry, a
 * resume, a hand-off or a repeated result callback updates the same row instead
 * of inventing another billable event.
 *
 * The identities stay separate:
 *
 *   · providerAttemptId — Mavly's outbound call identity;
 *   · providerRequestId — the transport request id OpenRouter/its gateway saw,
 *     never copied from a response id;
 *   · responseId — the response body's documented `gen-…` id;
 *   · generationId — the same observed OpenRouter id used by its generation
 *     metadata endpoint. OpenRouter exposes one id for both roles, so Mavly
 *     copies it verbatim rather than synthesizing a second value;
 *   · upstreamProvider — the provider OpenRouter reports it routed to, when
 *     present. Mavly never invents an upstream attempt count.
 *
 * Everything here is server-only. No browser value can reach the RPC: the
 * caller passes the run's already-verified owner/project ids, and the SQL
 * re-checks both against `projects` and `project_runs`.
 */

import type { AgentProviderAttempt } from "@/lib/ai/agent";
import { emitGenerationEvent } from "@/lib/observability/events";
import { createSupabaseProviderUsageClient } from "@/lib/supabase/worker";

export type ProviderRequestUsageFailureReason =
  | "migration_required"
  | "forbidden"
  | "invalid"
  | "conflict"
  | "write_failed";

export type ProviderRequestUsageOutcome =
  | { status: "recorded" | "updated"; costKnown: boolean }
  | { status: "skipped"; reason: "no_attempt_id" }
  | { status: "unavailable"; reason: "service_role_unavailable" }
  | { status: "failed"; reason: ProviderRequestUsageFailureReason };

interface ProviderRequestUsageInput {
  runId: string;
  projectId: string;
  userId: string;
  traceId?: string | null;
  attempt: AgentProviderAttempt;
}

function boundedText(value: string | null | undefined, max = 200): string | null {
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

/** Provider cost is reported or unknown. No token-derived or zero substitution. */
export function providerRequestReportedCost(attempt: AgentProviderAttempt): number | null {
  const cost = attempt.costUsd;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

/**
 * `uncertain` describes a call whose billing outcome Mavly cannot know, not a
 * call whose cost happened to be absent from a successful response.
 */
export function providerRequestUsageIsUncertain(attempt: AgentProviderAttempt): boolean {
  if (attempt.status === null) return true;
  const code = (attempt.errorCode ?? "").toUpperCase();
  if (["TIMEOUT", "NETWORK", "UNKNOWN"].includes(code)) return true;
  return (
    attempt.failureClass === "provider_timeout_idle" ||
    attempt.failureClass === "provider_timeout_absolute" ||
    attempt.failureClass === "provider_cancelled" ||
    attempt.failureClass === "worker_deadline" ||
    attempt.failureClass === "provider_connection"
  );
}

/**
 * The shared classifier returns `unknown` for a successful call. That is not an
 * error class, so do not persist it as one; a genuinely unclassified failure
 * still keeps `unknown` when it has an error code or no response status.
 */
export function providerRequestErrorClass(attempt: AgentProviderAttempt): string | null {
  const value = attempt.failureClass ?? null;
  if (value !== "unknown") return value;
  return attempt.errorCode !== null || attempt.status === null ? "unknown" : null;
}

function emitOutcome(input: ProviderRequestUsageInput, outcome: ProviderRequestUsageOutcome): void {
  const attempt = input.attempt;
  emitGenerationEvent("generation.provider_usage", {
    traceId: input.traceId,
    runId: input.runId,
    projectId: input.projectId,
    attempt: attempt.runAttempt,
    phaseAttempt: attempt.attempt,
    stage: attempt.phase,
    batchIndex: attempt.batchIndex,
    model: attempt.model ?? attempt.requestedModel,
    requestedModel: attempt.requestedModel,
    // Role/surface attribution travels with the Mavly attempt. Migration 86's
    // insert-only fallback still hardcodes `engineering`; the worker's migration
    // 32 begin row is what preserves the real Coder role for a worker run.
    role: attempt.role ?? null,
    taskKey: attempt.taskKey ?? null,
    surface: attempt.surface ?? null,
    providerAttemptId: attempt.providerAttemptId,
    providerRequestId: attempt.providerRequestId,
    generationId: attempt.generationId,
    responseId: attempt.responseId,
    upstreamProvider: attempt.provider,
    status: outcome.status,
    reason: "reason" in outcome ? outcome.reason : undefined,
    errorClass: providerRequestErrorClass(attempt) ?? undefined,
    costUsd: attempt.costUsd,
    costKnown: "costKnown" in outcome ? outcome.costKnown : attempt.costUsd !== null,
    // The same INR evidence travels in the bounded run attempt. These scalar
    // fields let an operator reconcile spend without reading a source row.
    inrPaise: attempt.costEvidence?.inrPaise ?? undefined,
    inrCredits: attempt.costEvidence?.credits ?? undefined,
    inrEvidenceCode: attempt.costEvidence?.code ?? undefined,
    inrKnown: typeof attempt.costEvidence?.known === "boolean" ? attempt.costEvidence.known : undefined,
  });
}

function mapRpcError(error: { code?: unknown }): ProviderRequestUsageFailureReason {
  const code = typeof error.code === "string" ? error.code : "";
  if (["42883", "42P01", "PGRST202", "PGRST204"].includes(code)) return "migration_required";
  if (["42501", "PGRST301", "PGRST302"].includes(code)) return "forbidden";
  if (["22023", "23514"].includes(code)) return "invalid";
  if (["40001", "23505"].includes(code)) return "conflict";
  return "write_failed";
}

/**
 * Best effort by design: a telemetry write failure never changes a generation
 * outcome. The verified run and its bounded JSON attempts remain authoritative.
 */
export async function persistProviderRequestUsage(
  input: ProviderRequestUsageInput,
): Promise<ProviderRequestUsageOutcome> {
  const attempt = input.attempt;
  if (!attempt.providerAttemptId) {
    const outcome: ProviderRequestUsageOutcome = { status: "skipped", reason: "no_attempt_id" };
    emitOutcome(input, outcome);
    return outcome;
  }

  const client = createSupabaseProviderUsageClient();
  if (!client) {
    const outcome: ProviderRequestUsageOutcome = {
      status: "unavailable",
      reason: "service_role_unavailable",
    };
    emitOutcome(input, outcome);
    return outcome;
  }

  const cost = providerRequestReportedCost(attempt);
  const upstreamProvider = boundedText(attempt.provider);
  const uncertain = providerRequestUsageIsUncertain(attempt);

  try {
    const { data, error } = await client.rpc("record_openrouter_request_usage", {
      p_attempt_id: attempt.providerAttemptId,
      p_user_id: input.userId,
      p_project_id: input.projectId,
      p_run_id: input.runId,
      p_requested_model: boundedText(attempt.requestedModel),
      p_model: boundedText(attempt.model ?? attempt.requestedModel),
      p_generation_id: boundedText(attempt.generationId),
      p_response_id: boundedText(attempt.responseId),
      p_provider_request_id: boundedText(attempt.providerRequestId),
      p_upstream_provider: upstreamProvider,
      p_stage: attempt.phase,
      p_batch_index: nonNegativeInt(attempt.batchIndex),
      p_attempt_index: positiveInt(attempt.runAttempt),
      p_phase_attempt: positiveInt(attempt.attempt),
      p_max_tokens: positiveInt(attempt.maxTokens),
      p_status: nonNegativeInt(attempt.status),
      p_finish_reason: boundedText(attempt.finishReason, 100),
      p_prompt_tokens: nonNegativeInt(attempt.promptTokens),
      p_completion_tokens: nonNegativeInt(attempt.completionTokens),
      p_total_tokens: nonNegativeInt(attempt.totalTokens),
      p_reasoning_tokens: nonNegativeInt(attempt.reasoningTokens),
      p_cached_read_tokens: nonNegativeInt(attempt.cachedReadTokens),
      p_cached_write_tokens: nonNegativeInt(attempt.cachedWriteTokens),
      p_actual_cost_usd: cost,
      p_error_code: boundedText(attempt.errorCode, 100),
      p_error_class: providerRequestErrorClass(attempt),
      p_retry_reason: boundedText(attempt.retryReason),
      p_started_at: attempt.startedAt,
      p_ended_at: attempt.endedAt,
      p_latency_ms: nonNegativeInt(attempt.latencyMs),
      p_retry_after_ms: nonNegativeInt(attempt.retryAfterMs),
      p_uncertain: uncertain,
    });

    if (error) {
      const outcome: ProviderRequestUsageOutcome = {
        status: "failed",
        reason: mapRpcError(error as { code?: unknown }),
      };
      emitOutcome(input, outcome);
      return outcome;
    }

    const record =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : null;
    const outcome: ProviderRequestUsageOutcome =
      record?.status === "updated"
        ? { status: "updated", costKnown: record?.costKnown === true }
        : { status: "recorded", costKnown: record?.costKnown === true };
    emitOutcome(input, outcome);
    return outcome;
  } catch {
    const outcome: ProviderRequestUsageOutcome = { status: "failed", reason: "write_failed" };
    emitOutcome(input, outcome);
    return outcome;
  }
}
