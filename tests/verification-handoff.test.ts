import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { verificationHandoffDecision } from "../src/lib/sandbox/enqueue";
import {
  VERIFICATION_MIN_CLAIM_BUDGET_MS,
  mayDestroySandboxOnFinalize,
  shouldClaimVerification,
} from "../src/lib/sandbox/state";

/**
 * Two hand-off decisions that must fail closed:
 *
 *   1. Which source state may be verified (never the pre-run baseline);
 *   2. Whether a tick that lost its lease may delete a provider sandbox.
 *
 * The decisions are pure, so this file exercises the real behavior. The two
 * source-file assertions below only guard that the orchestration still consults
 * them — they do not claim a run, a provider or a migration was exercised.
 */

const runAgent = readFileSync(
  new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
  "utf8",
);
const tick = readFileSync(
  new URL("../src/lib/sandbox/verification.ts", import.meta.url),
  "utf8",
);

// ── Which snapshot is verified ──────────────────────────────────────────────

test("a worker run with a stored result snapshot is handed to verification", () => {
  assert.deepEqual(
    verificationHandoffDecision({
      worker: true,
      resultSnapshotId: "11111111-1111-4111-8111-111111111111",
    }),
    { handoff: true },
  );
});

test("an inline run is never enqueued: no durable worker would advance it", () => {
  assert.deepEqual(
    verificationHandoffDecision({
      worker: false,
      resultSnapshotId: "11111111-1111-4111-8111-111111111111",
    }),
    { handoff: false, reason: "inline_run" },
  );
});

test("a changed run without its result snapshot skips instead of verifying the baseline", () => {
  /**
   * The baseline is a valid immutable snapshot of the PREVIOUS source. If it were
   * substituted here the build outcome would describe code this run did not
   * produce, while being reported against this run.
   */
  assert.deepEqual(
    verificationHandoffDecision({ worker: true, resultSnapshotId: null }),
    { handoff: false, reason: "snapshot_unavailable" },
  );
  assert.deepEqual(
    verificationHandoffDecision({ worker: true, resultSnapshotId: "" }),
    { handoff: false, reason: "snapshot_unavailable" },
  );
  assert.deepEqual(
    verificationHandoffDecision({ worker: false, resultSnapshotId: null }),
    { handoff: false, reason: "inline_run" },
  );
});

test("the generation path no longer falls back to the pre-run baseline", () => {
  assert.equal(/handOffVerification\([^)]*resultSnapshot \?\? baseline\)/.test(runAgent), false);
  assert.match(runAgent, /handOffVerification\(input, guard, resultSnapshot\)/);
  assert.match(runAgent, /verificationHandoffDecision\(\{/);
  assert.match(runAgent, /reason: decision\.reason/);
});

// ── Lease ownership vs. provider mutation ───────────────────────────────────

test("a tick that owns its lease may clean up the sandbox", () => {
  assert.equal(
    mayDestroySandboxOnFinalize({
      leaseLost: false,
      persistedSandboxId: "mavly-verify-abc",
    }),
    true,
  );
  assert.equal(
    mayDestroySandboxOnFinalize({ leaseLost: false, persistedSandboxId: null }),
    true,
  );
});

test("a tick that lost its lease must not delete a sandbox another attempt may own", () => {
  assert.equal(
    mayDestroySandboxOnFinalize({
      leaseLost: true,
      persistedSandboxId: "mavly-verify-abc",
    }),
    false,
  );
});

test("a sandbox created before its reference was persisted is still ours to destroy", () => {
  /**
   * The lost-lease path can happen between provider create and the stage note
   * that stores the reference. Nothing else can see that sandbox, so leaving it
   * would leak it until the provider's session lifetime expires.
   */
  assert.equal(
    mayDestroySandboxOnFinalize({ leaseLost: true, persistedSandboxId: null }),
    true,
  );
});

// ── Claim budget ────────────────────────────────────────────────────────────

test("a tick with too little budget left does not start a doomed verification claim", () => {
  assert.equal(VERIFICATION_MIN_CLAIM_BUDGET_MS, 90_000);
  assert.equal(shouldClaimVerification(89_999), false);
  assert.equal(shouldClaimVerification(90_000), true);
  assert.equal(shouldClaimVerification(200_000), true);
  assert.equal(shouldClaimVerification(Number.NaN), false);
  assert.equal(shouldClaimVerification(Number.POSITIVE_INFINITY), false);
  assert.match(tick, /if \(!shouldClaimVerification\(remaining\(\)\)\)/);
});

test("the terminal write consults the lease-ownership guard", () => {
  assert.match(tick, /mayDestroySandboxOnFinalize\(\{/);
  assert.match(tick, /persistedSandboxId: record\.sandboxId/);
  assert.match(tick, /status: mayDestroy \? \(cleanupComplete \? "confirmed" : "failed"\) : "deferred"/);
  // Cleanup failure must still never overwrite the recorded outcome.
  assert.match(tick, /completeVerification\(options\.client, \{/);
  assert.match(tick, /cleanupComplete,/);
});
