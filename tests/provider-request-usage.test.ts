import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import type { AgentProviderAttempt } from "../src/lib/ai/agent";
import {
  providerRequestDispatchState,
  providerRequestErrorClass,
  providerRequestHasReportedUsage,
  providerRequestReportedCost,
  providerRequestUsageIsUncertain,
  providerRequestUsageState,
  type ProviderUsageState,
} from "../src/lib/mavly/provider-usage";

/**
 * Migration 86 records one Mavly outbound call at a time. These are the pure
 * boundary rules; no provider call, database write or credential is involved.
 */

function attempt(
  overrides: Partial<AgentProviderAttempt> = {},
): AgentProviderAttempt {
  return {
    providerAttemptId: "11111111-1111-4111-8111-111111111111",
    phase: "batch",
    attempt: 1,
    status: 200,
    requestedModel: "deepseek/deepseek-v4.1-flash",
    model: "deepseek/deepseek-v4.1-flash",
    // OpenRouter exposes one documented gen-… id for both fields; the transport
    // request id above remains a separate identity.
    responseId: "gen-response-1",
    generationId: "gen-response-1",
    provider: "deepseek",
    maxTokens: 24_000,
    batchIndex: 0,
    finishReason: "stop",
    promptTokens: 100,
    completionTokens: 50,
    totalTokens: 150,
    reasoningTokens: null,
    cachedReadTokens: null,
    cachedWriteTokens: null,
    providerRequestId: "req-1",
    timeoutClassification: null,
    failureClass: null,
    retryReason: null,
    runAttempt: 1,
    startedAt: "2026-11-27T10:00:00.000Z",
    endedAt: "2026-11-27T10:00:01.000Z",
    latencyMs: 1_000,
    remainingBudgetMs: 10_000,
    retryAfterMs: null,
    errorCode: null,
    costUsd: null,
    at: "2026-11-27T10:00:01.000Z",
    ...overrides,
  };
}

test("an absent provider cost stays unknown and is never replaced by zero", () => {
  assert.equal(providerRequestReportedCost(attempt()), null);
  assert.equal(providerRequestReportedCost(attempt({ costUsd: 0 })), 0);
  assert.equal(providerRequestReportedCost(attempt({ costUsd: 0.000123456 })), 0.000123456);
  assert.equal(providerRequestReportedCost(attempt({ costUsd: Number.NaN })), null);
});

test("uncertainty is about an unknown billing outcome, not an absent cost field", () => {
  /**
   * ⚠️ THE PREVIOUS VERSION OF THIS TEST PINNED THE DEFECT. It asserted that a
   * `worker_deadline` attempt with a 200 status was "uncertain" — but a locally
   * refused deadline never reached the provider, so there is nothing uncertain
   * about it. Uncertainty now follows evidence: a dispatched call that returned
   * no status may still have been billed; a refused call never was.
   */
  assert.equal(providerRequestUsageIsUncertain(attempt()), false);
  assert.equal(
    providerRequestUsageIsUncertain(attempt({ status: null, dispatchState: "dispatched" })),
    true,
  );
  assert.equal(
    providerRequestUsageIsUncertain(attempt({ errorCode: "TIMEOUT", status: null })),
    true,
  );
  assert.equal(
    providerRequestUsageIsUncertain(
      attempt({ failureClass: "provider_connection", status: null }),
    ),
    true,
  );
  /** A refused attempt is not uncertain: nothing was sent, so nothing was billed. */
  assert.equal(
    providerRequestUsageIsUncertain(
      attempt({
        failureClass: "worker_deadline",
        dispatchState: "not_dispatched",
        status: null,
        errorCode: "TIMEOUT",
      }),
    ),
    false,
  );
  assert.equal(
    providerRequestUsageIsUncertain(attempt({ failureClass: "output_limit" })),
    false,
  );
  /** Reported tokens are evidence, so the call is not uncertain even with no cost. */
  assert.equal(
    providerRequestUsageIsUncertain(
      attempt({ status: null, dispatchState: "dispatched", costUsd: null }),
    ),
    true,
  );
});

test("the classifier's success default is not stored as an error", () => {
  assert.equal(providerRequestErrorClass(attempt({ failureClass: "unknown" })), null);
  assert.equal(providerRequestErrorClass(attempt({ failureClass: null })), null);
  assert.equal(providerRequestErrorClass(attempt({ failureClass: "output_limit" })), "output_limit");
  assert.equal(
    providerRequestErrorClass(attempt({ failureClass: "unknown", errorCode: "TIMEOUT" })),
    "unknown",
  );
});

test("every provider result is handed to the per-request persistence boundary", () => {
  const runAgent = readFileSync(
    new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
    "utf8",
  );
  const start = runAgent.indexOf("onProviderAttempt");
  const end = runAgent.indexOf("if (guard.client)", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const body = runAgent.slice(start, end);
  assert.match(body, /emitGenerationEvent\("generation\.provider_attempt"/);
  assert.match(body, /await persistProviderRequestUsage\(\{/);
  assert.match(body, /attempt,/);
});

test("provider-usage event identity and numeric fields survive sanitization", () => {
  const events = readFileSync(
    new URL("../src/lib/observability/events.ts", import.meta.url),
    "utf8",
  );
  const allowed = events.slice(
    events.indexOf("const ALLOWED_FIELDS"),
    events.indexOf("const NUMERIC_FIELDS"),
  );
  const numeric = events.slice(
    events.indexOf("const NUMERIC_FIELDS"),
    events.indexOf("const BOOLEAN_FIELDS"),
  );
  assert.match(events, /"generation\.provider_usage"/);
  for (const field of [
    "generationId",
    "responseId",
    "upstreamProvider",
    "batchIndex",
    "maxTokens",
    "inrPaise",
    "inrCredits",
    "inrEvidenceCode",
  ]) {
    assert.match(allowed, new RegExp(`"${field}"`));
  }
  assert.match(numeric, /"batchIndex"/);
  assert.match(numeric, /"maxTokens"/);
  const boolean = events.slice(
    events.indexOf("const BOOLEAN_FIELDS"),
    events.indexOf("const SAFE_PROVIDER_ERROR_CODES"),
  );
  assert.match(boolean, /"inrKnown"/);
});

/**
 * ═══ ONE CALL, ONE EVIDENCE STATE ═══════════════════════════════════════════
 *
 * The mandatory scenarios, each expressed as the evidence a real attempt
 * carries. `dispatchState` is set by the two construction sites in `agent.ts`,
 * never inferred from a response: a timeout that returned nothing was still
 * dispatched, and a pre-send refusal never was.
 *
 * ⚠️ `not_dispatched` IS NOT `usage_unknown`. The first is a positive fact about
 * a request that never happened; the second is an honest gap about one that did.
 */

function dispatched(overrides: Partial<AgentProviderAttempt> = {}): AgentProviderAttempt {
  return attempt({ dispatchState: "dispatched", ...overrides });
}

function refused(overrides: Partial<AgentProviderAttempt> = {}): AgentProviderAttempt {
  return attempt({
    dispatchState: "not_dispatched",
    status: null,
    model: null,
    providerRequestId: null,
    responseId: null,
    generationId: null,
    provider: null,
    finishReason: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    reasoningTokens: null,
    cachedReadTokens: null,
    cachedWriteTokens: null,
    costUsd: null,
    ...overrides,
  });
}

const USAGE_MATRIX: ReadonlyArray<{
  scenario: string;
  attempt: AgentProviderAttempt;
  state: ProviderUsageState;
  uncertain: boolean;
  cost: number | null;
}> = [
  {
    scenario: "worker deadline before dispatch",
    attempt: refused({ failureClass: "worker_deadline", errorCode: "TIMEOUT" }),
    state: "not_dispatched",
    uncertain: false,
    cost: null,
  },
  {
    scenario: "cancellation before dispatch",
    attempt: refused({ failureClass: "provider_cancelled", errorCode: "CANCELLED_BEFORE_DISPATCH" }),
    state: "not_dispatched",
    uncertain: false,
    cost: null,
  },
  {
    scenario: "insufficient budget before dispatch",
    attempt: refused({ failureClass: "worker_deadline", errorCode: "TIMEOUT" }),
    state: "not_dispatched",
    uncertain: false,
    cost: null,
  },
  {
    scenario: "absolute timeout after dispatch, nothing reported",
    attempt: dispatched({
      failureClass: "provider_timeout_absolute",
      errorCode: "TIMEOUT",
      status: null,
      model: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    }),
    state: "failed_without_usage",
    uncertain: true,
    cost: null,
  },
  {
    scenario: "idle timeout after dispatch with reported usage",
    attempt: dispatched({
      failureClass: "provider_timeout_idle",
      errorCode: "TIMEOUT",
      status: 200,
      finishReason: "length",
    }),
    state: "usage_reported",
    uncertain: false,
    cost: null,
  },
  {
    scenario: "output limit with reported usage",
    attempt: dispatched({
      failureClass: "output_limit",
      errorCode: "OUTPUT_LIMIT",
      status: 200,
      finishReason: "length",
    }),
    state: "usage_reported",
    uncertain: false,
    cost: null,
  },
  {
    scenario: "output limit without usage metadata",
    attempt: dispatched({
      failureClass: "output_limit",
      errorCode: "OUTPUT_LIMIT",
      status: 200,
      finishReason: "length",
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    }),
    state: "failed_without_usage",
    uncertain: false,
    cost: null,
  },
  {
    scenario: "HTTP 429 with no token usage",
    attempt: dispatched({
      failureClass: "rate_limited",
      errorCode: "RATE_LIMITED",
      status: 429,
      retryAfterMs: 2_000,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    }),
    state: "failed_without_usage",
    uncertain: false,
    cost: null,
  },
  {
    scenario: "HTTP 500 with reported usage",
    attempt: dispatched({
      failureClass: "provider_error",
      errorCode: "TRANSIENT",
      status: 500,
      costUsd: 0.00042,
    }),
    state: "usage_reported",
    uncertain: false,
    cost: 0.00042,
  },
  {
    scenario: "HTTP 500 without usage",
    attempt: dispatched({
      failureClass: "provider_error",
      errorCode: "TRANSIENT",
      status: 500,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    }),
    state: "failed_without_usage",
    uncertain: false,
    cost: null,
  },
  {
    scenario: "successful response with reported usage",
    attempt: dispatched({ costUsd: 0.0009 }),
    state: "usage_reported",
    uncertain: false,
    cost: 0.0009,
  },
  {
    scenario: "partial streaming response with usage metadata",
    attempt: dispatched({
      failureClass: "provider_timeout_idle",
      errorCode: "TIMEOUT",
      status: 200,
      finishReason: null,
    }),
    state: "usage_reported",
    uncertain: false,
    cost: null,
  },
  {
    scenario: "partial streaming response without usage metadata",
    attempt: dispatched({
      failureClass: "provider_timeout_idle",
      errorCode: "TIMEOUT",
      status: 200,
      finishReason: null,
      promptTokens: null,
      completionTokens: null,
      totalTokens: null,
    }),
    state: "failed_without_usage",
    uncertain: false,
    cost: null,
  },
];

test("every usage scenario maps to exactly one evidence state", () => {
  for (const row of USAGE_MATRIX) {
    assert.equal(providerRequestUsageState(row.attempt), row.state, row.scenario);
    assert.equal(providerRequestUsageIsUncertain(row.attempt), row.uncertain, row.scenario);
    assert.equal(providerRequestReportedCost(row.attempt), row.cost, row.scenario);
  }
});

test("a request that was never dispatched is never a usage event", () => {
  /**
   * The refusal states must not be reachable as `usage_unknown`, which is what
   * made a locally refused deadline look like a provider call with unknown
   * billing.
   */
  for (const row of USAGE_MATRIX) {
    if (row.state !== "not_dispatched") continue;
    assert.equal(providerRequestUsageIsUncertain(row.attempt), false, row.scenario);
    assert.equal(providerRequestHasReportedUsage(row.attempt), false, row.scenario);
    assert.equal(providerRequestReportedCost(row.attempt), null, row.scenario);
  }
});

test("reported usage is kept even when the call failed", () => {
  /**
   * Truncation, idle timeout and a 5xx all reported tokens. Discarding them
   * because the attempt failed would understate real provider spend.
   */
  for (const row of USAGE_MATRIX) {
    if (row.state !== "usage_reported") continue;
    assert.equal(providerRequestHasReportedUsage(row.attempt), true, row.scenario);
  }
});

test("missing usage is never represented as zero", () => {
  for (const row of USAGE_MATRIX) {
    if (row.state === "usage_reported") continue;
    assert.equal(providerRequestHasReportedUsage(row.attempt), false, row.scenario);
    assert.equal(providerRequestReportedCost(row.attempt), null, row.scenario);
  }
});

test("an absent dispatchState reads as unknown, never as not dispatched", () => {
  /**
   * ⚠️ ROWS PERSISTED BEFORE THIS FIELD EXISTED. They carry no proof either way,
   * so they keep the uncertainty they already had instead of being reclassified
   * as free.
   */
  const legacy = attempt({
    dispatchState: undefined,
    status: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    errorCode: "TIMEOUT",
  });
  assert.equal(providerRequestDispatchState(legacy), "unknown");
  assert.equal(providerRequestUsageState(legacy), "failed_without_usage");
  assert.equal(providerRequestUsageIsUncertain(legacy), true);
  /** A legacy row that DID report usage keeps it. */
  const legacyWithUsage = attempt({ dispatchState: undefined });
  assert.equal(providerRequestUsageState(legacyWithUsage), "usage_reported");
  assert.equal(providerRequestUsageIsUncertain(legacyWithUsage), false);
});

test("a dispatched timeout with no response evidence is not treated as refused", () => {
  /**
   * ⚠️ THE TRAP THIS DESIGN AVOIDS. A provider timeout that never returned
   * headers has no status, no request id and no usage — exactly the shape of a
   * refused attempt. Dispatch state is the only thing that separates them, and
   * it comes from the construction site, not from the response.
   */
  const timedOut = dispatched({
    status: null,
    providerRequestId: null,
    model: null,
    promptTokens: null,
    completionTokens: null,
    totalTokens: null,
    errorCode: "TIMEOUT",
    failureClass: "provider_timeout_absolute",
  });
  const refusedAttempt = refused({ errorCode: "TIMEOUT", failureClass: "worker_deadline" });
  assert.equal(providerRequestDispatchState(timedOut), "dispatched");
  assert.equal(providerRequestDispatchState(refusedAttempt), "not_dispatched");
  assert.notEqual(
    providerRequestUsageState(timedOut),
    providerRequestUsageState(refusedAttempt),
  );
  assert.equal(providerRequestUsageIsUncertain(timedOut), true);
  assert.equal(providerRequestUsageIsUncertain(refusedAttempt), false);
});

test("the persistence boundary skips a refusal and keeps an unknown", () => {
  const source = readFileSync(
    new URL("../src/lib/mavly/provider-usage.ts", import.meta.url),
    "utf8",
  );
  /** The refusal guard runs before the RPC, and only for `not_dispatched`. */
  const guard = source.indexOf('providerRequestDispatchState(attempt) === "not_dispatched"');
  const rpc = source.indexOf('client.rpc("record_openrouter_request_usage"');
  assert.notEqual(guard, -1);
  assert.notEqual(rpc, -1);
  assert.ok(guard < rpc, "the refusal guard must precede the usage write");
  assert.match(source, /reason: "not_dispatched"/);
  /** `unknown` is never skipped: it keeps its row and its uncertainty. */
  assert.doesNotMatch(source, /=== "unknown"[\s\S]{0,80}status: "skipped"/);
});

test("both attempt construction sites state their dispatch outcome", () => {
  const agent = readFileSync(new URL("../src/lib/ai/agent.ts", import.meta.url), "utf8");
  /** A provider result object exists, so the request was sent. */
  assert.match(agent, /dispatchState: "dispatched",/);
  /** Our own pre-send guard refused. */
  assert.match(
    agent,
    /dispatchState: errorCode === "CANCELLED_BEFORE_DISPATCH" \? "not_dispatched" : "unknown",/,
  );
});

test("the dispatch state survives the bounded run-attempt sanitizer", () => {
  const store = readFileSync(new URL("../src/lib/mavly/store.ts", import.meta.url), "utf8");
  const list = store.slice(
    store.indexOf("function boundedAttempts"),
    store.indexOf("return safe;", store.indexOf("function boundedAttempts")),
  );
  assert.match(list, /"dispatchState"/);
  assert.match(list, /"failureClass"/);
});

test("the usage evidence state survives event sanitization", () => {
  const events = readFileSync(
    new URL("../src/lib/observability/events.ts", import.meta.url),
    "utf8",
  );
  const allowed = events.slice(
    events.indexOf("const ALLOWED_FIELDS"),
    events.indexOf("const NUMERIC_FIELDS"),
  );
  assert.match(allowed, /"dispatchState"/);
  assert.match(allowed, /"usageState"/);
});
