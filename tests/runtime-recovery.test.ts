import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
  decideRuntimeRecovery,
  readRuntimeRecoveryState,
  recoveryDiagnostics,
  runtimeFailureFingerprint,
  stateAfterRuntimeAttempt,
  type RuntimeRecoveryState,
} from "../src/lib/runtime-sandbox/recovery";
import type { RuntimeSandboxRecord } from "../src/lib/runtime-sandbox/types";

const SOURCE = "a".repeat(64);

function record(overrides: Partial<RuntimeSandboxRecord> = {}): RuntimeSandboxRecord {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    projectId: "demo-site",
    runId: null,
    provider: "e2b",
    sandboxId: "sbx_123",
    framework: "react_vite",
    state: "failed",
    sourceHash: SOURCE,
    syncedPaths: [],
    port: null,
    previewUrl: null,
    failureCode: "INSTALL_FAILED",
    failureReason: "Dependency installation failed.",
    logs: "npm error code ERESOLVE\nnpm error could not resolve",
    diagnostics: {},
    installMs: null,
    startupMs: null,
    commandCount: 1,
    maxLifetimeSeconds: 1800,
    createdAt: "2026-11-24T10:00:00.000Z",
    updatedAt: "2026-11-24T10:01:00.000Z",
    lastActivityAt: "2026-11-24T10:01:00.000Z",
    expiresAt: "2026-11-24T10:30:00.000Z",
    stoppedAt: "2026-11-24T10:01:00.000Z",
    ...overrides,
  };
}

function withRecovery(state: RuntimeRecoveryState): Record<string, unknown> {
  return recoveryDiagnostics({}, state);
}

test("a project that never started gets one automatic attempt", () => {
  const decision = decideRuntimeRecovery({
    record: null,
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:05:00.000Z"),
  });
  assert.equal(decision.action, "start");
  assert.equal(decision.reason, "first_start");
  assert.equal(decision.attempts, 0);
  assert.equal(decision.next.sourceHash, SOURCE);
});

test("an expired sandbox is re-provisioned, not resumed", () => {
  const decision = decideRuntimeRecovery({
    record: record({ state: "expired", failureCode: "PROVIDER_EXPIRED" }),
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:05:00.000Z"),
  });
  assert.equal(decision.action, "start");
  assert.equal(decision.reason, "expired");
});

test("two identical failures on unchanged source stop the loop", () => {
  const row = record();
  const fingerprint = runtimeFailureFingerprint(row);
  const stored: RuntimeRecoveryState = {
    attempts: 2,
    sourceHash: SOURCE,
    fingerprint,
    repeatedFailures: 2,
    lastFailureAt: "2026-11-24T10:04:00.000Z",
  };
  const decision = decideRuntimeRecovery({
    record: record({ diagnostics: withRecovery(stored) }),
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:05:00.000Z"),
  });
  assert.equal(decision.action, "exhausted");
  assert.equal(decision.reason, "identical_failure_repeated");
});

test("a different failure on the same source keeps its remaining budget", () => {
  const row = record();
  const previous: RuntimeRecoveryState = {
    attempts: 1,
    sourceHash: SOURCE,
    fingerprint: "INSTALL_FAILED|a different earlier error",
    repeatedFailures: 2,
    lastFailureAt: "2026-11-24T10:01:00.000Z",
  };
  const decision = decideRuntimeRecovery({
    record: record({ diagnostics: withRecovery(previous) }),
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:05:00.000Z"),
  });
  assert.equal(decision.action, "start");
  assert.equal(decision.reason, "failed_retry");
  assert.equal(decision.attempts, 1);
  assert.equal(decision.next.repeatedFailures, 1);
  assert.equal(runtimeFailureFingerprint(row).startsWith("INSTALL_FAILED|"), true);
});

test("the attempt budget is per source state", () => {
  const exhausted: RuntimeRecoveryState = {
    attempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
    sourceHash: SOURCE,
    fingerprint: "INSTALL_FAILED|npm error code ERESOLVE",
    repeatedFailures: 1,
    lastFailureAt: "2026-11-24T10:01:00.000Z",
  };
  const sameSource = decideRuntimeRecovery({
    record: record({ diagnostics: withRecovery(exhausted) }),
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:05:00.000Z"),
  });
  assert.equal(sameSource.action, "exhausted");

  const newSource = decideRuntimeRecovery({
    record: record({ diagnostics: withRecovery(exhausted) }),
    sourceHash: "b".repeat(64),
    nowMs: Date.parse("2026-11-24T10:05:00.000Z"),
  });
  assert.equal(newSource.action, "start");
  assert.equal(newSource.attempts, 0);
});

test("scheduling pressure waits instead of spending the budget", () => {
  const decision = decideRuntimeRecovery({
    record: record({
      failureCode: "PROVIDER_RATE_LIMITED",
      diagnostics: withRecovery({
        attempts: 1,
        sourceHash: SOURCE,
        fingerprint: null,
        repeatedFailures: 0,
        lastFailureAt: "2026-11-24T10:01:00.000Z",
      }),
    }),
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:05:00.000Z"),
  });
  assert.equal(decision.action, "wait");
  assert.equal(decision.reason, "scheduling_pressure");
  assert.equal(decision.attempts, 1);
  assert.equal(decision.retryAfterMs, 30_000);
});

test("backoff is measured from the recorded failure time", () => {
  const fingerprint = runtimeFailureFingerprint(record());
  const decision = decideRuntimeRecovery({
    record: record({
      diagnostics: withRecovery({
        attempts: 1,
        sourceHash: SOURCE,
        fingerprint,
        repeatedFailures: 1,
        lastFailureAt: "2026-11-24T10:05:00.000Z",
      }),
    }),
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:05:01.000Z"),
  });
  assert.equal(decision.action, "wait");
  assert.equal(decision.reason, "backoff");
  assert.equal(decision.retryAfterMs, 4_000);
});

test("an explicit retry restarts the budget for the same source", () => {
  const decision = decideRuntimeRecovery({
    record: record({
      diagnostics: withRecovery({
        attempts: MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
        sourceHash: SOURCE,
        fingerprint: "INSTALL_FAILED|npm error code ERESOLVE",
        repeatedFailures: 2,
        lastFailureAt: "2026-11-24T10:04:00.000Z",
      }),
    }),
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:05:00.000Z"),
    resetBudget: true,
  });
  assert.equal(decision.action, "start");
  assert.equal(decision.attempts, 0);
});

test("an attempt folds its own failure into the persisted budget exactly once", () => {
  const first = decideRuntimeRecovery({
    record: null,
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:00:00.000Z"),
  });
  const row = record();
  const afterFirst = stateAfterRuntimeAttempt({
    decision: first,
    failedRecord: row,
    nowMs: Date.parse("2026-11-24T10:01:00.000Z"),
  });
  assert.equal(afterFirst.attempts, 1);
  assert.equal(afterFirst.repeatedFailures, 1);
  assert.equal(afterFirst.fingerprint, runtimeFailureFingerprint(row));

  /** Re-reading the same row must not increment the repetition again. */
  const reread = decideRuntimeRecovery({
    record: record({ diagnostics: recoveryDiagnostics({}, afterFirst) }),
    sourceHash: SOURCE,
    nowMs: Date.parse("2026-11-24T10:01:01.000Z"),
  });
  assert.equal(reread.next.repeatedFailures, 1);

  const afterSecond = stateAfterRuntimeAttempt({
    decision: reread,
    failedRecord: row,
    nowMs: Date.parse("2026-11-24T10:01:10.000Z"),
  });
  assert.equal(afterSecond.attempts, 2);
  assert.equal(afterSecond.repeatedFailures, 2);
});

test("a stored recovery blob is bounded and tolerant of junk", () => {
  assert.deepEqual(readRuntimeRecoveryState(null), {
    attempts: 0,
    sourceHash: null,
    fingerprint: null,
    repeatedFailures: 0,
    lastFailureAt: null,
  });
  const junk = readRuntimeRecoveryState({ recovery: { attempts: -4, sourceHash: 7 } });
  assert.equal(junk.attempts, 0);
  assert.equal(junk.sourceHash, null);
});
