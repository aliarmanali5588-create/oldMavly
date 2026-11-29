/**
 * ═══ LAYER D — CONTRACT TESTS ═══════════════════════════════════════════════
 *
 * The tests that prove a green check cannot be manufactured.
 *
 * ⚠️ NOT RUN. `AGENTS.md:29-35` prohibits agents from running `npm test`. These
 * are added and unexecuted; the developer runs them before merge.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  QUALITY_CONTRACT_VERSION,
  isInconclusive,
  isPositiveQualityState,
  isTerminalQualityState,
  isVerifyingEvidence,
  validateCheckResult,
  type QualityCheckResult,
} from "../src/lib/quality/contracts";

const REVISION = "a".repeat(64);

function result(overrides: Partial<QualityCheckResult> = {}): QualityCheckResult {
  return {
    schemaVersion: QUALITY_CONTRACT_VERSION,
    checkId: "attempt:source_contract",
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
        label: "12 files inspected",
        reference: `revision:${REVISION}`,
        projectRevision: REVISION,
      },
    ],
    affectedFiles: [],
    summary: "Structure matches the contract.",
    failureDetails: null,
    limitations: [],
    projectRevision: REVISION,
    verifiedBy: "quality-engine",
    verificationMethod: "static_source_inspection",
    ...overrides,
  };
}

/* ── The central rule ─────────────────────────────────────────────────────── */

test("a model recommendation can never be marked passed", () => {
  const validation = validateCheckResult(
    result({ verificationMethod: "model_recommendation" }),
  );
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.includes("model_recommendation_cannot_pass"));
});

test("model_recommendation is not verifying evidence", () => {
  assert.equal(isVerifyingEvidence("model_recommendation"), false);
  assert.equal(isVerifyingEvidence("command_execution"), true);
  assert.equal(isVerifyingEvidence("static_source_inspection"), true);
});

test("a pass without verifying evidence is refused", () => {
  const validation = validateCheckResult(
    result({
      evidence: [
        {
          kind: "model_recommendation",
          label: "looks fine",
          reference: "model",
          projectRevision: REVISION,
        },
      ],
    }),
  );
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.includes("pass_without_verifying_evidence"));
});

test("a pass without a revision is refused", () => {
  const validation = validateCheckResult(result({ projectRevision: "" }));
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.includes("pass_without_revision"));
});

test("evidence from another revision invalidates the pass", () => {
  const validation = validateCheckResult(
    result({
      evidence: [
        {
          kind: "command_execution",
          label: "npm run build",
          reference: "build-1",
          projectRevision: "b".repeat(64),
        },
      ],
    }),
  );
  assert.equal(validation.ok, false);
  assert.ok(
    validation.violations.some((violation) => violation.startsWith("evidence_revision_mismatch")),
  );
});

/* ── Unexecuted checks cannot claim execution ─────────────────────────────── */

test("an unexecuted check cannot report a duration", () => {
  const validation = validateCheckResult(
    result({ status: "NOT_RUN", durationMs: 5_000, failureDetails: null }),
  );
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.includes("unexecuted_check_reports_duration"));
});

test("an unexecuted check cannot report an exit code", () => {
  const validation = validateCheckResult(
    result({ status: "NOT_SUPPORTED", exitCode: 0, durationMs: null }),
  );
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.includes("unexecuted_check_reports_exit_code"));
});

test("a not-run check with no execution claims is valid", () => {
  const validation = validateCheckResult(
    result({
      status: "NOT_RUN",
      durationMs: null,
      exitCode: null,
      startedAt: null,
      completedAt: null,
      evidence: [],
    }),
  );
  assert.equal(validation.ok, true);
});

/* ── Failures must be readable ────────────────────────────────────────────── */

test("a failure without details is refused", () => {
  const validation = validateCheckResult(
    result({ status: "FAILED", severity: "high", failureDetails: null }),
  );
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.includes("failure_without_details"));
});

test("a failure with details is accepted", () => {
  const validation = validateCheckResult(
    result({
      status: "FAILED",
      severity: "high",
      failureDetails: "missing required: app/page.tsx",
    }),
  );
  assert.equal(validation.ok, true);
});

/* ── Status vocabulary ────────────────────────────────────────────────────── */

test("inconclusive covers every state that is not a verdict", () => {
  assert.equal(isInconclusive("NOT_RUN"), true);
  assert.equal(isInconclusive("BLOCKED"), true);
  assert.equal(isInconclusive("NOT_SUPPORTED"), true);
  assert.equal(isInconclusive("PASSED"), false);
  assert.equal(isInconclusive("FAILED"), false);
});

test("only verified states claim the code is good", () => {
  assert.equal(isPositiveQualityState("verified"), true);
  assert.equal(isPositiveQualityState("verified_with_warnings"), true);
  assert.equal(isPositiveQualityState("not_verified"), false);
  assert.equal(isPositiveQualityState("partially_completed"), false);
  assert.equal(isPositiveQualityState("failed"), false);
});

test("terminal states are exactly the ones that stop work", () => {
  assert.equal(isTerminalQualityState("verified"), true);
  assert.equal(isTerminalQualityState("cancelled"), true);
  assert.equal(isTerminalQualityState("running"), false);
  assert.equal(isTerminalQualityState("repair_required"), false);
});

/* ── Schema guard ─────────────────────────────────────────────────────────── */

test("an unknown schema version is refused", () => {
  const validation = validateCheckResult(
    result({ schemaVersion: 99 as unknown as typeof QUALITY_CONTRACT_VERSION }),
  );
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.some((v) => v.startsWith("unsupported_schema_version")));
});

test("a missing check id is refused", () => {
  const validation = validateCheckResult(result({ checkId: "  " }));
  assert.equal(validation.ok, false);
  assert.ok(validation.violations.includes("missing_check_id"));
});
