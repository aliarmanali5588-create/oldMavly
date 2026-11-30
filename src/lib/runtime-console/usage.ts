/**
 * ═══ AI USAGE AND COST TELEMETRY ═════════════════════════════════════════════
 *
 * Grounded aggregation over rows the existing pipeline already persisted. There
 * is NO second meter, NO rate card and NO extra provider call here.
 *
 * Rules that are enforced by this module:
 *   · a missing token count is `null`, never zero;
 *   · a sum is `null` when every contributing value is unknown, and reports how
 *     many requests were unavailable when only some values were known;
 *   · provider-REPORTED cost and rate-card ESTIMATED cost are never added
 *     together and never substituted for one another;
 *   · a request with no usable cost is counted as unknown, never as free;
 *   · retries are one row per real outbound call, so the request count is the
 *     count of rows, not an invented upstream attempt count.
 *
 * Pure: no Supabase, provider or Node-only import.
 */

export interface UsageRow {
  id: string;
  runId: string | null;
  /** The real role/agent, or "unattributed" when the row has none. */
  agent: string;
  stage: string | null;
  provider: string | null;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedReadTokens: number | null;
  cachedWriteTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
  actualCostUsd: number | null;
  estimatedCostUsd: number | null;
  costSource: string | null;
  latencyMs: number | null;
  errorClass: string | null;
  startedAt: string | null;
  endedAt: string | null;
  source: "generation" | "review";
}

export interface TokenSummary {
  /** Sum of the values that were actually reported, or NULL when none were. */
  value: number | null;
  knownRequests: number;
  unknownRequests: number;
  /** True when at least one contributing request had no reported value. */
  partial: boolean;
}

export interface UsageTotals {
  requests: number;
  promptTokens: TokenSummary;
  completionTokens: TokenSummary;
  totalTokens: TokenSummary;
  reasoningTokens: TokenSummary;
  cachedReadTokens: TokenSummary;
  cachedWriteTokens: TokenSummary;
  /** Sum of provider-reported costs only. NULL when none was reported. */
  reportedCostUsd: number | null;
  /** Sum of rate-card estimates only (used only when no report exists). */
  estimatedCostUsd: number | null;
  /** Requests whose cost is genuinely unknown. They are NOT free. */
  unknownCostRequests: number;
  /** Measured AI request time only; the run's wall clock is separate. */
  durationMs: number | null;
}

export interface UsageGroup {
  key: string;
  label: string;
  totals: UsageTotals;
}

export interface UsageSummary {
  overall: UsageTotals;
  byAgent: UsageGroup[];
  byModel: UsageGroup[];
  /** True when at least one durable per-request row was found. */
  available: boolean;
}

function nonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function text(value: unknown, max = 200): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Map one `ai_usage_attempts` row without trusting optional columns. */
export function usageRowFromAttempt(row: Record<string, unknown>): UsageRow {
  return {
    id: String(row.id ?? ""),
    runId: text(row.run_id, 64),
    agent: text(row.role, 64) ?? text(row.stage, 32) ?? "unattributed",
    stage: text(row.stage, 32),
    provider: text(row.upstream_provider, 64) ?? text(row.provider, 64),
    model: text(row.model, 200),
    promptTokens: nonNegative(row.prompt_tokens),
    completionTokens: nonNegative(row.completion_tokens),
    cachedReadTokens: nonNegative(row.cached_read_tokens),
    cachedWriteTokens: nonNegative(row.cached_write_tokens),
    reasoningTokens: nonNegative(row.reasoning_tokens),
    totalTokens: nonNegative(row.total_tokens),
    actualCostUsd: nonNegative(row.actual_cost_usd),
    estimatedCostUsd: nonNegative(row.estimated_cost_usd),
    costSource: text(row.cost_source, 32),
    latencyMs: nonNegative(row.latency_ms),
    errorClass: text(row.error_class, 120),
    startedAt: text(row.started_at, 64),
    endedAt: text(row.ended_at, 64),
    source: "generation",
  };
}

/** Map one `agent_review_run_usage` row (Architect/Reviewer/Tester). */
export function usageRowFromReview(row: Record<string, unknown>): UsageRow {
  const known = row.cost_known === true;
  return {
    id: String(row.id ?? ""),
    runId: text(row.run_id, 64),
    agent: text(row.agent, 64) ?? "review",
    stage: "review",
    provider: text(row.upstream_provider, 64) ?? "openrouter",
    model: text(row.model, 200) ?? text(row.requested_model, 200),
    promptTokens: nonNegative(row.prompt_tokens),
    completionTokens: nonNegative(row.completion_tokens),
    cachedReadTokens: nonNegative(row.cached_read_tokens),
    cachedWriteTokens: nonNegative(row.cached_write_tokens),
    reasoningTokens: nonNegative(row.reasoning_tokens),
    totalTokens: nonNegative(row.total_tokens),
    actualCostUsd: known ? nonNegative(row.actual_cost_usd) : null,
    estimatedCostUsd: null,
    costSource: known ? "provider_reported" : "unavailable",
    latencyMs: nonNegative(row.latency_ms),
    errorClass: text(row.error_code, 120),
    startedAt: text(row.started_at, 64),
    endedAt: text(row.ended_at, 64),
    source: "review",
  };
}

function tokenSummary(values: Array<number | null>): TokenSummary {
  let value: number | null = null;
  let known = 0;
  let unknown = 0;
  for (const entry of values) {
    if (typeof entry === "number" && Number.isFinite(entry) && entry >= 0) {
      value = (value ?? 0) + entry;
      known += 1;
    } else {
      unknown += 1;
    }
  }
  return { value, knownRequests: known, unknownRequests: unknown, partial: unknown > 0 };
}

/**
 * Aggregate a set of real usage rows. An empty set is explicitly unavailable
 * (`requests: 0`, every total null), never a fabricated zero-spend summary.
 */
export function aggregateUsage(rows: readonly UsageRow[]): UsageTotals {
  const durations = rows
    .map((row) => row.latencyMs)
    .filter((value): value is number => typeof value === "number" && value >= 0);

  let reported: number | null = null;
  let estimated: number | null = null;
  let unknownCost = 0;

  for (const row of rows) {
    if (row.costSource === "provider_reported" && typeof row.actualCostUsd === "number") {
      reported = (reported ?? 0) + row.actualCostUsd;
    } else if (typeof row.estimatedCostUsd === "number") {
      estimated = (estimated ?? 0) + row.estimatedCostUsd;
    } else {
      unknownCost += 1;
    }
  }

  return {
    requests: rows.length,
    promptTokens: tokenSummary(rows.map((row) => row.promptTokens)),
    completionTokens: tokenSummary(rows.map((row) => row.completionTokens)),
    totalTokens: tokenSummary(rows.map((row) => row.totalTokens)),
    reasoningTokens: tokenSummary(rows.map((row) => row.reasoningTokens)),
    cachedReadTokens: tokenSummary(rows.map((row) => row.cachedReadTokens)),
    cachedWriteTokens: tokenSummary(rows.map((row) => row.cachedWriteTokens)),
    reportedCostUsd: reported === null ? null : roundUsd(reported),
    estimatedCostUsd: estimated === null ? null : roundUsd(estimated),
    unknownCostRequests: unknownCost,
    durationMs: durations.length > 0 ? durations.reduce((sum, value) => sum + value, 0) : null,
  };
}

const AGENT_ORDER = ["planner", "architect", "coder", "frontend_coder", "backend_coder", "reviewer", "tester"];

function groupLabel(key: string): string {
  return key === "unattributed" ? "Unattributed" : key;
}

function groups(rows: readonly UsageRow[], keyOf: (row: UsageRow) => string | null): UsageGroup[] {
  const buckets = new Map<string, UsageRow[]>();
  for (const row of rows) {
    const key = keyOf(row) ?? "unattributed";
    const list = buckets.get(key);
    if (list) list.push(row);
    else buckets.set(key, [row]);
  }
  return [...buckets.entries()]
    .map(([key, list]) => ({ key, label: groupLabel(key), totals: aggregateUsage(list) }))
    .sort((a, b) => {
      const ai = AGENT_ORDER.indexOf(a.key);
      const bi = AGENT_ORDER.indexOf(b.key);
      if (ai !== -1 || bi !== -1) {
        if (ai === -1) return 1;
        if (bi === -1) return -1;
        return ai - bi;
      }
      return b.totals.requests - a.totals.requests || a.key.localeCompare(b.key);
    });
}

export function summarizeUsage(rows: readonly UsageRow[]): UsageSummary {
  return {
    overall: aggregateUsage(rows),
    byAgent: groups(rows, (row) => row.agent),
    byModel: groups(rows, (row) => row.model),
    available: rows.length > 0,
  };
}

/** True when no token metric was reported by any request. */
export function tokensUnavailable(totals: UsageTotals): boolean {
  return totals.totalTokens.value === null && totals.promptTokens.value === null;
}
