/**
 * ═══ REPORTED COST, NEVER ESTIMATED ══════════════════════════════════════════
 *
 * The provider reports a per-attempt cost for some calls and `null` for others.
 * `AgentUsageTotals.costUsd` treats a missing value as zero, which is a fine
 * internal accumulator and a bad accounting number.
 *
 * ⚠️ THIS MODULE IS THE ACCOUNTING BOUNDARY. A total is `known` only when the
 * run made at least one provider attempt and EVERY attempt reported a finite,
 * non-negative cost. Otherwise the total is `null` and `costKnown` is false.
 * Nothing here invents a price, applies a rate card or reads billing data.
 */

export interface AttemptCost {
  costUsd?: number | null;
}

export interface ReportedCost {
  costUsd: number | null;
  known: boolean;
}

export function reportedCostOf(attempts: readonly AttemptCost[]): ReportedCost {
  if (attempts.length === 0) return { costUsd: null, known: false };

  let total = 0;
  for (const attempt of attempts) {
    const cost = attempt?.costUsd;
    if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) {
      return { costUsd: null, known: false };
    }
    total += cost;
  }

  return { costUsd: Math.round(total * 1_000_000) / 1_000_000, known: true };
}

/**
 * ═══ A RUN'S TOTAL, INDEPENDENT OF RETAINED EVENT HISTORY ═══════════════════
 *
 * `project_runs.provider_attempts` is a bounded list (the newest 60 records).
 * Deriving the run total from it alone silently drops the cost of every earlier
 * attempt — it can even report the total as KNOWN while an unretained attempt's
 * cost was never reported.
 *
 * This combines the cost already persisted on the run row with the attempts of the
 * current invocation, so the total survives truncation:
 *
 *   · `prior` is the row's own `reported_cost_usd` + `cost_known`;
 *   · the result is `known` only when the prior total is known AND every new
 *     attempt reported a finite, non-negative cost;
 *   · an unknown total is `null`, never a partial sum presented as a total.
 *
 * ⚠️ CALLERS MUST PASS THE PRIOR TOTAL ONCE. Passing the persisted attempts *and*
 * the prior cost would count those attempts twice.
 */
export function combineReportedCost(
  prior: ReportedCost | null | undefined,
  attempts: readonly AttemptCost[],
): ReportedCost {
  const next = reportedCostOf(attempts);
  if (!prior) return next;
  if (attempts.length === 0) return prior;
  if (!prior.known || !next.known) return { costUsd: null, known: false };
  if (prior.costUsd === null || next.costUsd === null) {
    return { costUsd: null, known: false };
  }
  return {
    costUsd: Math.round((prior.costUsd + next.costUsd) * 1_000_000) / 1_000_000,
    known: true,
  };
}
