import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AI_PROVIDER_IDS,
  AI_MODEL_CATALOG,
  ENGINEERING_MODEL_ID,
  OPENROUTER_MODEL_CATALOG,
  resolveModel,
  resolveOpenRouterModel,
} from "../src/lib/ai/models";
import { chatCompletion, completionUsage, type ChatMessage } from "../src/lib/ai/openrouter";
import { isAiConfigured } from "../src/lib/ai/provider";
import { resetOpenRouterModelAccessCache } from "../src/lib/ai/provider-model-check";

/**
 * ═══ THE ACTIVE TEXT-GENERATION PROVIDER CONTRACT ═══════════════════════════
 *
 * OpenRouter is the only provider for website and native Android source
 * generation. These tests pin the wire contract, the catalog gate and the
 * failure classification the durable run depends on. Every response is mocked:
 * no live quota is used.
 */

const MODEL_ID = ENGINEERING_MODEL_ID;
const model = resolveModel();
const originalFetch = globalThis.fetch;
const originalApiKey = process.env.OPENROUTER_API_KEY;
const originalDefaultModel = process.env.MAVLY_DEFAULT_MODEL;
const TEST_API_KEY = "or_test_secret";

function useApiKey(value = TEST_API_KEY) {
  resetOpenRouterModelAccessCache();
  process.env.OPENROUTER_API_KEY = value;
}

function stubFetch(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
  onRequest?: (init: RequestInit | undefined) => void,
) {
  globalThis.fetch = (async (input, init) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${TEST_API_KEY}`);
    if (String(input) === "https://openrouter.ai/api/v1/models/user") {
      return new Response(JSON.stringify({ data: [{ id: MODEL_ID }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    assert.equal(String(input), "https://openrouter.ai/api/v1/chat/completions");
    onRequest?.(init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  }) as typeof fetch;
}

function restoreEnvironment() {
  resetOpenRouterModelAccessCache();
  globalThis.fetch = originalFetch;
  if (originalApiKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = originalApiKey;
  if (originalDefaultModel === undefined) delete process.env.MAVLY_DEFAULT_MODEL;
  else process.env.MAVLY_DEFAULT_MODEL = originalDefaultModel;
}

const USER: ChatMessage[] = [{ role: "user", content: "build a landing page" }];

// ── catalog and selection ───────────────────────────────────────────────────

test("the catalog contains only the exact approved engineering model", () => {
  assert.deepEqual(AI_PROVIDER_IDS, ["openrouter"]);
  assert.deepEqual(
    AI_MODEL_CATALOG.map((entry) => entry.id),
    [MODEL_ID],
    "only explicitly registered OpenRouter IDs may reach the wire",
  );
  assert.deepEqual(
    OPENROUTER_MODEL_CATALOG.map((entry) => entry.id),
    [MODEL_ID],
  );
  assert.equal(model.id, MODEL_ID);
  assert.equal(resolveOpenRouterModel().id, MODEL_ID);
  assert.equal(model.label, "DeepSeek V4.1 Flash (OpenRouter)");
  assert.equal(model.maxOutputTokens, 24_000);
});

test("MAVLY_DEFAULT_MODEL cannot override the approved engineering model", () => {
  try {
    process.env.MAVLY_DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1017";
    assert.equal(resolveModel(null, "app-generation").id, MODEL_ID);
  } finally {
    restoreEnvironment();
  }
});

test("an account that does not list the exact model is refused before generation", async () => {
  useApiKey();
  const requested: string[] = [];
  globalThis.fetch = (async (input) => {
    requested.push(String(input));
    return new Response(
      JSON.stringify({ data: [{ id: "anthropic/claude-opus-5.5" }] }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const result = await chatCompletion(resolveModel(), USER);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "CONFIGURATION");
    assert.equal(result.retryable, false);
    assert.match(result.error, /does not list deepseek\/deepseek-v4\.1-flash/);
    assert.deepEqual(requested, ["https://openrouter.ai/api/v1/models/user"]);
  } finally {
    restoreEnvironment();
  }
});

// ── configuration ───────────────────────────────────────────────────────────

test("isAiConfigured reflects OPENROUTER_API_KEY", () => {
  try {
    useApiKey();
    assert.equal(isAiConfigured(), true);
    delete process.env.OPENROUTER_API_KEY;
    assert.equal(isAiConfigured(), false);
  } finally {
    restoreEnvironment();
  }
});

test("a missing OPENROUTER_API_KEY fails closed without a network call", async () => {
  delete process.env.OPENROUTER_API_KEY;
  globalThis.fetch = (async () => {
    throw new Error("fetch must not run");
  }) as typeof fetch;

  try {
    const result = await chatCompletion(model, USER);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "CONFIGURATION");
    assert.equal(result.retryable, false);
    assert.match(result.error, /OPENROUTER_API_KEY/);
  } finally {
    restoreEnvironment();
  }
});

test("an unsupported model is rejected before any provider request", async () => {
  useApiKey();
  globalThis.fetch = (async () => {
    throw new Error("fetch must not run");
  }) as typeof fetch;

  try {
    const unsupported = { ...model, id: "freemodel/claude-opus-4.7" };
    const result = await chatCompletion(unsupported, USER);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "INVALID_REQUEST");
    assert.equal(result.retryable, false);
    assert.match(result.error, /not in Mavly's supported model catalog/);
  } finally {
    restoreEnvironment();
  }
});

// ── the request ─────────────────────────────────────────────────────────────

test("a generation uses OpenRouter auth, the catalog model and supported parameters", async () => {
  useApiKey();
  let body: Record<string, unknown> | null = null;
  stubFetch(
    200,
    {
      id: "gen-or-1",
      model: MODEL_ID,
      provider: "anthropic",
      choices: [{ message: { content: '{"files":[]}' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, cost: 0.0012 },
    },
    { "x-request-id": "req-or-1" },
    (init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    },
  );

  try {
    const result = await chatCompletion(model, USER, { maxTokens: 12_000, temperature: 0.1 });
    assert.equal(result.ok, true);
    if (!result.ok) return;

    // The transport streams: a long but progressing answer must not be aborted
    // for its total duration, and `include_usage` is what makes the final chunk
    // carry the provider's own token/cost figures.
    assert.deepEqual(body, {
      model: MODEL_ID,
      messages: USER,
      temperature: 0.1,
      max_tokens: 12_000,
      // A routing preference, not a model override: the catalog gate still
      // requires the exact canonical model.
      provider: { sort: "price" },
      usage: { include: true },
      stream: true,
      stream_options: { include_usage: true },
    });

    assert.equal(result.content, '{"files":[]}');
    assert.equal(result.model, MODEL_ID);
    assert.equal(result.finishReason, "stop");
    // A transport request id and OpenRouter's generation id are different
    // identities. The documented response `gen-…` id serves as both the
    // response and generation record id; Mavly never copies it into the request
    // id or invents an upstream attempt.
    assert.equal(result.metadata.providerRequestId, "req-or-1");
    assert.equal(result.metadata.responseId, "gen-or-1");
    assert.equal(result.metadata.generationId, "gen-or-1");
    assert.equal(result.metadata.provider, "anthropic");
    assert.equal(result.metadata.maxTokens, 12_000);
    assert.equal(result.metadata.usage.totalTokens, 18);
    assert.equal(result.metadata.usage.costUsd, 0.0012);
  } finally {
    restoreEnvironment();
  }
});

test("the adapter sends max_tokens and asks for a usage-bearing stream", async () => {
  useApiKey();
  let body: Record<string, unknown> | null = null;
  stubFetch(
    200,
    { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] },
    {},
    (init) => {
      body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    },
  );

  try {
    const result = await chatCompletion(model, USER);
    assert.equal(result.ok, true);
    assert.equal(body !== null && "max_tokens" in body, true);
    assert.equal(body !== null && "stream" in body, true, "the transport streams");
    assert.deepEqual(body?.provider, { sort: "price" });
    assert.deepEqual(body?.usage, { include: true });
    assert.deepEqual(body?.stream_options, { include_usage: true });
  } finally {
    restoreEnvironment();
  }
});

// ── failures ────────────────────────────────────────────────────────────────

test("an invalid key is a non-retryable authentication failure", async () => {
  useApiKey();
  stubFetch(401, { error: { message: "invalid api key" } });

  try {
    const result = await chatCompletion(model, USER);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "AUTHENTICATION");
    assert.equal(result.retryable, false);
  } finally {
    restoreEnvironment();
  }
});

test("a 429 carries Retry-After and remains retryable", async () => {
  useApiKey();
  stubFetch(429, { error: { message: "rate limit" } }, { "retry-after": "7" });

  try {
    const result = await chatCompletion(model, USER);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "RATE_LIMITED");
    assert.equal(result.retryable, true);
    assert.equal(result.retryAfterMs, 7_000);
  } finally {
    restoreEnvironment();
  }
});

test("a transient provider failure is classified for the existing retry policy", async () => {
  useApiKey();
  stubFetch(503, { error: { message: "temporarily unavailable" } });

  try {
    const result = await chatCompletion(model, USER);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "TRANSIENT");
    assert.equal(result.retryable, true);
  } finally {
    restoreEnvironment();
  }
});

test("a 200 error envelope is not treated as a completion", async () => {
  useApiKey();
  stubFetch(200, { error: { message: "provider error" } });

  try {
    const result = await chatCompletion(model, USER);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "PROVIDER_ERROR");
    assert.equal(result.retryable, false);
  } finally {
    restoreEnvironment();
  }
});

test("empty and truncated completions are failures, not successes", async () => {
  useApiKey();
  stubFetch(200, { choices: [{ message: { content: "" }, finish_reason: "stop" }] });
  try {
    const empty = await chatCompletion(model, USER);
    assert.equal(empty.ok, false);
    if (!empty.ok) assert.equal(empty.code, "EMPTY_COMPLETION");

    stubFetch(200, {
      choices: [{ message: { content: '{"files":[' }, finish_reason: "length" }],
      usage: { prompt_tokens: 100, completion_tokens: 24_000, total_tokens: 24_100 },
    });
    const truncated = await chatCompletion(model, USER);
    assert.equal(truncated.ok, false);
    if (truncated.ok) return;
    assert.equal(truncated.code, "OUTPUT_LIMIT");
    assert.equal(truncated.retryable, false);
  } finally {
    restoreEnvironment();
  }
});

test("an aborted request is a timeout and cancellation is not swallowed", async () => {
  useApiKey();
  globalThis.fetch = (async (input) => {
    if (String(input) === "https://openrouter.ai/api/v1/models/user") {
      return new Response(JSON.stringify({ data: [{ id: MODEL_ID }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const error = new Error("The operation was aborted");
    error.name = "AbortError";
    throw error;
  }) as typeof fetch;

  try {
    const result = await chatCompletion(model, USER, { timeoutMs: 1 });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "TIMEOUT");
    assert.equal(result.retryable, true);
  } finally {
    restoreEnvironment();
  }
});

test("provider error text never echoes the API key", async () => {
  useApiKey();
  stubFetch(502, { error: { message: `upstream rejected Bearer ${TEST_API_KEY}` } });

  try {
    const result = await chatCompletion(model, USER);
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.includes(TEST_API_KEY), false, "the key must be redacted");
    assert.match(result.error, /\[redacted\]/);
  } finally {
    restoreEnvironment();
  }
});

// ── metadata ────────────────────────────────────────────────────────────────

test("usage safely extracts token, reasoning and cost figures", () => {
  const usage = completionUsage({
    usage: {
      prompt_tokens: "10",
      completion_tokens: 20,
      total_tokens: 30,
      cost: 0.0042,
      completion_tokens_details: { reasoning_tokens: 8 },
    },
  });

  assert.deepEqual(usage, {
    promptTokens: 10,
    completionTokens: 20,
    totalTokens: 30,
    reasoningTokens: 8,
    // Not reported by this payload, so they stay absent rather than defaulting.
    cachedReadTokens: null,
    cachedWriteTokens: null,
    costUsd: 0.0042,
  });
});
