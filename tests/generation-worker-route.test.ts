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

test("Vercel Cron invokes the bounded generation tick once per minute", () => {
  assert.deepEqual(vercel.crons, [
    { path: "/api/internal/generation-worker/tick", schedule: "* * * * *" },
  ]);
});

test("the tick route is bounded below the function limit and fails closed", () => {
  assert.match(route, /export const maxDuration = 300/);
  assert.match(route, /export const runtime = "nodejs"/);
  assert.match(route, /timingSafeEqual/);
  assert.match(route, /process\.env\[CRON_SECRET_ENV\]/);
  assert.match(route, /if \(!secret\) return false/);
  assert.match(route, /runGenerationWorkerOnce\(\)/);
  // No caller-supplied run, project or owner may reach the queue.
  assert.doesNotMatch(route, /searchParams/);
  assert.doesNotMatch(route, /request\.json\(\)/);
});

test("no removed worker host remains", () => {
  assert.equal(existsSync(new URL("../render.yaml", import.meta.url)), false);
  assert.equal(existsSync(new URL("../wrangler.jsonc", import.meta.url)), false);
  assert.equal(existsSync(new URL("../workers", import.meta.url)), false);
});

test("only the signed cron tick is public; other worker paths stay protected", () => {
  assert.equal(PUBLIC_API_PATHS.includes("/api/internal/generation-worker/tick"), true);
  assert.equal(apiSessionDecision("/api/internal/generation-worker/tick", false), "allow");
  assert.equal(apiSessionDecision("/api/generation/worker", false), "unauthenticated");
  assert.equal(apiSessionDecision("/api/internal/generation-worker/run", false), "unauthenticated");
});
