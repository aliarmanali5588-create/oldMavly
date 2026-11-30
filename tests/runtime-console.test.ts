/**
 * Pure tests for the Runtime Console contract, filters, pipeline projection,
 * usage aggregation, diagnostics and run mapping.
 *
 * ⚠️ These are static/pure unit tests. Per the repository verification policy
 * they are NOT executed by an agent; they exist for the human developer's
 * `npm test` run. No database, provider or network is contacted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  eventNameFor,
  mergeRuntimeEvents,
  redactRuntimeText,
  runtimeEventFromRow,
  sanitizeRuntimeMetadata,
  sanitizeStack,
  severityForStatus,
  type RuntimeEvent,
} from "../src/lib/runtime-console/contract";
import {
  EMPTY_RUNTIME_FILTERS,
  filterRuntimeEvents,
  hasActiveRuntimeFilters,
  parseRuntimeFilters,
} from "../src/lib/runtime-console/filters";
import {
  derivePipelineStages,
  pipelineStageLabel,
} from "../src/lib/runtime-console/pipeline";
import {
  aggregateUsage,
  summarizeUsage,
  tokensUnavailable,
  usageRowFromAttempt,
  type UsageRow,
} from "../src/lib/runtime-console/usage";
import {
  buildRuntimeFailure,
  classifyRuntimeFailure,
  parseRuntimeAttempts,
} from "../src/lib/runtime-console/diagnostics";
import {
  RUNTIME_RUN_COLUMNS,
  runtimeRunDetailFromRow,
  runtimeRunStatusFromRow,
  runtimeRunSummaryFromRow,
} from "../src/lib/runtime-console/runs";

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    run_id: "11111111-1111-4111-8111-111111111111",
    sequence: 1,
    event_type: "execution_started",
    event_name: "generation.started",
    stage: "files",
    status: "started",
    severity: "info",
    occurred_at: "2026-01-01T00:00:00.000Z",
    message_key: "execution_started",
    message_params: {},
    safe_details: {},
    evidence: {},
    metadata: {},
    locale: "en",
    target: "standard_web",
    ...overrides,
  };
  // The journal's id is `${runId}:${sequence}`; derive it unless a test is
  // deliberately exercising a mismatched id.
  if (overrides.id === undefined) {
    merged.id = `${String(merged.run_id)}:${String(merged.sequence)}`;
  }
  return merged;
}

// ── Contract ────────────────────────────────────────────────────────────────

test("runtime event: maps a persisted row and degrades honestly", () => {
  const event = runtimeEventFromRow(row());
  assert.ok(event);
  assert.equal(event.eventName, "generation.started");
  assert.equal(event.severity, "info");
  assert.equal(event.requestId, null);
  assert.equal(event.durationMs, null);
  assert.equal(runtimeEventFromRow({}), null);
  assert.equal(runtimeEventFromRow(row({ sequence: 0 })), null);
});

test("runtime event: missing console columns fall back to legacy fields", () => {
  const event = runtimeEventFromRow(
    row({
      severity: undefined,
      event_name: undefined,
      status: "failed",
      event_type: "issue_detected",
      safe_details: { errorClass: "PROVIDER_TIMEOUT" },
    }),
  );
  assert.ok(event);
  // Status is the authority: a real failure is always `error`.
  assert.equal(event.severity, "error");
  assert.equal(event.eventName, "generation.issue.detected");
  assert.equal(event.errorCode, "PROVIDER_TIMEOUT");
});

test("severity: status wins over a declared level", () => {
  assert.equal(severityForStatus("failed", "debug"), "error");
  assert.equal(severityForStatus("blocked", "info"), "error");
  assert.equal(severityForStatus("retrying"), "warn");
  assert.equal(severityForStatus("completed", "warn"), "warn");
  assert.equal(severityForStatus("completed", "error"), "info");
  assert.equal(severityForStatus("progress"), "info");
});

test("event names: provider failures split timeout from generic failure", () => {
  assert.equal(eventNameFor("provider_response_received", "failed", "PROVIDER_TIMEOUT"), "ai.request.timeout");
  assert.equal(eventNameFor("provider_response_received", "failed", "PROVIDER_HTTP_500"), "ai.request.failed");
  assert.equal(eventNameFor("provider_response_received", "completed"), "ai.request.completed");
});

test("redaction: credentials, urls, emails and connection strings never survive", () => {
  const raw =
    "failed Bearer abcdef123456 at https://openrouter.ai/x?key=1 contact dev@example.com " +
    "postgres://user:pass@host:5432/db sk-abcdefghijklmnop";
  const safe = redactRuntimeText(raw);
  assert.doesNotMatch(safe, /abcdef123456/);
  assert.doesNotMatch(safe, /openrouter\.ai/);
  assert.doesNotMatch(safe, /dev@example\.com/);
  assert.doesNotMatch(safe, /user:pass/);
  assert.doesNotMatch(safe, /sk-abcdefghijklmnop/);
});

test("metadata: forbidden keys and oversized values are dropped", () => {
  const safe = sanitizeRuntimeMetadata({
    phase: "batch",
    apiKey: "secret",
    prompt: "do things",
    body: "raw",
    nested: { ok: true },
    long: "x".repeat(2_000),
  });
  assert.equal(safe.phase, "batch");
  assert.equal(safe.apiKey, undefined);
  assert.equal(safe.prompt, undefined);
  assert.equal(safe.body, undefined);
  assert.deepEqual(safe.nested, { ok: true });
  assert.ok(typeof safe.long === "string" && (safe.long as string).length <= 500);
});

test("stack: bounded and sanitized", () => {
  const stack = sanitizeStack(
    Array.from({ length: 40 }, (_, index) => `  at frame${index} (/home/user/app/src/x.ts:1:2)`).join("\n"),
  );
  assert.ok(stack);
  assert.equal(stack!.split("\n").length, 12);
  assert.doesNotMatch(stack!, /\/home\/user/);
});

test("merge: dedup by id and order by real sequence", () => {
  const a: RuntimeEvent = runtimeEventFromRow(row({ sequence: 2 }))!;
  const b: RuntimeEvent = runtimeEventFromRow(row({ sequence: 1 }))!;
  const duplicate = { ...a, severity: "error" as const };
  const merged = mergeRuntimeEvents([a], [b, duplicate]);
  assert.deepEqual(merged.map((event) => event.sequence), [1, 2]);
  // A duplicate id is a no-op, not a replacement.
  assert.equal(merged[1]!.severity, "info");
});

// ── Filters ─────────────────────────────────────────────────────────────────

test("filters: parse known values and drop unknown ones", () => {
  const params = new URLSearchParams(
    "severity=error,warn,bogus&stage=provider&agent=coder&q=Timeout&status=failed&from=2026-01-01T00:00:00Z",
  );
  const filters = parseRuntimeFilters(params);
  assert.deepEqual(filters.severities, ["error", "warn"]);
  assert.deepEqual(filters.stages, ["provider"]);
  assert.deepEqual(filters.agents, ["coder"]);
  assert.deepEqual(filters.statuses, ["failed"]);
  assert.equal(filters.query, "timeout");
  assert.equal(filters.from, "2026-01-01T00:00:00.000Z");
  assert.ok(hasActiveRuntimeFilters(filters));
});

test("filters: matching narrows without widening", () => {
  const error = runtimeEventFromRow(row({ sequence: 1, severity: "error", stage: "provider" }))!;
  const info = runtimeEventFromRow(row({ sequence: 2, severity: "info", stage: "files" }))!;
  assert.deepEqual(
    filterRuntimeEvents([error, info], { ...EMPTY_RUNTIME_FILTERS, severities: ["error"] }).map((e) => e.sequence),
    [1],
  );
  assert.equal(filterRuntimeEvents([error, info], { ...EMPTY_RUNTIME_FILTERS, query: "provider" }).length, 1);
  assert.equal(hasActiveRuntimeFilters(EMPTY_RUNTIME_FILTERS), false);
});

// ── Pipeline ────────────────────────────────────────────────────────────────

test("pipeline: only real stages appear and the worst state wins", () => {
  const started = runtimeEventFromRow(row({ sequence: 1, stage: "provider", status: "started" }))!;
  const failed = runtimeEventFromRow(row({ sequence: 2, stage: "provider", status: "failed" }))!;
  const files = runtimeEventFromRow(row({ sequence: 3, stage: "files", status: "completed" }))!;
  const stages = derivePipelineStages([started, failed, files]);
  assert.deepEqual(stages.map((stage) => stage.stage), ["provider", "files"]);
  assert.equal(stages[0]!.status, "failed");
  assert.equal(stages[0]!.eventCount, 2);
  assert.equal(stages[1]!.status, "completed");
  assert.equal(pipelineStageLabel("provider"), "AI provider");
});

test("pipeline: no events means no stage", () => {
  assert.deepEqual(derivePipelineStages([]), []);
});

// ── Usage ───────────────────────────────────────────────────────────────────

test("usage: unknown tokens and cost never become zero", () => {
  const rows: UsageRow[] = [usageRowFromAttempt({ id: "a", role: "coder", model: "m", prompt_tokens: null })];
  const totals = aggregateUsage(rows);
  assert.equal(totals.requests, 1);
  assert.equal(totals.totalTokens.value, null);
  assert.equal(totals.totalTokens.unknownRequests, 1);
  assert.equal(totals.reportedCostUsd, null);
  assert.equal(totals.unknownCostRequests, 1);
  assert.equal(tokensUnavailable(totals), true);
});

test("usage: reported and estimated cost are never mixed", () => {
  const rows: UsageRow[] = [
    usageRowFromAttempt({ id: "a", role: "coder", model: "m", actual_cost_usd: 0.5, cost_source: "provider_reported" }),
    usageRowFromAttempt({ id: "b", role: "coder", model: "m", estimated_cost_usd: 0.25, cost_source: "rate_card" }),
  ];
  const totals = aggregateUsage(rows);
  assert.equal(totals.reportedCostUsd, 0.5);
  assert.equal(totals.estimatedCostUsd, 0.25);
  assert.equal(totals.unknownCostRequests, 0);
});

test("usage: groups by agent and model with partial token flags", () => {
  const summary = summarizeUsage([
    usageRowFromAttempt({ id: "a", role: "coder", model: "m1", total_tokens: 10, cost_source: "provider_reported", actual_cost_usd: 0.1 }),
    usageRowFromAttempt({ id: "b", role: "planner", model: "m2", total_tokens: null, cost_source: "unavailable" }),
  ]);
  assert.equal(summary.available, true);
  assert.equal(summary.overall.totalTokens.value, 10);
  assert.equal(summary.overall.totalTokens.partial, true);
  assert.equal(summary.byAgent.length, 2);
  assert.equal(summary.byModel.length, 2);
});

// ── Diagnostics ─────────────────────────────────────────────────────────────

test("diagnostics: categories map existing codes conservatively", () => {
  assert.equal(classifyRuntimeFailure("PROVIDER_RATE_LIMITED"), "rate_limit");
  assert.equal(classifyRuntimeFailure("PROVIDER_TIMEOUT"), "provider_timeout");
  assert.equal(classifyRuntimeFailure("PROVIDER_AUTH_FAILED"), "provider_auth");
  assert.equal(classifyRuntimeFailure("GENERATION_JSON_INVALID"), "json_parse");
  assert.equal(classifyRuntimeFailure("CANCELLED"), "cancelled");
  assert.equal(classifyRuntimeFailure(null), "unknown");
  assert.equal(classifyRuntimeFailure("SOMETHING_NEW"), "unknown");
});

test("diagnostics: provider attempts are parsed and bounded", () => {
  const attempts = parseRuntimeAttempts([
    { attempt: 1, phase: "batch", role: "coder", errorCode: "PROVIDER_TIMEOUT", latencyMs: 1200 },
    "not-an-object",
    { attempt: 2, status: 200 },
  ]);
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0]!.errorCode, "PROVIDER_TIMEOUT");
});

test("diagnostics: a failure report preserves the real message category", () => {
  const failure = buildRuntimeFailure({
    errorCode: "PROVIDER_RATE_LIMITED",
    errorMessage: "Provider said 429 for sk-abcdefghijklmnop",
    errorClass: "PROVIDER_RATE_LIMITED",
    errorSummary: null,
    stage: "failed",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:05.000Z",
    attemptCount: 2,
    jobAttempt: 1,
    checkpointCount: 3,
    providerAttempts: [{ attempt: 2, errorCode: "PROVIDER_RATE_LIMITED", latencyMs: 900 }],
    traceId: "a".repeat(32),
    status: "error",
  });
  assert.equal(failure.failed, true);
  assert.equal(failure.category, "rate_limit");
  assert.equal(failure.requestDurationMs, 5_000);
  assert.equal(failure.checkpoint, 3);
  assert.doesNotMatch(failure.message ?? "", /sk-abcdefghijklmnop/);
});

// ── Run mapping ─────────────────────────────────────────────────────────────

test("runs: status projection and safe column list", () => {
  assert.equal(runtimeRunStatusFromRow({ stage: "completed", status: "done" }), "completed");
  assert.equal(runtimeRunStatusFromRow({ stage: "failed", status: "error" }), "failed");
  assert.equal(runtimeRunStatusFromRow({ stage: "retry_wait" }), "retrying");
  assert.equal(runtimeRunStatusFromRow({ stage: "generating" }), "running");
  assert.equal(runtimeRunStatusFromRow({ stage: "cancelled" }), "cancelled");
  // No prompt, manifest or lease token is ever selected.
  assert.doesNotMatch(RUNTIME_RUN_COLUMNS, /prompt|generation_manifest|lease_token|provider_attempts/);
});

test("runs: missing required fields produce no summary", () => {
  assert.equal(runtimeRunSummaryFromRow({}), null);
  assert.equal(runtimeRunDetailFromRow({ id: "x" }), null);
});

test("runs: usage totals stay null when the run never reported them", () => {
  const summary = runtimeRunSummaryFromRow({
    id: "11111111-1111-4111-8111-111111111111",
    project_id: "p1",
    started_at: "2026-01-01T00:00:00.000Z",
    finished_at: "2026-01-01T00:00:10.000Z",
    stage: "completed",
    total_tokens: null,
    reported_cost_usd: null,
    cost_known: false,
  });
  assert.ok(summary);
  assert.equal(summary!.totalTokens, null);
  assert.equal(summary!.reportedCostUsd, null);
  assert.equal(summary!.durationMs, 10_000);
});
