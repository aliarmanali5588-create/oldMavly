import { test } from "node:test";
import assert from "node:assert/strict";

import {
  openRouterResponseOriginHeaders,
  safeOpenRouterErrorCode,
  safeOpenRouterErrorMessage,
} from "../src/lib/ai/openrouter-diagnostics";
import { chatCompletion, type ChatMessage } from "../src/lib/ai/openrouter";
import { resolveModel } from "../src/lib/ai/models";

const API_KEY = "or_test_secret";
const USER_PROMPT = "build a private dashboard";
const USER: ChatMessage[] = [{ role: "user", content: USER_PROMPT }];

test("response-origin diagnostics retain only the allowlisted, safe headers", () => {
  const headers = new Headers({
    server: "cloudflare",
    via: "1.1 varnish, 1.1 google",
    "x-request-id": "00112233445566778899aabbccddeeff",
    "x-openrouter-request-id": "gen-3bhGkxlo4XFrqi",
    "openrouter-processing-id": "gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG",
    authorization: `Bearer ${API_KEY}`,
    "x-api-key": API_KEY,
    "x-customer-data": "build a private dashboard",
  });

  const result = openRouterResponseOriginHeaders(headers, API_KEY);
  assert.deepEqual(result, {
    server: "cloudflare",
    via: "1.1 varnish, 1.1 google",
    "x-request-id": "00112233445566778899aabbccddeeff",
    "x-openrouter-request-id": "gen-3bhGkxlo4XFrqi",
    "openrouter-processing-id": "gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG",
  });
  assert.equal(JSON.stringify(result).includes(API_KEY), false);
  assert.equal(JSON.stringify(result).includes("private dashboard"), false);

  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  assert.equal(
    openRouterResponseOriginHeaders(new Headers({ "x-request-id": uuid }), API_KEY)["x-request-id"],
    uuid,
  );
});

test("arbitrary text and reflected prompt fragments are marked unrecognized", () => {
  const headers = new Headers({
    "x-request-id": "build-a-dashboard-2026",
    "x-openrouter-request-id": "please build me an app",
    "openrouter-processing-id": "gen-build-dashboard-2026",
  });

  const result = openRouterResponseOriginHeaders(headers, API_KEY);
  assert.equal(result["x-request-id"], "unrecognized");
  assert.equal(result["x-openrouter-request-id"], "unrecognized");
  assert.equal(result["openrouter-processing-id"], "unrecognized");
  assert.equal(JSON.stringify(result).includes("build-a-dashboard"), false);
  assert.equal(JSON.stringify(result).includes("please build me an app"), false);
});

test("oversized request IDs are rejected without logging their contents", () => {
  const oversized = `gen-${"a".repeat(200)}`;
  const headers = new Headers({ "x-openrouter-request-id": oversized });
  const result = openRouterResponseOriginHeaders(headers, API_KEY);

  assert.equal(result["x-openrouter-request-id"], "unrecognized");
  assert.equal(JSON.stringify(result).includes(oversized), false);
});

test("control characters and unsupported formats are rejected", () => {
  const headers: Pick<Headers, "get"> = {
    get(name) {
      return name === "x-request-id" ? "gen-1234567890\u0001" : null;
    },
  };
  const result = openRouterResponseOriginHeaders(headers, API_KEY);

  assert.equal(result["x-request-id"], "unrecognized");
  assert.equal(result["x-openrouter-request-id"], null);
});

test("missing request IDs remain explicitly missing", () => {
  const result = openRouterResponseOriginHeaders(new Headers({ server: "openrouter" }), API_KEY);
  assert.equal(result["x-request-id"], null);
  assert.equal(result["x-openrouter-request-id"], null);
  assert.equal(result["openrouter-processing-id"], null);
});

test("provider error details are reduced to safe codes and fixed messages", () => {
  const payload = {
    error: {
      code: "USER_NOT_FOUND",
      message: `User not found. echoed prompt: build a private dashboard; key ${API_KEY}`,
    },
  };

  assert.equal(safeOpenRouterErrorCode(payload), "user_not_found");
  assert.equal(safeOpenRouterErrorMessage(payload), "User not found.");
  assert.equal(
    safeOpenRouterErrorMessage({ error: { message: "opaque upstream payload, including prompt" } }),
    null,
  );
  assert.equal(
    safeOpenRouterErrorCode({ error: { code: `Bearer ${API_KEY}` } }),
    null,
  );
});

test("HTTP failures emit only the sanitized response diagnostic and do not alter results", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.OPENROUTER_API_KEY;
  const originalWarn = console.warn;
  const lines: string[] = [];
  process.env.OPENROUTER_API_KEY = API_KEY;
  console.warn = (...args) => lines.push(args.map(String).join(" "));
  globalThis.fetch = (async (_input, _init) =>
    new Response(
      JSON.stringify({
        error: {
          code: "user_not_found",
          message: `User not found. echoed prompt: ${USER_PROMPT}; token ${API_KEY}`,
        },
      }),
      {
        status: 401,
        headers: {
          "content-type": "application/json",
          server: "cloudflare",
          via: "1.1 varnish",
          "x-request-id": "00112233445566778899aabbccddeeff",
          "x-openrouter-request-id": "build-a-dashboard-2026",
          "openrouter-processing-id": "gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG",
          "x-api-key": API_KEY,
        },
      },
    )) as typeof fetch;

  try {
    const result = await chatCompletion(resolveModel(), USER, { diagnosticPhase: "manifest" });
    assert.equal(result.ok, false);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^\[generation\] /);

    const event = JSON.parse(lines[0].slice("[generation] ".length)) as Record<string, unknown>;
    assert.equal(event.event, "generation.provider_response_diagnostic");
    assert.equal(event.httpStatus, 401);
    assert.equal(event.requestedModel, resolveModel().id);
    assert.equal(event.phase, "manifest");
    assert.equal(typeof event.endedAt, "string");
    assert.equal(event.server, "cloudflare");
    assert.equal(event.via, "1.1 varnish");
    assert.equal(event["x-request-id"], "00112233445566778899aabbccddeeff");
    assert.equal(event["x-openrouter-request-id"], "unrecognized");
    assert.equal(event["openrouter-processing-id"], "gen-3bhGkxlo4XFrqiabUM7NDtwDzWwG");
    assert.equal(event.providerErrorCode, "user_not_found");
    assert.equal(event.providerErrorMessage, "User not found.");
    assert.deepEqual(Object.keys(event).sort(), [
      "at",
      "endedAt",
      "event",
      "httpStatus",
      "openrouter-processing-id",
      "phase",
      "providerErrorCode",
      "providerErrorMessage",
      "requestedModel",
      "server",
      "via",
      "x-openrouter-request-id",
      "x-request-id",
    ]);
    assert.equal(lines[0].includes(API_KEY), false);
    assert.equal(lines[0].includes(USER_PROMPT), false);
    assert.equal(lines[0].includes("build-a-dashboard-2026"), false);
    assert.equal(lines[0].includes("echoed prompt"), false);
    assert.equal(lines[0].includes("x-api-key"), false);
    if (!result.ok) {
      assert.equal(result.code, "AUTHENTICATION");
      assert.equal("server" in result.metadata, false);
      assert.equal("via" in result.metadata, false);
    }
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    if (originalApiKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalApiKey;
  }
});

test("HTTP failure diagnostics explicitly mark absent request IDs", async () => {
  const originalFetch = globalThis.fetch;
  const originalApiKey = process.env.OPENROUTER_API_KEY;
  const originalWarn = console.warn;
  const lines: string[] = [];
  process.env.OPENROUTER_API_KEY = API_KEY;
  console.warn = (...args) => lines.push(args.map(String).join(" "));
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { message: "User not found." } }), {
      status: 401,
      headers: { "content-type": "application/json" },
    })) as typeof fetch;

  try {
    await chatCompletion(resolveModel(), USER, { diagnosticPhase: "manifest" });
    assert.equal(lines.length, 1);
    const event = JSON.parse(lines[0].slice("[generation] ".length)) as Record<string, unknown>;
    assert.equal(event["x-request-id"], "missing");
    assert.equal(event["x-openrouter-request-id"], "missing");
    assert.equal(event["openrouter-processing-id"], "missing");
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    if (originalApiKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalApiKey;
  }
});
