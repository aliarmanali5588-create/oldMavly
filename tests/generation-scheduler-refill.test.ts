import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { shouldDispatchImmediately } from "../workers/generation-poller.mjs";

const poller = readFileSync(
  new URL("../workers/generation-poller.mjs", import.meta.url),
  "utf8",
);

/**
 * ═══ WORK-CONSERVING SCHEDULER ═══════════════════════════════════════════════
 *
 * The pre-fix scheduler dispatched one tick per 60 s poll, so a four-slot worker
 * consumed at most one job per minute. These tests pin the refill predicate and
 * the safety limits around it. They do not start a worker, call the tick route or
 * touch a database.
 */

test("a completed job requests an immediate refill when a slot is free", () => {
  assert.equal(
    shouldDispatchImmediately({
      stopping: false,
      inFlight: 1,
      maxInFlight: 4,
      workCompleted: true,
    }),
    true,
  );
});

test("an empty queue waits for the poll interval", () => {
  assert.equal(
    shouldDispatchImmediately({
      stopping: false,
      inFlight: 0,
      maxInFlight: 4,
      workCompleted: false,
    }),
    false,
  );
});

test("a stopped worker or a full slot set never refills", () => {
  assert.equal(
    shouldDispatchImmediately({
      stopping: true,
      inFlight: 1,
      maxInFlight: 4,
      workCompleted: true,
    }),
    false,
  );
  assert.equal(
    shouldDispatchImmediately({
      stopping: false,
      inFlight: 4,
      maxInFlight: 4,
      workCompleted: true,
    }),
    false,
  );
});

test("only an executed job counts as work, never a broken or empty tick", () => {
  assert.match(
    poller,
    /if \(status !== "empty" && status !== "unavailable" && status !== "error"\) \{\s*state\.workTicks \+= 1;/,
  );
});

test("the tick that processed work refills through setImmediate without recursion", () => {
  assert.match(poller, /workCompleted: result\?\.workCompleted === true/);
  assert.match(poller, /setImmediate\(dispatch\)/);
  assert.doesNotMatch(poller, /state\.workTicks > workBefore/);
});

test("invokeTick returns a per-tick work signal distinct from the health result", () => {
  assert.match(poller, /return \{ healthy: status !== "unavailable" && status !== "error", workCompleted \};/);
  assert.match(poller, /const workCompleted =\s*status !== "empty" && status !== "unavailable" && status !== "error";/);
  assert.match(poller, /return \{ healthy: false, workCompleted: false \};/);
});

test("the schedule still enforces its in-flight ceiling", () => {
  assert.match(poller, /if \(state\.inFlight >= configuration\.maxInFlight\)/);
  assert.match(poller, /MAX_IN_FLIGHT_CEILING = 8/);
});
