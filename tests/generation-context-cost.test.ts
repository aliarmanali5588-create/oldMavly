import { test } from "node:test";
import assert from "node:assert/strict";

import { cumulativeProviderAttempts } from "../src/lib/ai/agent";
import { combineReportedCost, reportedCostOf } from "../src/lib/observability/cost";
import {
  elapsedMs,
  executionTemperature,
  queueWaitMs,
  stageTiming,
} from "../src/lib/generation/timings";
import {
  repairFailureFingerprint,
  repairFingerprintFromSummary,
  repairSummaryWithFingerprint,
  shouldSkipDuplicateRepair,
} from "../src/lib/sandbox/repair";

/**
 * Accounting and measurement rules:
 *
 *   · the provider-attempt ceiling belongs to the durable RUN, so a retry/resume
 *     cannot reset it;
 *   · a run's cost survives the truncation of its detailed attempt history;
 *   · an unknown cost stays unknown instead of becoming a partial sum;
 *   · durations are measurements, and queue wait is not execution time;
 *   · an identical repair against unchanged evidence is not paid for twice.
 */

// ── Cumulative provider-attempt accounting ──────────────────────────────────

test("the attempt counter is cumulative across invocations", () => {
  assert.equal(cumulativeProviderAttempts({ runAttemptOffset: 0, usage: { attempts: 0 } }), 0);
  assert.equal(cumulativeProviderAttempts({ runAttemptOffset: 5, usage: { attempts: 0 } }), 5);
  assert.equal(cumulativeProviderAttempts({ runAttemptOffset: 5, usage: { attempts: 3 } }), 8);
  // A negative or non-finite offset can never make the ceiling easier to reach.
  assert.equal(cumulativeProviderAttempts({ runAttemptOffset: -4, usage: { attempts: 2 } }), 2);
});

test("a continuation that inherits a full budget is refused, not reset", () => {
  const ceiling = 12;
  const resumed = { runAttemptOffset: 12, usage: { attempts: 0 } };
  assert.ok(cumulativeProviderAttempts(resumed) >= ceiling);
  const partway = { runAttemptOffset: 4, usage: { attempts: 4 } };
  assert.ok(cumulativeProviderAttempts(partway) < ceiling);
});

// ── Run-level cost ──────────────────────────────────────────────────────────

test("a known prior total plus known attempts stays a known total", () => {
  const combined = combineReportedCost({ costUsd: 0.1, known: true }, [
    { costUsd: 0.05 },
    { costUsd: 0.02 },
  ]);
  assert.deepEqual(combined, { costUsd: 0.17, known: true });
});

test("one unreported attempt makes the run total unknown, never partial", () => {
  assert.deepEqual(combineReportedCost({ costUsd: 0.1, known: true }, [{ costUsd: null }]), {
    costUsd: null,
    known: false,
  });
  assert.deepEqual(
    combineReportedCost({ costUsd: null, known: false }, [{ costUsd: 0.1 }]),
    { costUsd: null, known: false },
  );
});

test("a run with no prior cost is priced from its own attempts", () => {
  assert.deepEqual(combineReportedCost(null, [{ costUsd: 0.03 }]), {
    costUsd: 0.03,
    known: true,
  });
  assert.deepEqual(combineReportedCost(null, []), { costUsd: null, known: false });
});

test("an older attempt that left the retained history does not vanish from the total", () => {
  /**
   * `provider_attempts` keeps the newest 60 records. The prior total is what makes
   * the sum survive that truncation; deriving it from the retained list alone
   * would report only the surviving attempts.
   */
  const prior = { costUsd: 1.5, known: true }; // already includes 70 earlier calls
  const retained = [{ costUsd: 0.2 }];
  assert.equal(reportedCostOf(retained).costUsd, 0.2);
  assert.equal(combineReportedCost(prior, retained).costUsd, 1.7);
});

test("an empty invocation leaves the prior total untouched", () => {
  const prior = { costUsd: 0.4, known: true };
  assert.deepEqual(combineReportedCost(prior, []), prior);
});

// ── Timings ─────────────────────────────────────────────────────────────────

test("durations are measured and never negative or NaN", () => {
  assert.equal(elapsedMs(1_000, 1_500), 500);
  assert.equal(elapsedMs(1_500, 1_000), 0);
  assert.equal(elapsedMs(Number.NaN, 1_000), 0);
});

test("queue wait is separate from execution and unknown when unmeasurable", () => {
  assert.equal(
    queueWaitMs("2026-01-01T00:00:00.000Z", "2026-01-01T00:00:45.000Z"),
    45_000,
  );
  assert.equal(queueWaitMs(null, "2026-01-01T00:00:45.000Z"), null);
  assert.equal(queueWaitMs("not a date", "2026-01-01T00:00:45.000Z"), null);
});

test("cold and warm execution are distinguishable", () => {
  assert.equal(executionTemperature({ completedPathCount: 0, nextBatchIndex: 0 }), "cold");
  assert.equal(executionTemperature({ resume: false, completedPathCount: 0 }), "cold");
  assert.equal(executionTemperature({ completedPathCount: 3 }), "warm");
  assert.equal(executionTemperature({ completedPathCount: 0, nextBatchIndex: 2 }), "warm");
  assert.equal(executionTemperature({ resume: true, completedPathCount: 0 }), "warm");
});

test("a stage sample carries the measured duration and the path, nothing else", () => {
  const sample = stageTiming("batch", 2_000, 3_250, "warm");
  assert.deepEqual(sample, { stage: "batch", durationMs: 1_250, temperature: "warm" });
});

// ── Duplicate repair detection ──────────────────────────────────────────────

const SOURCE_HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);

test("the repair fingerprint is deterministic and stable across volatile values", () => {
  const first = repairFailureFingerprint({
    errorClass: "build_failed",
    sourceHash: SOURCE_HASH,
    diagnostics: [
      "Error: Module not found: Can't resolve './Widget'",
      "at ./app/page.tsx:12:9",
      "Build failed in 1234 ms (pid 8823, port 3000)",
      "2026-01-02T03:04:05.000Z",
    ],
  });
  const second = repairFailureFingerprint({
    errorClass: "build_failed",
    sourceHash: SOURCE_HASH,
    diagnostics: [
      "Error: Module not found: Can't resolve './Widget'",
      "at ./app/page.tsx:48:2",
      "Build failed in 9012 ms (pid 4242, port 4311)",
      "2026-02-07T09:10:11.000Z",
    ],
  });
  assert.equal(first, second);
  assert.equal(first.length, 64);
});

test("changed evidence or changed source permits a new repair", () => {
  const base = {
    errorClass: "build_failed",
    sourceHash: SOURCE_HASH,
    diagnostics: ["Error: Module not found: Can't resolve './Widget'"],
  };
  const baseFingerprint = repairFailureFingerprint(base);
  assert.notEqual(
    repairFailureFingerprint({ ...base, sourceHash: OTHER_HASH }),
    baseFingerprint,
  );
  assert.notEqual(
    repairFailureFingerprint({ ...base, diagnostics: ["Error: ./app/page.tsx:1:1 Unexpected token"] }),
    baseFingerprint,
  );
  assert.notEqual(
    repairFailureFingerprint({ ...base, errorClass: "runtime_start_failed" }),
    baseFingerprint,
  );
});

test("a fingerprint survives the bounded repair summary", () => {
  const fingerprint = repairFailureFingerprint({
    errorClass: "health_check_failed",
    sourceHash: SOURCE_HASH,
    diagnostics: ["GET / returned 500"],
  });
  const summary = repairSummaryWithFingerprint(
    "AI repair failed (provider_failed).",
    fingerprint,
  );
  assert.ok(summary.length <= 400);
  assert.equal(repairFingerprintFromSummary(summary), fingerprint);
  assert.equal(repairFingerprintFromSummary("AI repair applied."), null);
  assert.equal(repairFingerprintFromSummary(null), null);
});

test("an identical repair is skipped, and any real change allows one", () => {
  const fingerprint = repairFailureFingerprint({
    errorClass: "build_failed",
    sourceHash: SOURCE_HASH,
    diagnostics: ["Error: Module not found: Can't resolve './Widget'"],
  });
  const recorded = repairSummaryWithFingerprint("AI repair failed (provider_failed).", fingerprint);

  assert.equal(shouldSkipDuplicateRepair({ fingerprint, previous: { summary: recorded } }), true);
  assert.equal(shouldSkipDuplicateRepair({ fingerprint, previous: { summary: null } }), false);
  assert.equal(shouldSkipDuplicateRepair({ fingerprint, previous: null }), false);

  const changedSource = repairFailureFingerprint({
    errorClass: "build_failed",
    sourceHash: OTHER_HASH,
    diagnostics: ["Error: Module not found: Can't resolve './Widget'"],
  });
  assert.equal(
    shouldSkipDuplicateRepair({ fingerprint: changedSource, previous: { summary: recorded } }),
    false,
  );
});
