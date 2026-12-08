import { test } from "node:test";
import assert from "node:assert/strict";

import {
  EXECUTOR_SILENCE_WINDOW_MS,
  assessExecutorAvailability,
  assessExecutorLiveness,
  type ExecutorTraceRow,
} from "../src/lib/generation/executor-liveness";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");

function row(overrides: Partial<ExecutorTraceRow> = {}): ExecutorTraceRow {
  return {
    dispatch_mode: "worker",
    stage: "generating",
    finished_at: null,
    claimed_at: null,
    lease_token: null,
    heartbeat_at: null,
    last_progress_at: null,
    started_at: null,
    ...overrides,
  };
}

function minutesAgo(minutes: number): string {
  return new Date(NOW - minutes * 60_000).toISOString();
}

test("a fresh worker verification proves the executor is alive even when the queue is idle", () => {
  /**
   * The 6424-minute production incident: the queue had been untouched for days,
   * so the run-trace probe declared the worker absent while the worker was in
   * fact refreshing its model-verification record on every tick.
   */
  const liveness = assessExecutorAvailability(
    {
      verificationFresh: true,
      traces: [row({ claimed_at: minutesAgo(6_424), last_progress_at: minutesAgo(6_424) })],
    },
    NOW,
  );

  assert.equal(liveness.alive, true);
  assert.equal(liveness.alive && liveness.reason, "fresh_worker_verification");
});

test("a fresh verification is not required when a run trace is recent", () => {
  const liveness = assessExecutorAvailability(
    {
      verificationFresh: false,
      traces: [row({ claimed_at: minutesAgo(2), last_progress_at: minutesAgo(1) })],
    },
    NOW,
  );

  assert.equal(liveness.alive, true);
  assert.equal(liveness.alive && liveness.reason, "recent_worker_trace");
});

test("a live lease proves the executor even without fresh verification", () => {
  const liveness = assessExecutorAvailability(
    {
      verificationFresh: false,
      traces: [row({ claimed_at: minutesAgo(120), lease_token: "lease-1" })],
    },
    NOW,
  );

  assert.equal(liveness.alive, true);
});

test("no fresh verification and a silent queue still refuses honestly", () => {
  const liveness = assessExecutorAvailability(
    {
      verificationFresh: false,
      traces: [row({ claimed_at: minutesAgo(60), last_progress_at: minutesAgo(60) })],
    },
    NOW,
  );

  assert.equal(liveness.alive, false);
  assert.equal(liveness.alive === false ? liveness.reason : null, "worker_silent");
  assert.equal(
    liveness.alive === false ? liveness.silentForMs : -1,
    60 * 60_000,
  );
  assert.ok(60 * 60_000 > EXECUTOR_SILENCE_WINDOW_MS);
});

test("an empty queue keeps the forgiving no-history answer", () => {
  const liveness = assessExecutorAvailability(
    { verificationFresh: false, traces: [] },
    NOW,
  );

  assert.equal(liveness.alive, true);
  assert.equal(liveness.alive && liveness.reason, "no_worker_history");
});

test("the underlying trace probe is unchanged for non-worker history", () => {
  const liveness = assessExecutorLiveness(
    [row({ dispatch_mode: "inline", claimed_at: minutesAgo(60) })],
    NOW,
  );

  assert.equal(liveness.alive, true);
  assert.equal(liveness.alive && liveness.reason, "no_worker_history");
});
