import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { PUBLIC_API_PATHS, apiSessionDecision } from "../src/lib/api-access";

const route = readFileSync(
  new URL("../src/app/api/internal/generation-worker/tick/route.ts", import.meta.url),
  "utf8",
);
const vercel = JSON.parse(
  readFileSync(new URL("../vercel.json", import.meta.url), "utf8"),
) as { crons?: { path: string; schedule: string }[] };
const railwayConfig = JSON.parse(
  readFileSync(new URL("../railway.generation-worker.json", import.meta.url), "utf8"),
) as {
  build?: { builder?: string; dockerfilePath?: string };
  deploy?: { healthcheckPath?: string };
};
const poller = readFileSync(
  new URL("../workers/generation-poller.mjs", import.meta.url),
  "utf8",
);

test("Vercel configuration does not declare unsupported Hobby crons", () => {
  assert.equal(vercel.crons, undefined);
});

test("Railway provides the bounded dispatcher with a health check", () => {
  assert.equal(railwayConfig.build?.builder, "DOCKERFILE");
  assert.equal(railwayConfig.build?.dockerfilePath, "workers/Dockerfile");
  assert.equal(railwayConfig.deploy?.healthcheckPath, "/health");
  assert.match(poller, /\/api\/internal\/generation-worker\/tick/);
  assert.match(poller, /CRON_SECRET/);
  assert.match(poller, /redirect: "error"/);
  assert.match(poller, /MAX_IN_FLIGHT_TICKS/);
  assert.match(poller, /LOOPBACK_HOSTNAMES\.has/);
  assert.doesNotMatch(poller, /runRemoteDispatcher/);
});

test("the production tick route is bounded and fails closed", () => {
  assert.match(route, /export const maxDuration = 300/);
  assert.match(route, /export const runtime = "nodejs"/);
  assert.match(route, /timingSafeEqual/);
  assert.match(route, /process\.env\[CRON_SECRET_ENV\]/);
  assert.match(route, /isAuthorizedExecutionHost\(\)/);
  assert.match(route, /if \(!secret\) return false/);
  assert.match(route, /runGenerationWorkerOnce\(\)/);
  assert.match(route, /if \(process\.env\.VERCEL_ENV\) return false/);
  // No caller-supplied run, project or owner may reach the queue.
  assert.doesNotMatch(route, /searchParams/);
  assert.doesNotMatch(route, /request\.json\(\)/);
});

test("no AWS, Render or Cloudflare scheduler is introduced", () => {
  assert.equal(existsSync(new URL("../render.yaml", import.meta.url)), false);
  assert.equal(existsSync(new URL("../wrangler.jsonc", import.meta.url)), false);
  assert.equal(existsSync(new URL("../src/lib/aws", import.meta.url)), false);
});

test("only the authenticated dispatcher tick is public; other worker paths stay protected", () => {
  assert.equal(PUBLIC_API_PATHS.includes("/api/internal/generation-worker/tick"), true);
  assert.equal(PUBLIC_API_PATHS.includes("/api/internal/generation-worker/provider-check"), true);
  assert.equal(apiSessionDecision("/api/internal/generation-worker/tick", false), "allow");
  assert.equal(apiSessionDecision("/api/internal/generation-worker/provider-check", false), "allow");
  assert.equal(apiSessionDecision("/api/generation/worker", false), "unauthenticated");
  assert.equal(apiSessionDecision("/api/internal/generation-worker/run", false), "unauthenticated");
});
