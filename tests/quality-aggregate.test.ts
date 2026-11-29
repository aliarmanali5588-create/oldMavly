/**
 * ═══ LAYER D — AGGREGATE TESTS ══════════════════════════════════════════════
 *
 * The tests that prove partial verification never becomes a pass.
 *
 * ⚠️ NOT RUN. `AGENTS.md:29-35` prohibits agents from running `npm test`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { aggregateQuality, buildQualityReport, containsForbiddenClaim } from "../src/lib/quality/aggregate";
import { QUALITY_CONTRACT_VERSION, type QualityCheckResult } from "../src/lib/quality/contracts";
import { NO_CAPABILITIES, selectProfile, type QualityCapabilities } from "../src/lib/quality/profile";

const REVISION = "d".repeat(64);

const FULL: QualityCapabilities = {
  buildTooling: true,
  runtimeStartup: true,
  apiSurface: true,
  browserAutomation: true,
  screenshots: true,
  sandboxReady: true,
};

function result(overrides: Partial<QualityCheckResult> = {}): QualityCheckResult {
  return {
    schemaVersion: QUALITY_CONTRACT_VERSION,
    checkId: `attempt:${overrides.checkType ?? "source_contract"}`,
    runId: "run-1",
    projectId: "proj-1",
    verificationAttemptId: "attempt",
    checkType: "source_contract",
    status: "PASSED",
    severity: "info",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    durationMs: 1_000,
    tool: "static-parser",
    commandReference: null,
    exitCode: null,
    evidence: [
      {
        kind: "static_source_inspection",
        label: "checked",
        reference: `revision:${REVISION}`,
        projectRevision: REVISION,
      },
    ],
    affectedFiles: [],
    summary: "ok",
    failureDetails: null,
    limitations: [],
    projectRevision: REVISION,
    verifiedBy: "quality-engine",
    verificationMethod: "static_source_inspection",
    ...overrides,
  };
}

function aggregate(
  results: QualityCheckResult[],
  overrides: Partial<Parameters<typeof aggregateQuality>[0]> = {},
) {
  return aggregateQuality({
    projectId: "proj-1",
    runId: "run-1",
    verificationAttemptId: "attempt",
    projectRevision: REVISION,
    results,
    selection: selectProfile({ complexity: "simple", capabilities: NO_CAPABILITIES }),
    ...overrides,
  });
}

/* ── The core guarantee ───────────────────────────────────────────────────── */

test("all checks passed yields verified", () => {
  const summary = aggregate([
    result({ checkType: "source_contract" }),
    result({ checkType: "dependency" }),
    result({ checkType: "security" }),
  ]);
  assert.equal(summary.state, "verified");
});

test("a passing result with limitations yields verified_with_warnings, not verified", () => {
  const summary = aggregate([
    result({ checkType: "source_contract" }),
    result({ checkType: "dependency" }),
    result({ checkType: "security", limitations: ["source-level scan only"] }),
  ]);
  assert.equal(summary.state, "verified_with_warnings");
  assert.ok(summary.limitations.some((line) => line.includes("source-level scan only")));
});

test("a critical failure fails the project regardless of how many checks passed", () => {
  const summary = aggregate([
    result({ checkType: "source_contract" }),
    result({ checkType: "dependency" }),
    result({
      checkType: "security",
      status: "FAILED",
      severity: "critical",
      failureDetails: "leaked key",
    }),
  ]);
  assert.equal(summary.state, "failed");
  assert.equal(summary.findings.length, 1);
  assert.equal(summary.findings[0]?.severity, "critical");
});

test("a check that did not run means not_verified, never passed", () => {
  const summary = aggregate([
    result({ checkType: "source_contract" }),
    result({
      checkType: "dependency",
      status: "NOT_RUN",
      durationMs: null,
      exitCode: null,
      startedAt: null,
      completedAt: null,
      evidence: [],
    }),
  ]);
  assert.equal(summary.state, "not_verified");
  assert.ok(summary.reason.includes("inconclusive"));
});

test("a blocked check means not_verified", () => {
  const summary = aggregate([
    result({ checkType: "source_contract" }),
    result({ checkType: "security", status: "BLOCKED", durationMs: null, exitCode: null }),
  ]);
  assert.equal(summary.state, "not_verified");
});

test("no results at all is not_started, not verified", () => {
  const summary = aggregate([]);
  assert.equal(summary.state, "not_started");
});

/* ── Revision binding ─────────────────────────────────────────────────────── */

test("a result from another revision is rejected", () => {
  const summary = aggregate([
    result({ checkType: "source_contract", projectRevision: "e".repeat(64) }),
  ]);
  assert.equal(summary.rejectedResults.length, 1);
  assert.ok(
    summary.rejectedResults[0]?.violations.some((v) => v.startsWith("revision_mismatch")),
  );
});

test("a project that changed after verification is not_verified", () => {
  const summary = aggregate([result({ checkType: "source_contract" })], {
    currentRevision: "f".repeat(64),
  });
  assert.equal(summary.state, "not_verified");
  assert.equal(summary.stale, true);
  assert.ok(summary.limitations.some((line) => line.includes("earlier revision")));
});

test("a matching revision is not stale", () => {
  const summary = aggregate([result({ checkType: "source_contract" })], {
    currentRevision: REVISION,
  });
  assert.equal(summary.stale, false);
});

test("an invalid result is excluded rather than counted", () => {
  const summary = aggregate([
    result({ checkType: "source_contract" }),
    result({ checkType: "dependency", verificationMethod: "model_recommendation" }),
  ]);
  assert.equal(summary.rejectedResults.length, 1);
  assert.equal(summary.counts.passed, 1);
});

/* ── Cancellation and in-flight ───────────────────────────────────────────── */

test("cancellation wins over passing results", () => {
  const summary = aggregate([result({ checkType: "source_contract" })], { cancelled: true });
  assert.equal(summary.state, "cancelled");
});

test("a repair in flight reports repair_running", () => {
  const summary = aggregate([result({ checkType: "source_contract" })], { repairing: true });
  assert.equal(summary.state, "repair_running");
});

test("reverification in flight reports reverifying", () => {
  const summary = aggregate([result({ checkType: "source_contract" })], { reverifying: true });
  assert.equal(summary.state, "reverifying");
});

/* ── Mandatory blocking ───────────────────────────────────────────────────── */

test("a mandatory check that cannot run blocks verification", () => {
  const selection = selectProfile({ complexity: "moderate", capabilities: FULL });
  // Force security into the unsupported set by removing nothing it needs but
  // simulating a profile where it is reported unsupported.
  const blocked = {
    ...selection,
    unsupported: [
      { checkType: "security" as const, reason: "mandatory", unsupported: true, missingCapability: "sandboxReady" as const, mandatory: true },
    ],
  };
  const summary = aggregateQuality({
    projectId: "proj-1",
    runId: "run-1",
    verificationAttemptId: "attempt",
    projectRevision: REVISION,
    results: [result({ checkType: "source_contract" })],
    selection: blocked,
  });
  assert.equal(summary.state, "blocked");
  assert.ok(summary.reason.includes("mandatory_unsupported"));
});

/* ── Counting ─────────────────────────────────────────────────────────────── */

test("counts separate every non-passing state", () => {
  const summary = aggregate([
    result({ checkType: "source_contract" }),
    result({ checkType: "dependency", status: "NOT_SUPPORTED", durationMs: null, exitCode: null }),
    result({ checkType: "security", status: "SKIPPED", durationMs: null, exitCode: null }),
  ]);
  assert.equal(summary.counts.passed, 1);
  assert.equal(summary.counts.notSupported, 1);
  assert.equal(summary.counts.skipped, 1);
  assert.equal(summary.counts.applicable, 3);
});

/* ── Report language ──────────────────────────────────────────────────────── */

test("the report never claims production readiness", () => {
  const summary = aggregate([result({ checkType: "source_contract" })]);
  const report = buildQualityReport(summary, [result({ checkType: "source_contract" })]);
  const text = JSON.stringify(report);
  assert.equal(containsForbiddenClaim(text), null);
});

test("forbidden claims are detected", () => {
  assert.equal(containsForbiddenClaim("This app is 100% bug-free"), "100% bug-free");
  assert.equal(containsForbiddenClaim("fully secure"), "fully secure");
  assert.equal(containsForbiddenClaim("production-ready"), "production-ready");
  assert.equal(containsForbiddenClaim("Build passed."), null);
});

test("an unsupported check is shown as unsupported, not as passed", () => {
  const selection = selectProfile({
    complexity: "moderate",
    capabilities: { ...FULL, buildTooling: false },
  });
  const summary = aggregateQuality({
    projectId: "proj-1",
    runId: "run-1",
    verificationAttemptId: "attempt",
    projectRevision: REVISION,
    results: [result({ checkType: "source_contract" })],
    selection,
  });
  const report = buildQualityReport(summary, [result({ checkType: "source_contract" })]);
  const buildRow = report.rows.find((row) => row.label === "Build");
  assert.equal(buildRow?.status, "NOT_SUPPORTED");
});

test("a check outside the profile is labelled as such", () => {
  const summary = aggregate([result({ checkType: "source_contract" })]);
  const report = buildQualityReport(summary, [result({ checkType: "source_contract" })]);
  const a11y = report.rows.find((row) => row.label === "Accessibility");
  assert.equal(a11y?.status, "NOT_IN_PROFILE");
});

test("not_verified adds an explicit risk line", () => {
  const summary = aggregate([
    result({ checkType: "source_contract" }),
    result({ checkType: "security", status: "NOT_RUN", durationMs: null, exitCode: null }),
  ]);
  const report = buildQualityReport(summary, []);
  assert.ok(report.remainingRisks.some((line) => line.includes("has not been verified")));
});

test("a critical credential finding tells the user to rotate, not just edit", () => {
  const summary = aggregate([
    result({
      checkType: "security",
      status: "FAILED",
      severity: "critical",
      failureDetails: "leaked key",
    }),
  ]);
  const report = buildQualityReport(summary, []);
  assert.ok(report.remainingRisks.some((line) => line.includes("Rotate it")));
});

test("the report names the verified revision", () => {
  const summary = aggregate([result({ checkType: "source_contract" })]);
  const report = buildQualityReport(summary, []);
  assert.ok(report.evidence.some((line) => line.includes(REVISION)));
});
