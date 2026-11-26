/**
 * ═══ ISSUE A — INLINE PROVIDER-COST PERSISTENCE ═════════════════════════════
 *
 * Two kinds of evidence, because this fix is half TypeScript and half SQL:
 *
 *   1. the pure idempotency/decision rule in `src/lib/mavly/provider-cost.ts`;
 *   2. the SQL contract of migration 77, read as TEXT — the migration is the
 *      security boundary (service-role only, owner-checked, claim-fenced,
 *      monotonic, never downgrading a known total) and nothing in this suite
 *      executes it or connects to a database.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  inlineCostDecision,
  type InlineCostDecisionInput,
} from "../src/lib/mavly/provider-cost";
import { combineReportedCost, reportedCostOf } from "../src/lib/observability/cost";
import { GENERATION_EVENTS } from "../src/lib/observability/events";

const MIGRATION = readFileSync(
  new URL("../supabase/migrations/77_inline_provider_cost.sql", import.meta.url),
  "utf8",
);

function decision(overrides: Partial<InlineCostDecisionInput> = {}): InlineCostDecisionInput {
  return {
    attemptCount: 3,
    previousAttemptCount: 1,
    cost: { costUsd: 0.42, known: true },
    previousCost: { costUsd: 0.1, known: true },
    workerOwned: false,
    ...overrides,
  };
}

// ── The decision rule ────────────────────────────────────────────────────────

test("a worker run is never written by the inline path", () => {
  const result = inlineCostDecision(decision({ workerOwned: true }));
  assert.equal(result.write, false);
  if (result.write) return;
  assert.equal(result.reason, "worker_owned");
});

test("a run with no provider call writes nothing", () => {
  const result = inlineCostDecision(decision({ attemptCount: 0 }));
  assert.equal(result.write, false);
  if (result.write) return;
  assert.equal(result.reason, "no_attempts");
});

test("a stale invocation cannot lower a newer attempt count", () => {
  const result = inlineCostDecision(
    decision({ attemptCount: 2, previousAttemptCount: 5 }),
  );
  assert.equal(result.write, false);
  if (result.write) return;
  assert.equal(result.reason, "stale");
});

test("new attempts write the cumulative total, known or not", () => {
  const known = inlineCostDecision(decision());
  assert.equal(known.write, true);
  if (!known.write) return;
  assert.deepEqual(
    { attemptCount: known.attemptCount, costUsd: known.costUsd, costKnown: known.costKnown },
    { attemptCount: 3, costUsd: 0.42, costKnown: true },
  );

  const unknown = inlineCostDecision(decision({ cost: { costUsd: null, known: false } }));
  assert.equal(unknown.write, true);
  if (!unknown.write) return;
  /** Unknown is written as unknown, never as zero. */
  assert.equal(unknown.costUsd, null);
  assert.equal(unknown.costKnown, false);
});

test("a known total is never downgraded to unknown for the same attempts", () => {
  const result = inlineCostDecision(
    decision({
      attemptCount: 4,
      previousAttemptCount: 4,
      cost: { costUsd: null, known: false },
      previousCost: { costUsd: 0.25, known: true },
    }),
  );
  assert.equal(result.write, false);
  if (result.write) return;
  assert.equal(result.reason, "known_total_preserved");
});

test("the same known value is a no-op and a corrected value is written", () => {
  const unchanged = inlineCostDecision(
    decision({
      attemptCount: 4,
      previousAttemptCount: 4,
      cost: { costUsd: 0.25, known: true },
      previousCost: { costUsd: 0.25, known: true },
    }),
  );
  assert.equal(unchanged.write, false);
  if (unchanged.write) return;
  assert.equal(unchanged.reason, "unchanged");

  const corrected = inlineCostDecision(
    decision({
      attemptCount: 4,
      previousAttemptCount: 4,
      cost: { costUsd: 0.3, known: true },
      previousCost: { costUsd: 0.25, known: true },
    }),
  );
  assert.equal(corrected.write, true);
});

test("an unknown prior total is upgraded once a cost becomes known", () => {
  const result = inlineCostDecision(
    decision({
      attemptCount: 2,
      previousAttemptCount: 2,
      cost: { costUsd: 0.5, known: true },
      previousCost: { costUsd: null, known: false },
    }),
  );
  assert.equal(result.write, true);
  if (!result.write) return;
  assert.equal(result.costUsd, 0.5);
});

// ── Aggregation across retries, resumes and truncation ───────────────────────

test("repeated terminal writes are idempotent: the same absolute total wins", () => {
  const first = combineReportedCost({ costUsd: 0.1, known: true }, [
    { costUsd: 0.05 },
    { costUsd: 0 },
  ]);
  const repeated = combineReportedCost({ costUsd: 0.1, known: true }, [
    { costUsd: 0.05 },
    { costUsd: 0 },
  ]);
  assert.deepEqual(first, repeated);
  assert.equal(first.costUsd, 0.15);
  assert.equal(first.known, true);
});

test("a run total survives evidence that is older than the retained attempt list", () => {
  /**
   * The row keeps 60 attempt records. The total is seeded from the row's own
   * persisted cost, so a truncated list cannot shrink it — which is exactly the
   * guarantee the inline write now establishes for the next invocation.
   */
  const persisted = { costUsd: 12.345678, known: true };
  const afterRetry = combineReportedCost(persisted, [{ costUsd: 0.001 }]);
  assert.equal(afterRetry.known, true);
  assert.equal(afterRetry.costUsd, 12.346678);
});

test("one unreported attempt makes the run total unknown, not smaller", () => {
  const total = combineReportedCost({ costUsd: 1.5, known: true }, [
    { costUsd: 0.25 },
    { costUsd: null },
  ]);
  assert.equal(total.costUsd, null);
  assert.equal(total.known, false);
});

test("a fresh run has no prior total: the first invocation is not 'unknown'", () => {
  const total = combineReportedCost(null, [{ costUsd: 0.02 }]);
  assert.deepEqual(total, { costUsd: 0.02, known: true });
  assert.deepEqual(reportedCostOf([]), { costUsd: null, known: false });
});

// ── The SQL contract of migration 77 ────────────────────────────────────────

test("migration 77 exposes the cost RPC to the service role only", () => {
  assert.match(MIGRATION, /create or replace function public\.record_run_provider_cost\(/);
  const grantLines = MIGRATION.split("\n").filter((line) =>
    /^grant execute on function public\.record_run_provider_cost/.test(line.trim()),
  );
  assert.deepEqual(
    grantLines.map((line) => line.trim().replace(/\s+/g, " ")),
    [
      "grant execute on function public.record_run_provider_cost(uuid, text, uuid, timestamptz, integer, numeric, boolean) to service_role;",
    ],
  );
  /** No browser role may execute it, and no owner UPDATE grant is widened. */
  assert.match(
    MIGRATION,
    /revoke all on function public\.record_run_provider_cost\([\s\S]*?from authenticated;/,
  );
  assert.doesNotMatch(MIGRATION, /grant (?:update|all)[\s\S]{0,200}to authenticated/);
  assert.doesNotMatch(MIGRATION, /reported_cost_usd[\s\S]{0,80}grant update/i);
});

test("migration 77 enforces the service role, ownership and the claim fence in SQL", () => {
  assert.match(MIGRATION, /auth\.role\(\) is distinct from 'service_role'/);
  assert.match(MIGRATION, /from public\.projects p[\s\S]{0,120}p\.user_id = p_user_id/);
  assert.match(MIGRATION, /v_run\.claimed_at <> p_claimed_at/);
  assert.match(MIGRATION, /v_run\.lease_token is not null/);
  assert.match(MIGRATION, /v_run\.finished_at is not null/);
});

test("migration 77 is monotonic and never downgrades a known total", () => {
  assert.match(MIGRATION, /if v_attempts < coalesce\(v_run\.attempt_count, 0\) then/);
  assert.match(MIGRATION, /'status', 'stale'/);
  assert.match(MIGRATION, /coalesce\(v_run\.cost_known, false\)[\s\S]{0,80}and not v_known/);
  assert.match(MIGRATION, /'kept_known'/);
  /** Unknown is NULL, and a cost is only written when it is genuinely known. */
  assert.match(MIGRATION, /v_cost := null;/);
});

test("migration 77 declares itself additive and marks the schema", () => {
  assert.match(MIGRATION, /provider_cost_schema_version\(\)/);
  assert.match(MIGRATION, /select 77;/);
  assert.match(MIGRATION, /grant execute on function public\.provider_cost_schema_version\(\) to authenticated, service_role;/);
  assert.doesNotMatch(MIGRATION, /alter table/i);
  assert.doesNotMatch(MIGRATION, /drop /i);
  assert.doesNotMatch(MIGRATION, /create table/i);
});

test("the new event is allowlisted so the write is observable without secrets", () => {
  assert.ok((GENERATION_EVENTS as readonly string[]).includes("generation.provider_cost"));
});
