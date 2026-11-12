import { test } from "node:test";
import assert from "node:assert/strict";

import {
  OPENROUTER_API_KEY_ENV,
  credentialFingerprint,
  normalizeOpenRouterKey,
  openRouterCredentialError,
  openRouterKeyProblem,
  readOpenRouterCredential,
} from "../src/lib/ai/credentials";
import { checkOpenRouterKey } from "../src/lib/ai/provider-key-check";

/**
 * ═══ PROVIDER CREDENTIAL HYGIENE ═════════════════════════════════════════════
 *
 * These tests pin the boundary that turns a raw environment value into either a
 * usable key or an actionable, secret-free explanation. Every provider response
 * is injected; no request leaves the process.
 *
 * The production failure they exist for is real: OpenRouter answers a paste
 * artifact, a revoked key and a deleted account with the same
 * `401 {"error":{"message":"User not found"}}`, which is why the local parser and
 * the explicit key check report different, actionable states.
 */

const KEY = "sk-or-v1-0123456789abcdef0123456789abcdef";
const originalKey = process.env[OPENROUTER_API_KEY_ENV];

function restoreEnv(): void {
  if (originalKey === undefined) delete process.env[OPENROUTER_API_KEY_ENV];
  else process.env[OPENROUTER_API_KEY_ENV] = originalKey;
}

test("paste artifacts are removed, never made part of the key", () => {
  assert.equal(normalizeOpenRouterKey(KEY), KEY);
  assert.equal(normalizeOpenRouterKey(`  ${KEY}\n`), KEY);
  assert.equal(normalizeOpenRouterKey(`"${KEY}"`), KEY);
  assert.equal(normalizeOpenRouterKey(`'${KEY}'`), KEY);
  assert.equal(normalizeOpenRouterKey(`Bearer ${KEY}`), KEY);
  assert.equal(normalizeOpenRouterKey(`"Bearer ${KEY}"`), KEY);
  assert.equal(normalizeOpenRouterKey(""), null);
  assert.equal(normalizeOpenRouterKey("   "), null);
  assert.equal(normalizeOpenRouterKey(undefined), null);
});

test("only a transport-safe value is accepted", () => {
  assert.equal(openRouterKeyProblem(KEY), null);
  // The parser does not guess the provider: a placeholder or another format is
  // sent once, and the explicit key check reports the provider's answer.
  assert.equal(openRouterKeyProblem("test-key-not-real"), null);
  assert.match(openRouterKeyProblem(`${KEY} extra`) ?? "", /whitespace/);
  assert.match(openRouterKeyProblem("abc") ?? "", /too short/);
  assert.match(openRouterKeyProblem("x".repeat(600)) ?? "", /longer/);
  assert.match(openRouterKeyProblem("sk-or-v1-café") ?? "", /characters/);
});

test("the credential state distinguishes missing, malformed and configured", () => {
  assert.equal(readOpenRouterCredential({} as unknown as NodeJS.ProcessEnv).state, "missing");

  const malformed = readOpenRouterCredential({
    [OPENROUTER_API_KEY_ENV]: "not a key",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(malformed.state, "malformed");
  assert.equal(malformed.key, null);
  assert.match(malformed.problem ?? "", /whitespace/);

  const configured = readOpenRouterCredential({
    [OPENROUTER_API_KEY_ENV]: `"${KEY}"`,
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(configured.state, "configured");
  assert.equal(configured.key, KEY);
  assert.match(configured.fingerprint ?? "", /^sha256:[0-9a-f]{12}$/);
  assert.equal(configured.fingerprint?.includes(KEY), false);
});

test("the fingerprint is stable and does not reveal the key", () => {
  const fingerprint = credentialFingerprint(KEY);
  assert.equal(fingerprint, credentialFingerprint(KEY));
  assert.notEqual(fingerprint, credentialFingerprint(`${KEY}x`));
  assert.equal(fingerprint.includes(KEY), false);
});

test("the operator sentence never echoes the secret", () => {
  const missing = openRouterCredentialError(
    readOpenRouterCredential({} as unknown as NodeJS.ProcessEnv),
  );
  assert.match(missing, /not configured/);

  const malformed = openRouterCredentialError(
    readOpenRouterCredential({
      [OPENROUTER_API_KEY_ENV]: "totally wrong",
    } as unknown as NodeJS.ProcessEnv),
  );
  assert.match(malformed, /whitespace/);
  assert.equal(malformed.includes("totally-wrong"), false);
  assert.match(malformed, /no request was sent/i);
});

function stubFetch(response: Response | (() => Promise<Response>)): typeof fetch {
  return (async () => (typeof response === "function" ? response() : response)) as typeof fetch;
}

test("the bounded key check classifies a rejected credential", async () => {
  const result = await checkOpenRouterKey(
    { [OPENROUTER_API_KEY_ENV]: KEY } as unknown as NodeJS.ProcessEnv,
    stubFetch(new Response('{"error":{"message":"User not found"}}', { status: 401 })),
  );
  assert.equal(result.status, "unauthorized");
  assert.equal(result.httpStatus, 401);
  assert.match(result.detail, /rejected/i);
  assert.equal(result.detail.includes(KEY), false);
});

test("the bounded key check accepts provider metadata without inventing values", async () => {
  const result = await checkOpenRouterKey(
    { [OPENROUTER_API_KEY_ENV]: KEY } as unknown as NodeJS.ProcessEnv,
    stubFetch(
      new Response(
        JSON.stringify({
          data: { label: "mavly-prod", is_free_tier: false, usage: 1.25, limit: 10 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    ),
  );
  assert.equal(result.status, "valid");
  assert.equal(result.label, "mavly-prod");
  assert.equal(result.isFreeTier, false);
  assert.equal(result.usageUsd, 1.25);
  assert.equal(result.limitUsd, 10);
});

test("a missing or malformed key is never sent to the provider", async () => {
  let called = false;
  const fetchImpl = (async () => {
    called = true;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const missing = await checkOpenRouterKey({} as unknown as NodeJS.ProcessEnv, fetchImpl);
  assert.equal(missing.status, "not_configured");

  const malformed = await checkOpenRouterKey(
    { [OPENROUTER_API_KEY_ENV]: "wrong key" } as unknown as NodeJS.ProcessEnv,
    fetchImpl,
  );
  assert.equal(malformed.status, "malformed");
  assert.equal(called, false);
});

test("an unreachable provider is reported as unreachable, not valid", async () => {
  const result = await checkOpenRouterKey(
    { [OPENROUTER_API_KEY_ENV]: KEY } as unknown as NodeJS.ProcessEnv,
    stubFetch(() => Promise.reject(new Error("network down"))),
  );
  assert.equal(result.status, "unreachable");
  assert.equal(result.httpStatus, null);
});

test("the environment is not mutated by a read", () => {
  process.env[OPENROUTER_API_KEY_ENV] = `"${KEY}"`;
  const credential = readOpenRouterCredential();
  assert.equal(credential.key, KEY);
  assert.equal(process.env[OPENROUTER_API_KEY_ENV], `"${KEY}"`);
  restoreEnv();
});
