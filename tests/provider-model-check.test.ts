import { test } from "node:test";
import assert from "node:assert/strict";

import { ENGINEERING_MODEL_ID } from "../src/lib/ai/models";
import {
  cachedOpenRouterModelAccess,
  checkOpenRouterModelAccess,
  resetOpenRouterModelAccessCache,
} from "../src/lib/ai/provider-model-check";

const KEY = "or_test_secret";
const env = { OPENROUTER_API_KEY: KEY };

function response(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("the account model-list check recognizes only the exact approved model id", async () => {
  let requestedUrl = "";
  let authorization = "";
  const check = await checkOpenRouterModelAccess(env, async (input, init) => {
    requestedUrl = String(input);
    authorization = new Headers(init?.headers).get("authorization") ?? "";
    return response(200, {
      data: [
        { id: "anthropic/claude-opus-5.5-preview" },
        { id: ENGINEERING_MODEL_ID },
      ],
    });
  });

  assert.equal(requestedUrl, "https://openrouter.ai/api/v1/models/user");
  assert.equal(authorization, `Bearer ${KEY}`);
  assert.equal(check.modelId, "deepseek/deepseek-v4.1-flash");
  assert.equal(check.status, "available");
  assert.equal(check.verified, true);
});

test("an alternative or similar model ID does not verify the approved model", async () => {
  const check = await checkOpenRouterModelAccess(env, async () =>
    response(200, {
      data: [
        { id: "anthropic/claude-opus-5.5-preview" },
        { id: "anthropic/claude-sonnet-5.5" },
      ],
    }),
  );

  assert.equal(check.status, "unavailable");
  assert.equal(check.verified, false);
  assert.equal(check.modelId, ENGINEERING_MODEL_ID);
});

test("invalid credentials and provider failures never verify model access", async () => {
  const unauthorized = await checkOpenRouterModelAccess(env, async () =>
    response(401, { error: "unauthorized" }),
  );
  const unavailableService = await checkOpenRouterModelAccess(env, async () =>
    response(503, { error: "temporarily unavailable" }),
  );
  const malformedResponse = await checkOpenRouterModelAccess(env, async () =>
    response(200, { data: { id: ENGINEERING_MODEL_ID } }),
  );

  assert.equal(unauthorized.status, "unauthorized");
  assert.equal(unauthorized.verified, false);
  assert.equal(unavailableService.status, "provider_error");
  assert.equal(unavailableService.verified, false);
  assert.equal(malformedResponse.status, "provider_error");
  assert.equal(malformedResponse.verified, false);
});

test("a rejected key (401) and a permission refusal (403) stay distinguishable", async () => {
  /**
   * Both remain `unauthorized` so the migration-68/86 status vocabulary is
   * unchanged, but an operator must be able to tell "rotate this key" from
   * "this key is valid but not permitted". The HTTP status and the sentence
   * carry that difference; the credential never appears in either.
   */
  const rejected = await checkOpenRouterModelAccess(env, async () =>
    response(401, { error: { code: 401, message: "Missing Authentication header" } }),
  );
  const forbidden = await checkOpenRouterModelAccess(env, async () =>
    response(403, {
      error: { code: 403, message: "Only management keys can perform this operation" },
    }),
  );

  assert.equal(rejected.status, "unauthorized");
  assert.equal(rejected.httpStatus, 401);
  assert.equal(rejected.verified, false);
  assert.match(rejected.detail, /HTTP 401/);
  assert.match(rejected.detail, /invalid, revoked/);

  assert.equal(forbidden.status, "unauthorized");
  assert.equal(forbidden.httpStatus, 403);
  assert.equal(forbidden.verified, false);
  assert.match(forbidden.detail, /HTTP 403/);
  assert.match(forbidden.detail, /not permitted/);

  assert.notEqual(rejected.detail, forbidden.detail);
  for (const check of [rejected, forbidden]) {
    assert.equal(check.detail.includes(KEY), false, "the credential is never echoed");
  }
});

test("missing and malformed credentials fail locally without a provider request", async () => {
  let requestCount = 0;
  const fetchImpl: typeof fetch = async () => {
    requestCount += 1;
    return response(200, { data: [{ id: ENGINEERING_MODEL_ID }] });
  };
  const missing = await checkOpenRouterModelAccess({}, fetchImpl);
  const malformed = await checkOpenRouterModelAccess(
    { OPENROUTER_API_KEY: "bad key" },
    fetchImpl,
  );

  assert.equal(missing.status, "not_configured");
  assert.equal(malformed.status, "malformed");
  assert.equal(missing.verified, false);
  assert.equal(malformed.verified, false);
  assert.equal(requestCount, 0);
});

test("network failure remains an unverified, actionable provider outcome", async () => {
  const check = await checkOpenRouterModelAccess(env, async () => {
    throw new Error("offline");
  });

  assert.equal(check.status, "unreachable");
  assert.equal(check.verified, false);
  assert.match(check.detail, /could not be reached/);
});

test("the cached gate asks the provider once per credential, not once per attempt", async () => {
  /**
   * `chatCompletion()` runs per provider attempt. Without the cache, every
   * attempt pays an 8-second listing round trip and a transient listing failure
   * becomes a failed generation. Concurrent callers must also share one request.
   */
  resetOpenRouterModelAccessCache();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return response(200, { data: [{ id: ENGINEERING_MODEL_ID }] });
  };

  const [first, second] = await Promise.all([
    cachedOpenRouterModelAccess(env, fetchImpl),
    cachedOpenRouterModelAccess(env, fetchImpl),
  ]);
  assert.equal(first.verified, true);
  assert.equal(second.verified, true);
  assert.equal(calls, 1, "concurrent callers share one in-flight request");

  const third = await cachedOpenRouterModelAccess(env, fetchImpl);
  assert.equal(third.verified, true);
  assert.equal(calls, 1, "a cached answer is reused inside the TTL");
});

test("a rotated credential does not inherit the previous verdict", async () => {
  resetOpenRouterModelAccessCache();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return response(200, { data: [{ id: ENGINEERING_MODEL_ID }] });
  };

  await cachedOpenRouterModelAccess(env, fetchImpl);
  assert.equal(calls, 1);

  const rotated = { OPENROUTER_API_KEY: "or_rotated_secret" };
  await cachedOpenRouterModelAccess(rotated, fetchImpl);
  assert.equal(calls, 2, "a different key is a different question");
});

test("a missing key is answered locally even after a cached success", async () => {
  resetOpenRouterModelAccessCache();
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return response(200, { data: [{ id: ENGINEERING_MODEL_ID }] });
  };

  await cachedOpenRouterModelAccess(env, fetchImpl);
  assert.equal(calls, 1);

  const missing = await cachedOpenRouterModelAccess({}, fetchImpl);
  assert.equal(missing.status, "not_configured");
  assert.equal(missing.verified, false);
  assert.equal(calls, 1, "no provider call for a key that is not there");
});

test("the cached gate still refuses an account without the approved model", async () => {
  resetOpenRouterModelAccessCache();
  const check = await cachedOpenRouterModelAccess(env, async () =>
    response(200, { data: [{ id: "anthropic/claude-sonnet-5.5" }] }),
  );

  assert.equal(check.status, "unavailable");
  assert.equal(check.verified, false);
});
