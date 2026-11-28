import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  elapsedMs,
  queueWaitMs,
  runElapsedMs,
  stageTiming,
} from "../src/lib/generation/timings";
import { emitGenerationEvent, GENERATION_EVENTS } from "../src/lib/observability/events";

/**
 * Phase A instrumentation. These tests pin the measurement contract without
 * running a generation, a provider call, a database query or a worker.
 */

test("runElapsedMs spans worker invocations from durable admission to terminal write", () => {
  const admitted = "2026-11-28T10:00:00.000Z";
  const finished = "2026-11-28T10:17:30.000Z";
  assert.equal(runElapsedMs(admitted, finished), 1_050_000);
  assert.equal(queueWaitMs(admitted, "2026-11-28T10:02:00.000Z"), 120_000);
});

test("runElapsedMs is null, never zero, when either durable timestamp is missing", () => {
  assert.equal(runElapsedMs(null, "2026-11-28T10:17:30.000Z"), null);
  assert.equal(runElapsedMs("2026-11-28T10:00:00.000Z", null), null);
  assert.equal(runElapsedMs("not-a-date", "2026-11-28T10:17:30.000Z"), null);
});

test("elapsedMs and stageTiming never report negative or non-finite durations", () => {
  assert.equal(elapsedMs(100, 50), 0);
  assert.equal(elapsedMs(Number.NaN, 50), 0);
  assert.deepEqual(stageTiming("planning", 100, 250, "cold"), {
    stage: "planning",
    durationMs: 150,
    temperature: "cold",
  });
});

test("the invocation boundary event and its fields are allowlisted", () => {
  assert.ok(GENERATION_EVENTS.includes("generation.invocation"));
  const lines: string[] = [];
  const original = console.info;
  console.info = ((line: string) => {
    lines.push(line);
  }) as typeof console.info;
  try {
    emitGenerationEvent("generation.invocation", {
      traceId: "0123456789abcdef0123456789abcdef",
      runId: "11111111-1111-4111-8111-111111111111",
      workerId: "railway-worker-1",
      attempt: 2,
      status: "completed",
      invocationMs: 265_000,
      runElapsedMs: 1_050_000,
    });
  } finally {
    console.info = original;
  }
  assert.equal(lines.length, 1);
  const parsed = JSON.parse(lines[0].replace(/^\[generation\] /, ""));
  assert.equal(parsed.event, "generation.invocation");
  assert.equal(parsed.invocationMs, 265_000);
  assert.equal(parsed.runElapsedMs, 1_050_000);
  assert.equal(parsed.workerId, "railway-worker-1");
});

test("stage samples keep their batch index after forwarding", () => {
  const runAgent = readFileSync(
    new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
    "utf8",
  );
  assert.match(runAgent, /\{ batchIndex: event\.batchIndex \}/);
  assert.match(runAgent, /"manifest_persistence",/);
  assert.match(runAgent, /generation\.invocation/);
});

test("checkpoint, claim and credit settlement durations are measured", () => {
  const runAgent = readFileSync(
    new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
    "utf8",
  );
  const worker = readFileSync(
    new URL("../src/lib/generation/worker.ts", import.meta.url),
    "utf8",
  );
  const credits = readFileSync(
    new URL("../src/lib/credits/service.ts", import.meta.url),
    "utf8",
  );
  assert.match(runAgent, /durationMs: elapsedMs\(checkpointStartedAt, Date\.now\(\)\)/);
  assert.match(worker, /durationMs: claimDurationMs/);
  assert.match(credits, /durationMs: settlementMs/);
  assert.match(credits, /durationMs: releaseMs/);
});

test("no migration was introduced for Phase A telemetry", () => {
  const migrations = readFileSync(
    new URL("../supabase/migrations/63_generation_queue_capacity.sql", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(migrations, /invocationMs|runElapsedMs|generation\.invocation/);
});
