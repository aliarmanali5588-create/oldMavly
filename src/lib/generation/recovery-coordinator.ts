/**
 * ═══ THE RUN RECOVERY COORDINATOR ════════════════════════════════════════════
 *
 * A bounded, deterministic reconciliation pass over the durable queue. It is
 * NOT a worker: it never calls `generateApp`, never claims a lease, never writes
 * project files and never settles credits. It reads candidate runs, reaches a
 * verdict per run through the pure `decideRunRecovery` engine, and reports what
 * it found.
 *
 * ═══ WHY IT DOES NOT ACT ═════════════════════════════════════════════════════
 *
 * Every recovery action this platform needs is ALREADY implemented, in SQL, with
 * the correct fencing:
 *
 *   expired lease            → `recover_expired_generation_leases` (migration 16)
 *   never-claimed run        → `recover_orphaned_queued_runs` (migration 70)
 *   failed attempt           → `schedule_generation_retry` (migration 16)
 *   owner resume             → `resume_generation_job` (migration 16)
 *   credit hold repair       → `maintain_credit_reservations` (migration 31/32)
 *
 * Adding a second actor that also moves runs would create exactly the duplicate
 * recovery action the mission forbids: two schedulers racing one row, or a
 * credit hold released twice. So the coordinator's job is the one job nothing
 * else does — DECIDE AND REPORT. It makes recovery backlog visible, names the
 * runs that need a human, and proves that the existing sweeps are the only
 * actors.
 *
 * ⚠️ `delegatedToExistingSweep` IS THE IDEMPOTENCY CONTRACT. A run whose verdict
 * is delegated is counted and logged, never acted on. Two coordinators, or two
 * worker replicas, reach the same verdict and neither schedules anything, so a
 * repeated invocation cannot duplicate an action.
 *
 * ⚠️ BOUNDED BY CONSTRUCTION. One scan reads at most `limit` rows (the RPC clamps
 * it), makes one database call, and does no per-run I/O. It is safe to run on
 * every worker tick.
 *
 * Pure decision logic lives in `recovery-decision.ts`; this module owns the
 * bounded read and the event emission.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { emitGenerationEvent } from "@/lib/observability/events";
import { isStoreFailure, readRecoveryCandidates } from "@/lib/mavly/store";
import { ORPHANED_RUN_STALE_SECONDS } from "./leases";
import {
  decideRunRecovery,
  summarizeRecovery,
  type RecoveryCandidate,
  type RecoveryScanSummary,
  type RecoveryVerdict,
} from "./recovery-decision";

/**
 * How many candidate rows one scan may read.
 *
 * Derivation: the scan is one indexed read plus pure comparisons, so its cost is
 * dominated by the round trip rather than the row count. 50 is the RPC's own
 * clamp and matches the existing lease sweep's ceiling, so a single pathological
 * backlog cannot make one tick expensive. A larger backlog is drained across
 * successive ticks, which is the correct behaviour for a recovery pass.
 */
export const RECOVERY_SCAN_LIMIT = 50;

export interface RecoveryScanResult {
  status: "scanned" | "unavailable" | "skipped";
  /** Machine-readable reason when the scan did not complete. */
  reason?: string;
  summary: RecoveryScanSummary | null;
  /** Only the runs a human must look at, bounded to the scan limit. */
  manualIntervention: Array<{
    runId: string;
    projectId: string;
    stage: string | null;
    reason: string;
    detail: string;
  }>;
}

function emptySummary(): RecoveryScanSummary {
  return summarizeRecovery([]);
}

/**
 * ═══ ONE BOUNDED RECOVERY PASS ═══════════════════════════════════════════════
 *
 * @param client  the worker's service-role client (the RPC is service-role only)
 * @param options nowMs for testability, limit for the scan bound
 */
export async function runRecoveryScan(
  client: SupabaseClient,
  options: { nowMs?: number; limit?: number } = {},
): Promise<RecoveryScanResult> {
  const nowMs = options.nowMs ?? Date.now();
  const limit = Math.max(1, Math.min(options.limit ?? RECOVERY_SCAN_LIMIT, RECOVERY_SCAN_LIMIT));

  const read = await readRecoveryCandidates(client, limit);
  if (isStoreFailure(read)) {
    /**
     * ⚠️ A MISSING MIGRATION IS NOT A WORKER FAILURE. On a database without the
     * recovery-candidate function the tick must keep working; the scan reports
     * why it could not run and the existing sweeps are unaffected.
     */
    emitGenerationEvent("generation.recovery_scan", {
      status: "unavailable",
      reason: read.code === "MIGRATION_REQUIRED" ? "migration_required" : "read_failed",
      recovered: 0,
    });
    return {
      status: "unavailable",
      reason: read.code === "MIGRATION_REQUIRED" ? "migration_required" : "read_failed",
      summary: null,
      manualIntervention: [],
    };
  }

  const candidates = read.data;
  if (candidates.length === 0) {
    emitGenerationEvent("generation.recovery_scan", {
      status: "empty",
      recovered: 0,
    });
    return { status: "scanned", summary: emptySummary(), manualIntervention: [] };
  }

  const staleMs = ORPHANED_RUN_STALE_SECONDS * 1_000;
  const verdicts: RecoveryVerdict[] = [];
  const manualIntervention: RecoveryScanResult["manualIntervention"] = [];

  for (const candidate of candidates) {
    const verdict = decideRunRecovery(candidate, nowMs, staleMs);
    verdicts.push(verdict);

    /**
     * One event per run that is NOT healthy. A healthy leased run or a terminal
     * row is the normal case and would otherwise flood the log on every tick.
     */
    if (verdict.decision !== "no_action" || verdict.requiresManualIntervention) {
      emitGenerationEvent("generation.recovery_decision", {
        runId: candidate.id,
        projectId: candidate.project_id,
        stage: candidate.stage,
        status: verdict.decision,
        reason: verdict.reason,
        errorClass: candidate.last_error_class,
        attempt: candidate.job_attempt,
        maxAttempts: candidate.max_job_attempts,
        retryAfterSeconds: null,
      });
    }

    if (verdict.requiresManualIntervention) {
      manualIntervention.push({
        runId: candidate.id,
        projectId: candidate.project_id,
        stage: candidate.stage,
        reason: verdict.reason,
        detail: verdict.detail,
      });
    }
  }

  const summary = summarizeRecovery(verdicts);

  emitGenerationEvent("generation.recovery_scan", {
    status: "scanned",
    recovered: summary.recoverable,
    cleaned: summary.manualIntervention,
  });

  return { status: "scanned", summary, manualIntervention };
}

/**
 * The scan's own failure is observable and never propagates.
 *
 * ⚠️ OBSERVABILITY MUST NOT BECOME A SOURCE OF EXECUTION FAILURE. A recovery
 * scan that throws is reported as an event and the tick continues to its normal
 * claim, exactly as the runtime-sandbox and verification sweeps already do.
 */
export async function runRecoveryScanSafely(
  client: SupabaseClient,
  options: { nowMs?: number; limit?: number } = {},
): Promise<RecoveryScanResult | null> {
  try {
    return await runRecoveryScan(client, options);
  } catch {
    emitGenerationEvent("generation.recovery_scan", {
      status: "error",
      reason: "unhandled",
      recovered: 0,
    });
    return null;
  }
}

/**
 * The recovery backlog an operator needs to see, derived from a completed scan.
 * Kept separate from the scan so the pure arithmetic is testable without a
 * database.
 */
export interface RecoveryBacklog {
  /** Runs the existing queue can still recover with no human input. */
  recoverable: number;
  /** Runs a human must look at. */
  manualIntervention: number;
  /** Runs whose action is already owned by an existing sweep. */
  delegated: number;
  /** True when nothing is waiting on recovery. */
  clear: boolean;
}

export function recoveryBacklog(summary: RecoveryScanSummary | null): RecoveryBacklog {
  if (!summary) {
    return { recoverable: 0, manualIntervention: 0, delegated: 0, clear: true };
  }
  return {
    recoverable: summary.recoverable,
    manualIntervention: summary.manualIntervention,
    delegated: summary.delegated,
    clear: summary.recoverable === 0 && summary.manualIntervention === 0,
  };
}

export type { RecoveryCandidate, RecoveryScanSummary, RecoveryVerdict };
