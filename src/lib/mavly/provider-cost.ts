/**
 * ═══ INLINE PROVIDER-COST PERSISTENCE ═══════════════════════════════════════
 *
 * `project_runs.reported_cost_usd` and `cost_known` have been worker-only since
 * migration 16: the authenticated UPDATE column grant excludes them on purpose,
 * so an owner cannot forge a run's provider cost. `finishRun` therefore ignores
 * those fields unless it holds a lease — which is correct for the worker and
 * silently lossy for the inline `after()` path, whose terminal write uses the
 * owner's client.
 *
 * `provider_attempts` is also bounded to the newest 60 records, so an inline
 * run's cost cannot be reconstructed from the row either. Before this module an
 * inline run's cumulative cost existed only in memory and in a log line.
 *
 * ═══ THE FIX, AND WHY IT IS SAFE ════════════════════════════════════════════
 *
 * The inline path uses the SAME trusted mechanism the worker uses: the confined
 * service-role client plus a narrow RPC (migration 77). The RPC is:
 *
 *   · service-role only (revoked from anon/authenticated AND guarded on
 *     `auth.role()`), so a browser or an owner can never call it;
 *   · owner-checked (the run's project must belong to the presented user);
 *   · claim-fenced on the exact `claimed_at` the invocation claimed with;
 *   · inline-only (a leased run is the worker's, and it refuses);
 *   · monotonic in `attempt_count` and absolute, so a retry, a resume or a
 *     hand-off can never double-count;
 *   · never downgrading a known total to "unknown".
 *
 * ⚠️ NOTHING HERE ACCEPTS A BROWSER VALUE. Every number comes from the run
 * pipeline's own provider results; the only caller is `run-agent.ts` after the
 * provider already answered. Provider cost is NOT customer money: credits,
 * reservations and the ledger are untouched.
 *
 * ⚠️ BEST EFFORT BY DESIGN. A missing service key or an unapplied migration must
 * not fail a completed generation, so this module never throws and reports its
 * own outcome as an event. A failed write leaves the run's attempt records (and
 * therefore the admin usage view) intact.
 */

import { emitGenerationEvent } from "@/lib/observability/events";
import type { ReportedCost } from "@/lib/observability/cost";
import { createSupabaseCostClient } from "@/lib/supabase/worker";

export type InlineCostSkipReason =
  | "worker_owned"
  | "no_attempts"
  | "stale"
  | "unchanged"
  | "known_total_preserved";

export type InlineCostDecision =
  | {
      write: true;
      attemptCount: number;
      costUsd: number | null;
      costKnown: boolean;
    }
  | { write: false; reason: InlineCostSkipReason };

export interface InlineCostDecisionInput {
  /** Cumulative provider attempts for the run, including this invocation's. */
  attemptCount: number;
  /** The cumulative attempt count this invocation started from. */
  previousAttemptCount: number;
  /** The cumulative cost this invocation computed for the run. */
  cost: ReportedCost;
  /** The prior cumulative cost, as seeded from the claimed row. */
  previousCost: ReportedCost | null;
  /** True when a worker lease owns this run: it persists these columns itself. */
  workerOwned: boolean;
}

/**
 * Decide whether an inline terminal write still needs to persist the run total.
 *
 * ⚠️ THIS IS THE IDEMPOTENCY RULE. An absolute write is already safe to repeat;
 * these cases exist so a repeated call cannot replace real accounting with a
 * weaker one (a known total with "unknown") or write a value a newer attempt
 * already superseded.
 */
export function inlineCostDecision(input: InlineCostDecisionInput): InlineCostDecision {
  if (input.workerOwned) return { write: false, reason: "worker_owned" };
  if (!Number.isFinite(input.attemptCount) || input.attemptCount <= 0) {
    return { write: false, reason: "no_attempts" };
  }
  /** A lower count than the row already holds is a stale invocation. */
  if (
    Number.isFinite(input.previousAttemptCount) &&
    input.attemptCount < input.previousAttemptCount
  ) {
    return { write: false, reason: "stale" };
  }

  const sameAttempts = input.attemptCount === input.previousAttemptCount;
  if (sameAttempts && input.previousCost?.known) {
    /**
     * The same attempts are already accounted for. Keep the known total unless
     * this invocation determined the same value again (then there is nothing to
     * write) or genuinely determined a different one (then the row is behind).
     */
    if (!input.cost.known) return { write: false, reason: "known_total_preserved" };
    if (input.cost.costUsd === input.previousCost.costUsd) {
      return { write: false, reason: "unchanged" };
    }
  }

  return {
    write: true,
    attemptCount: input.attemptCount,
    costUsd: input.cost.known ? input.cost.costUsd : null,
    costKnown: input.cost.known,
  };
}

export interface PersistInlineProviderCostInput {
  runId: string;
  projectId: string;
  userId: string;
  /** The inline claim fence (`claimed_at`) this invocation holds. */
  claimedAt: string | null;
  attemptCount: number;
  previousAttemptCount: number;
  cost: ReportedCost;
  previousCost: ReportedCost | null;
  workerOwned: boolean;
  traceId?: string | null;
}

export type PersistInlineProviderCostOutcome =
  | { status: "recorded"; attemptCount: number; costKnown: boolean }
  | { status: "skipped"; reason: InlineCostSkipReason }
  | { status: "unavailable"; reason: "service_role_unavailable" | "no_claim" }
  | {
      status: "failed";
      reason: "migration_required" | "forbidden" | "conflict" | "write_failed";
    };

/**
 * Persist the run's cumulative reported cost for an INLINE execution.
 *
 * Never throws: a generation outcome is decided by the run, not by accounting.
 */
export async function persistInlineProviderCost(
  input: PersistInlineProviderCostInput,
): Promise<PersistInlineProviderCostOutcome> {
  const decision = inlineCostDecision({
    attemptCount: input.attemptCount,
    previousAttemptCount: input.previousAttemptCount,
    cost: input.cost,
    previousCost: input.previousCost,
    workerOwned: input.workerOwned,
  });

  /**
   * ⚠️ `=== false`, NOT `!decision.write`. This project types with `strict: false`,
   * which does not narrow a union on a boolean discriminant's truthiness, so the
   * negated form leaves `decision` as the whole union and `reason` does not resolve.
   */
  if (decision.write === false) {
    return { status: "skipped", reason: decision.reason };
  }

  if (!input.claimedAt) {
    emitProviderCostOutcome(input, "unavailable", "no_claim");
    return { status: "unavailable", reason: "no_claim" };
  }

  const client = createSupabaseCostClient();
  if (!client) {
    /** Local development and previews: no service key, so no trusted writer. */
    emitProviderCostOutcome(input, "unavailable", "service_role_unavailable");
    return { status: "unavailable", reason: "service_role_unavailable" };
  }

  try {
    const { data, error } = await client.rpc("record_run_provider_cost", {
      p_user_id: input.userId,
      p_project_id: input.projectId,
      p_run_id: input.runId,
      p_claimed_at: input.claimedAt,
      p_attempt_count: decision.attemptCount,
      p_reported_cost_usd: decision.costUsd,
      p_cost_known: decision.costKnown,
    });

    if (error) {
      const reason =
        error.code === "42883"
          ? "migration_required"
          : error.code === "42501"
            ? "forbidden"
            : error.code === "40001"
              ? "conflict"
              : "write_failed";
      emitProviderCostOutcome(input, "failed", reason);
      if (reason === "migration_required") {
        console.warn(
          "[mavly] inline provider cost was not persisted: migration 77 is not applied.",
        );
      }
      return { status: "failed", reason };
    }

    const record =
      data && typeof data === "object" && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : null;
    const status = typeof record?.status === "string" ? record.status : null;

    if (status === "recorded") {
      const costKnown = record?.costKnown === true;
      emitProviderCostOutcome(input, "recorded", costKnown ? "known" : "unknown");
      return {
        status: "recorded",
        attemptCount: decision.attemptCount,
        costKnown,
      };
    }

    if (status === "kept_known" || status === "stale") {
      emitProviderCostOutcome(input, "skipped", status);
      return {
        status: "skipped",
        reason: status === "stale" ? "stale" : "known_total_preserved",
      };
    }

    /**
     * `finished`, `lease_active`, `claim_mismatch` and `not_found` all mean this
     * invocation no longer owns the row's accounting. Not an error: another
     * attempt owns it, or the run is already terminal.
     */
    emitProviderCostOutcome(input, "skipped", status ?? "not_owned");
    return { status: "skipped", reason: "stale" };
  } catch (error) {
    console.error(
      "[mavly] inline provider cost write failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    emitProviderCostOutcome(input, "failed", "write_failed");
    return { status: "failed", reason: "write_failed" };
  }
}

function emitProviderCostOutcome(
  input: PersistInlineProviderCostInput,
  status: "recorded" | "skipped" | "unavailable" | "failed",
  reason: string,
): void {
  emitGenerationEvent("generation.provider_cost", {
    traceId: input.traceId ?? null,
    runId: input.runId,
    projectId: input.projectId,
    status,
    reason,
    attempt: input.attemptCount,
    costUsd: input.cost.known ? input.cost.costUsd : null,
    costKnown: input.cost.known,
  });
}
