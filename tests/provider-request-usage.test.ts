import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import type { AgentProviderAttempt } from "../src/lib/ai/agent";
import {
  providerRequestErrorClass,
  providerRequestReportedCost,
  providerRequestUsageIsUncertain,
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
  assert.equal(providerRequestUsageIsUncertain(attempt()), false);
  assert.equal(providerRequestUsageIsUncertain(attempt({ status: null })), true);
  assert.equal(providerRequestUsageIsUncertain(attempt({ errorCode: "TIMEOUT" })), true);
  assert.equal(
    providerRequestUsageIsUncertain(attempt({ failureClass: "provider_connection" })),
    true,
  );
  assert.equal(
    providerRequestUsageIsUncertain(attempt({ failureClass: "worker_deadline" })),
    true,
  );
  assert.equal(
    providerRequestUsageIsUncertain(attempt({ failureClass: "output_limit" })),
    false,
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
