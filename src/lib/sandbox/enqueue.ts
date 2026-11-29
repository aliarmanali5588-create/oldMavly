/**
 * ═══ VERIFICATION ENQUEUE ═══════════════════════════════════════════════════
 *
 * Called only after a worker generation run finished and its result snapshot
 * was stored. It is deliberately separate from the sandbox orchestration so
 * the generation path does not import the provider SDK.
 *
 * ⚠️ ENQUEUE NEVER FAILS A GENERATION. A missing migration, a rate limit or a
 * store error is reported as a verification event and the run stays completed.
 * Verification is evidence, not part of the generation transaction.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { emitVerificationEvent } from "@/lib/observability/events";

import { verificationSandboxConfig, type VerificationSandboxConfig } from "./config";
import { enqueueVerification } from "./store";

export interface VerificationEnqueueInput {
  client: SupabaseClient;
  projectId: string;
  runId: string;
  snapshotId: string;
  sourceHash: string;
  traceId: string | null;
}

export type VerificationEnqueueOutcome =
  | "disabled"
  | "outside_cohort"
  | "not_ready"
  | "enqueued"
  | "existing"
  | "rate_limited"
  | "failed";

// ── Which snapshot may be verified ──────────────────────────────────────────

/**
 * Why a completed run was not handed to durable verification.
 *
 * `snapshot_unavailable` is the important one: the run changed source but its
 * result snapshot was not stored, so there is no immutable state that can be
 * proven to be the code this run produced.
 */
export type VerificationHandoffRefusal = "inline_run" | "snapshot_unavailable";

export type VerificationHandoffDecision =
  | { handoff: true }
  | { handoff: false; reason: VerificationHandoffRefusal };

export interface VerificationHandoffInput {
  /** Only the durable worker can advance a queued verification. */
  worker: boolean;
  /** The result snapshot this run stored, or null when the write did not land. */
  resultSnapshotId: string | null;
}

/**
 * Decide whether one completed run may enqueue verification, and which source
 * state it may verify.
 *
 * ⚠️ THE PRE-RUN BASELINE IS NEVER A SUBSTITUTE. A baseline snapshot is a real,
 * immutable, hash-valid snapshot of the *previous* source. Substituting it when
 * the result snapshot is missing would enqueue a build of code this run did not
 * produce, and its outcome would then be reported against this run. "There is
 * nothing immutable to verify" must skip, not fall back.
 *
 * Pure: no database, no environment, no clock. `run-agent.ts` supplies the facts
 * and performs the enqueue.
 */
export function verificationHandoffDecision(
  input: VerificationHandoffInput,
): VerificationHandoffDecision {
  if (!input.worker) return { handoff: false, reason: "inline_run" };
  if (!input.resultSnapshotId) return { handoff: false, reason: "snapshot_unavailable" };
  return { handoff: true };
}

export async function maybeEnqueueVerification(
  input: VerificationEnqueueInput,
  config: VerificationSandboxConfig = verificationSandboxConfig(),
): Promise<VerificationEnqueueOutcome> {
  if (!config.requested) {
    emitVerificationEvent("verification.enqueue_skipped", {
      runId: input.runId,
      projectId: input.projectId,
      snapshotId: input.snapshotId,
      traceId: input.traceId,
      reason: "disabled",
    });
    return "disabled";
  }

  if (!config.ready || !config.provider) {
    emitVerificationEvent("verification.enqueue_skipped", {
      runId: input.runId,
      projectId: input.projectId,
      snapshotId: input.snapshotId,
      traceId: input.traceId,
      reason: `config:${config.problems[0] ?? "not_ready"}`.slice(0, 80),
    });
    return "not_ready";
  }

  if (!config.cohort.includes(input.projectId.toLowerCase())) {
    emitVerificationEvent("verification.enqueue_skipped", {
      runId: input.runId,
      projectId: input.projectId,
      snapshotId: input.snapshotId,
      traceId: input.traceId,
      reason: "outside_cohort",
    });
    return "outside_cohort";
  }

  try {
    const result = await enqueueVerification(input.client, {
      projectId: input.projectId,
      runId: input.runId,
      snapshotId: input.snapshotId,
      sourceHash: input.sourceHash,
      provider: config.provider,
      traceId: input.traceId,
      maxRepairs: config.repairEnabled ? config.maxRepairs : 0,
    });

    if (!result.ok) {
      emitVerificationEvent("verification.enqueue_failed", {
        runId: input.runId,
        projectId: input.projectId,
        snapshotId: input.snapshotId,
        traceId: input.traceId,
        provider: config.provider,
        reason: "store_error",
      });
      return "failed";
    }

    if (result.status === "rate_limited") {
      emitVerificationEvent("verification.enqueue_skipped", {
        runId: input.runId,
        projectId: input.projectId,
        snapshotId: input.snapshotId,
        traceId: input.traceId,
        provider: config.provider,
        reason: `rate_limited:${result.scope ?? "unknown"}`.slice(0, 80),
      });
      return "rate_limited";
    }

    emitVerificationEvent("verification.enqueued", {
      runId: input.runId,
      projectId: input.projectId,
      snapshotId: input.snapshotId,
      verificationId: result.verification?.id ?? null,
      traceId: input.traceId,
      provider: config.provider,
      status: result.status === "existing" ? "existing" : "queued",
    });
    return result.status === "existing" ? "existing" : "enqueued";
  } catch {
    emitVerificationEvent("verification.enqueue_failed", {
      runId: input.runId,
      projectId: input.projectId,
      snapshotId: input.snapshotId,
      traceId: input.traceId,
      provider: config.provider,
      reason: "unhandled",
    });
    return "failed";
  }
}
