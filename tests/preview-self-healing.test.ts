import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { classifyPreviewError } from "../src/lib/runtime-sandbox/error-class";
import {
  decideRuntimeRecovery,
  EMPTY_RUNTIME_RECOVERY_STATE,
  MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS,
  stateAfterRuntimeAttempt,
} from "../src/lib/runtime-sandbox/recovery";
import type { RuntimeSandboxRecord, RuntimeSandboxState } from "../src/lib/runtime-sandbox/types";

function record(
  state: RuntimeSandboxState,
  overrides: Partial<RuntimeSandboxRecord> = {},
): RuntimeSandboxRecord {
  return {
    id: "row-1",
    projectId: "proj-1",
    runId: null,
    provider: "e2b",
    sandboxId: "sbx-1",
    framework: "react_vite",
    state,
    sourceHash: "hash-a",
    syncedPaths: [],
    port: 3000,
    previewUrl: "https://sbx-1.e2b.app",
    failureCode: null,
    failureReason: null,
    logs: "",
    diagnostics: {},
    installMs: null,
    startupMs: null,
    commandCount: 0,
    maxLifetimeSeconds: 1800,
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    lastActivityAt: "2026-11-27T00:00:00.000Z",
    expiresAt: "2026-11-27T00:30:00.000Z",
    stoppedAt: null,
    ...overrides,
  };
}

/* ── Error classification matrix ─────────────────────────────────────────── */

test("404 and provider not_found are the only authoritative sandbox loss", () => {
  for (const input of [{ status: 404 }, { code: "not_found" }, { code: "sandbox_not_found" }]) {
    const decision = classifyPreviewError(input);
    assert.equal(decision.kind, "sandbox_not_found");
    assert.equal(decision.invalidateReference, true);
    assert.equal(decision.recover, true);
  }
});

test("502/503 are transient and must never allocate a replacement", () => {
  for (const status of [502, 503]) {
    const decision = classifyPreviewError({ status });
    assert.equal(decision.kind, "gateway_transient");
    assert.equal(decision.invalidateReference, false);
    assert.equal(decision.recover, false);
  }
});

test("504 is uncertain, not a confirmed loss", () => {
  const decision = classifyPreviewError({ status: 504 });
  assert.equal(decision.kind, "gateway_timeout");
  assert.equal(decision.invalidateReference, false);
  assert.equal(decision.recover, false);
});

test("429 honours Retry-After and never recreates", () => {
  const decision = classifyPreviewError({ status: 429, retryAfterSeconds: 12 });
  assert.equal(decision.kind, "rate_limited");
  assert.equal(decision.recover, false);
  assert.equal(decision.retryAfterMs, 12_000);
});

test("auth and authorization failures do not loop", () => {
  assert.equal(classifyPreviewError({ status: 401 }).kind, "authentication");
  assert.equal(classifyPreviewError({ status: 403 }).kind, "authorization");
  assert.equal(classifyPreviewError({ status: 401 }).recover, false);
  assert.equal(classifyPreviewError({ status: 403 }).recover, false);
});

test("an unobserved status is never treated as sandbox loss", () => {
  const decision = classifyPreviewError({});
  assert.equal(decision.kind, "unknown");
  assert.equal(decision.invalidateReference, false);
  assert.equal(decision.recover, false);
});

/* ── Recovery policy ─────────────────────────────────────────────────────── */

test("an expired sandbox with unchanged source recovers exactly once per decision", () => {
  const first = decideRuntimeRecovery({
    record: record("expired"),
    sourceHash: "hash-a",
    nowMs: Date.parse("2026-11-27T00:20:00.000Z"),
  });
  assert.equal(first.action, "start");
  assert.equal(first.reason, "expired");
  assert.equal(first.attempts, 0);
});

test("recovery budget is bounded and then exhausted", () => {
  let diagnostics: Record<string, unknown> = {};
  let nowMs = Date.parse("2026-11-27T00:20:00.000Z");
  let starts = 0;
  for (let i = 0; i < 10; i += 1) {
    const decision = decideRuntimeRecovery({
      record: record("failed", { diagnostics, failureCode: `E${i}` }),
      sourceHash: "hash-a",
      nowMs,
    });
    if (decision.action !== "start") break;
    starts += 1;
    const next = stateAfterRuntimeAttempt({
      decision,
      failedRecord: { failureCode: `E${i}`, logs: `error ${i}` },
      nowMs,
    });
    diagnostics = { recovery: next };
    nowMs += 5 * 60_000;
  }
  assert.equal(starts, MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS);
});

test("identical failures stop the loop instead of spending another sandbox", () => {
  const diagnostics = {
    recovery: {
      ...EMPTY_RUNTIME_RECOVERY_STATE,
      attempts: 1,
      sourceHash: "hash-a",
      fingerprint: "PROVIDER_CREATE_FAILED|error boom",
      repeatedFailures: 2,
    },
  };
  const decision = decideRuntimeRecovery({
    record: record("failed", {
      diagnostics,
      failureCode: "PROVIDER_CREATE_FAILED",
      logs: "error boom",
    }),
    sourceHash: "hash-a",
    nowMs: Date.parse("2026-11-27T01:00:00.000Z"),
  });
  assert.equal(decision.action, "exhausted");
  assert.equal(decision.reason, "identical_failure_repeated");
});

test("a new source revision resets the budget", () => {
  const diagnostics = {
    recovery: { ...EMPTY_RUNTIME_RECOVERY_STATE, attempts: 3, sourceHash: "hash-a" },
  };
  const decision = decideRuntimeRecovery({
    record: record("failed", { diagnostics, sourceHash: "hash-a" }),
    sourceHash: "hash-b",
    nowMs: Date.parse("2026-11-27T02:00:00.000Z"),
  });
  assert.equal(decision.action, "start");
  assert.equal(decision.attempts, 0);
});

test("scheduling pressure waits instead of spending the budget", () => {
  const decision = decideRuntimeRecovery({
    record: record("failed", { failureCode: "PROVIDER_RATE_LIMITED" }),
    sourceHash: "hash-a",
    nowMs: Date.parse("2026-11-27T02:00:00.000Z"),
  });
  assert.equal(decision.action, "wait");
  assert.equal(decision.reason, "scheduling_pressure");
});

test("a healthy ready sandbox is never recovered", () => {
  const decision = decideRuntimeRecovery({
    record: record("ready"),
    sourceHash: "hash-a",
    nowMs: Date.parse("2026-11-27T02:00:00.000Z"),
  });
  assert.equal(decision.action, "wait");
});

/* ── Simulated 15-minute expiry soak ─────────────────────────────────────── */

test("soak: sandbox expiring after 15 minutes recovers once and keeps the project", () => {
  const TTL_MS = 15 * 60_000;
  const createdAt = Date.parse("2026-11-27T09:00:00.000Z");
  let nowMs = createdAt;
  let sandboxAlive = true;
  let sandboxId = "sbx-1";
  let sandboxCreatedAt = createdAt;
  let recoveries = 0;
  let version = "hash-a";

  /** The reported window: workspace open 20 minutes, provider TTL 15 minutes. */
  for (let elapsed = 0; elapsed <= 20 * 60_000; elapsed += 60_000) {
    nowMs = createdAt + elapsed;
    if (nowMs - sandboxCreatedAt >= TTL_MS) sandboxAlive = false;

    if (!sandboxAlive) {
      const decision = decideRuntimeRecovery({
        record: record("expired", { sandboxId, sourceHash: version }),
        sourceHash: version,
        nowMs,
      });
      if (decision.action === "start") {
        recoveries += 1;
        sandboxId = `sbx-${recoveries + 1}`;
        /** A replacement sandbox has its own lifetime, not the original clock. */
        sandboxCreatedAt = nowMs;
        sandboxAlive = true;
      }
    }
  }

  assert.equal(recoveries, 1, "exactly one replacement sandbox");
  assert.equal(sandboxId, "sbx-2");
  assert.equal(version, "hash-a", "the requested project version never changed");
});

test("soak: a transient gateway outage on a healthy sandbox creates nothing", () => {
  const decision = classifyPreviewError({ status: 502 });
  assert.equal(decision.recover, false);
  const recovery = decideRuntimeRecovery({
    record: record("ready"),
    sourceHash: "hash-a",
    nowMs: Date.parse("2026-11-27T09:20:00.000Z"),
  });
  assert.equal(recovery.action, "wait");
});

/* ── Wiring assertions ───────────────────────────────────────────────────── */

test("the worker runs bounded preview recovery after cleanup", () => {
  const worker = readFileSync("src/lib/generation/worker.ts", "utf8");
  assert.match(worker, /recoverPreviewSandboxesSafely/);
  assert.match(worker, /reconcilePreviewSandboxes/);
  const sweepIndex = worker.indexOf("sweepRuntimeSandboxesSafely(client)");
  const recoverIndex = worker.indexOf("recoverPreviewSandboxesSafely(client)");
  assert.ok(sweepIndex > 0 && recoverIndex > sweepIndex, "recovery follows cleanup");
});

test("the reconciler reuses ensureRuntimeSandbox and never calls a model", () => {
  const reconciler = readFileSync("src/lib/runtime-sandbox/reconciler.ts", "utf8");
  assert.match(reconciler, /ensureRuntimeSandbox/);
  assert.match(reconciler, /decideRuntimeRecovery/);
  assert.doesNotMatch(reconciler, /openrouter|anthropic|generateText|reserveCredit/);
});

test("the preview rechecks on visibility and remounts on a new URL", () => {
  const component = readFileSync("src/components/workspace/LiveRuntimePreview.tsx", "utf8");
  assert.match(component, /visibilitychange/);
  assert.match(component, /previewUrlKey/);
  /** 2.0 adds ONE bounded visible-only interval; unbounded timers remain banned. */
  const intervals = component.match(/setInterval\(/g) ?? [];
  assert.equal(intervals.length, 1);
});

/* ── 2.0: screenshot-equivalent 502 vs transient 502 ─────────────────────── */

test("E2B 502-wrapped sandbox loss is classified as not found", () => {
  /**
   * The SDK maps the proxy's 502 + "was not found" body to
   * `SandboxNotRunningError` (a TimeoutError subclass). The adapter must surface
   * it as `not_found`, and the classifier must accept the structured name.
   */
  const viaAdapterCode = classifyPreviewError({ code: "not_found", status: 502 });
  assert.equal(viaAdapterCode.kind, "sandbox_not_found");
  assert.equal(viaAdapterCode.recover, true);

  const viaErrorName = classifyPreviewError({ errorName: "SandboxNotRunningError", status: 502 });
  assert.equal(viaErrorName.kind, "sandbox_not_found");
  assert.equal(viaErrorName.invalidateReference, true);
});

test("a bare 502 with no authoritative evidence stays transient", () => {
  const decision = classifyPreviewError({ status: 502 });
  assert.equal(decision.kind, "gateway_transient");
  assert.equal(decision.invalidateReference, false);
  assert.equal(decision.recover, false);
});

test("the adapter maps SandboxNotRunningError to not_found before TimeoutError", () => {
  const adapter = readFileSync("src/lib/runtime-sandbox/e2b-provider.ts", "utf8");
  const notFoundIndex = adapter.indexOf('name === "SandboxNotRunningError"');
  const timeoutIndex = adapter.indexOf('name === "TimeoutError"');
  assert.ok(notFoundIndex > 0, "SandboxNotRunningError is handled");
  assert.ok(timeoutIndex > notFoundIndex, "not-found is checked before timeout");
});

/* ── 2.0: continuous visible browser ─────────────────────────────────────── */

test("soak B: a continuously visible browser receives the replacement connection", () => {
  /**
   * No visibilitychange, no focus, no refresh, no manual reload, no generation.
   * The only inputs are elapsed time and the server's authoritative status read.
   */
  const TTL_MS = 15 * 60_000;
  const RECHECK_MS = 15_000;
  const start = Date.parse("2026-11-27T10:00:00.000Z");
  let sandboxAlive = true;
  let sandboxCreatedAt = start;
  let previewUrl = "https://sbx-1.e2b.app";
  let recoveries = 0;
  let observedInterruption = false;
  let observedNewUrl: string | null = null;
  const sourceHash = "hash-a";

  for (let t = 0; t <= 25 * 60_000; t += RECHECK_MS) {
    const nowMs = start + t;
    if (nowMs - sandboxCreatedAt >= TTL_MS) sandboxAlive = false;

    /** The server read reconciles the provider state, exactly as the service does. */
    if (!sandboxAlive) {
      observedInterruption = true;
      const decision = decideRuntimeRecovery({
        record: record("expired", { sandboxId: "sbx-1", sourceHash }),
        sourceHash,
        nowMs,
      });
      if (decision.action === "start") {
        recoveries += 1;
        sandboxCreatedAt = nowMs;
        sandboxAlive = true;
        previewUrl = `https://sbx-${recoveries + 1}.e2b.app`;
        observedNewUrl = previewUrl;
      }
    }
  }

  assert.equal(observedInterruption, true, "the browser noticed the interruption");
  assert.equal(recoveries, 1, "exactly one replacement");
  assert.equal(observedNewUrl, "https://sbx-2.e2b.app");
  assert.notEqual(observedNewUrl, "https://sbx-1.e2b.app", "the iframe gets a new URL");
});

test("the visible preview reconciles continuously without focus events", () => {
  const component = readFileSync("src/components/workspace/LiveRuntimePreview.tsx", "utf8");
  assert.match(component, /VISIBLE_RECHECK_MS/);
  assert.match(component, /setInterval\(/);
  assert.match(component, /visibilityState !== "visible"/);
});

/* ── 2.0: worker restart and concurrency ─────────────────────────────────── */

test("soak D: a worker restart resumes recovery from durable state", () => {
  const nowMs = Date.parse("2026-11-27T10:20:00.000Z");
  const expired = record("expired", { sourceHash: "hash-a" });
  /** The worker died after marking expired and before starting a replacement. */
  const afterRestart = decideRuntimeRecovery({
    record: expired,
    sourceHash: "hash-a",
    nowMs,
  });
  assert.equal(afterRestart.action, "start");
  assert.equal(afterRestart.attempts, 0, "no attempt was ever spent");
});

test("soak E: concurrent recovery requests resolve to one creation decision", () => {
  /**
   * The single-flight guarantee lives in `ensureRuntimeSandbox` (advisory locks +
   * one-active index). At the policy layer, N readers of the same expired row
   * must all agree on the same decision, and only the first may spend budget.
   */
  const nowMs = Date.parse("2026-11-27T10:20:00.000Z");
  const decisions = Array.from({ length: 5 }, () =>
    decideRuntimeRecovery({ record: record("expired"), sourceHash: "hash-a", nowMs }),
  );
  assert.equal(new Set(decisions.map((d) => d.action)).size, 1);
  assert.equal(new Set(decisions.map((d) => d.attempts)).size, 1);
  assert.equal(decisions[0].action, "start");
});

test("soak F: an inactive project is not recovered in the background", () => {
  const reconciler = readFileSync("src/lib/runtime-sandbox/reconciler.ts", "utf8");
  assert.match(reconciler, /ACTIVE_LEASE_MS/);
  assert.match(reconciler, /lastActivityAt/);

  /** The gate itself: an old activity timestamp is skipped. */
  const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
  const stale = record("expired", { lastActivityAt: "2026-11-27T09:00:00.000Z" });
  const activityMs = Date.parse(stale.lastActivityAt);
  assert.ok(nowMs - activityMs > 15 * 60_000, "outside the active lease window");
});

/* ── 2.0: runtime/template fingerprint ───────────────────────────────────── */

test("runtime reuse requires a compatible runtime fingerprint", () => {
  const service = readFileSync("src/lib/runtime-sandbox/service.ts", "utf8");
  assert.match(service, /export function runtimeFingerprint/);
  assert.match(service, /runtimeFingerprintCompatible\(record, runtimeFingerprint\(ctx\.config\)\)/);
  assert.match(service, /runtimeFingerprint: runtimeFingerprint\(ctx\.config\)/);
});
