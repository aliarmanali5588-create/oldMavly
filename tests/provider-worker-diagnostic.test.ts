import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync(
  new URL(
    "../src/app/api/internal/generation-worker/provider-check/route.ts",
    import.meta.url,
  ),
  "utf8",
);

const supervisor = readFileSync(
  new URL("../workers/supervisor.mjs", import.meta.url),
  "utf8",
);

const poller = readFileSync(
  new URL("../workers/generation-poller.mjs", import.meta.url),
  "utf8",
);

/**
 * ═══ HOST-SIDE CREDENTIAL DIAGNOSTIC ════════════════════════════════════════
 *
 * Static invariants only. These tests do not call the route, OpenRouter or a
 * database; they pin the properties that make an operator diagnostic safe.
 */

test("the diagnostic authenticates with the server-only tick secret", () => {
  assert.match(route, /timingSafeEqual/);
  assert.match(route, /process\.env\[CRON_SECRET_ENV\]/);
  assert.match(route, /if \(!secret\) return false/);
  assert.match(route, /UNAUTHORIZED/);
});

test("the diagnostic is limited to the Railway worker runtime", () => {
  assert.match(route, /if \(process\.env\.VERCEL_ENV\) return false/);
  assert.match(route, /isSelfHostedWorkerExecution/);
});

test("the diagnostic reports state, presence and fingerprint only", () => {
  assert.match(route, /state: credential\.state/);
  assert.match(route, /fingerprint: credential\.fingerprint/);
  assert.match(route, /present: Boolean\(process\.env\.OPENROUTER_API_KEY\?\.trim\(\)\)/);
  // The key itself must never be serialized into the answer.
  assert.doesNotMatch(route, /key:\s*credential\.key/);
});

test("the diagnostic performs the real, non-billable provider check", () => {
  assert.match(route, /checkOpenRouterKey\(\)/);
  assert.match(route, /checkOpenRouterModelAccess/);
  assert.match(route, /identity: railwayGenerationRuntimeId\(\)/);
});

test("fingerprints can be compared without treating them as secrets", () => {
  assert.match(route, /expectFingerprint/);
  assert.match(route, /FINGERPRINT_PATTERN/);
  assert.match(route, /fingerprintMatches/);
});

/**
 * A Next.js route is served by the loopback app, not by the worker's own HTTP
 * server, so registration on the worker health server must be explicit.
 */
test("the worker health server registers the diagnostic as an exact path", () => {
  assert.match(supervisor, /"\/provider-check": providerCheckHandler/);
  assert.match(supervisor, /"\/schema-check": schemaCheckHandler/);
  assert.match(poller, /extraRoutes/);
  assert.match(poller, /Object\.prototype\.hasOwnProperty\.call\(extraRoutes, pathname\)/);
  // Without extraRoutes the server still answers only /health.
  assert.match(poller, /request\.url !== "\/health"/);
});

test("the registered diagnostic authenticates before proxying", () => {
  const handler = supervisor.slice(supervisor.indexOf("const providerCheckHandler"));
  assert.match(handler, /timingSafeEqual/);
  assert.match(handler, /configuration\.secret/);
  // The proxied request uses the worker's own env secret, never a caller header.
  assert.match(handler, /authorization: `Bearer \$\{secret\}`/);
  // It targets one fixed route and refuses to follow redirects.
  assert.match(handler, /\/api\/internal\/generation-worker\/provider-check/);
  assert.match(handler, /redirect: "error"/);
  assert.match(handler, /UNAUTHORIZED/);
});

test("the supervisor has no legacy remote dispatcher path", () => {
  assert.match(supervisor, /const mode = "runtime"/);
  assert.match(supervisor, /throw new Error\("legacy_remote_dispatch_disabled"\)/);
  assert.match(supervisor, /readWorkerConfiguration\(process\.env\)/);
  assert.doesNotMatch(supervisor, /runRemoteDispatcher/);
  assert.doesNotMatch(poller, /runRemoteDispatcher/);
  assert.doesNotMatch(poller, /MAVLY_GENERATION_WORKER_ORIGIN\?\.trim\(\) \? "remote"/);
});

