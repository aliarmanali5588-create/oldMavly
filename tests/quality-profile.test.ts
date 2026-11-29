/**
 * ═══ LAYER D — PROFILE TESTS ════════════════════════════════════════════════
 *
 * ⚠️ NOT RUN. `AGENTS.md:29-35` prohibits agents from running `npm test`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MANDATORY_CHECKS,
  NO_CAPABILITIES,
  blockedMandatoryChecks,
  checksForProfile,
  effectiveChecks,
  selectProfile,
  type QualityCapabilities,
} from "../src/lib/quality/profile";

const FULL: QualityCapabilities = {
  buildTooling: true,
  runtimeStartup: true,
  apiSurface: true,
  browserAutomation: true,
  screenshots: true,
  sandboxReady: true,
};

/* ── Base selection ───────────────────────────────────────────────────────── */

test("simple work selects minimal", () => {
  const selection = selectProfile({ complexity: "simple", capabilities: FULL });
  assert.equal(selection.level, "minimal");
  assert.ok(selection.reason.includes("complexity=simple"));
});

test("moderate work selects standard", () => {
  const selection = selectProfile({ complexity: "moderate", capabilities: FULL });
  assert.equal(selection.level, "standard");
});

test("complex work selects comprehensive", () => {
  const selection = selectProfile({ complexity: "complex", capabilities: FULL });
  assert.equal(selection.level, "comprehensive");
});

test("unknown complexity defaults up to standard, not down", () => {
  const selection = selectProfile({ complexity: null, capabilities: FULL });
  assert.equal(selection.level, "standard");
  assert.ok(selection.reason.includes("complexity=unknown_defaulted_standard"));
});

test("a first generation is at least standard even when simple", () => {
  const selection = selectProfile({
    complexity: "simple",
    initialGeneration: true,
    capabilities: FULL,
  });
  assert.equal(selection.level, "standard");
  assert.ok(selection.reason.includes("initial_generation"));
});

/* ── Escalation ───────────────────────────────────────────────────────────── */

test("a high-risk change escalates to comprehensive", () => {
  const selection = selectProfile({
    complexity: "simple",
    highRiskChange: true,
    capabilities: FULL,
  });
  assert.equal(selection.level, "comprehensive");
  assert.ok(selection.reason.includes("high_risk_change"));
});

test("a wide change escalates to comprehensive", () => {
  const selection = selectProfile({
    complexity: "simple",
    changedFileCount: 25,
    capabilities: FULL,
  });
  assert.equal(selection.level, "comprehensive");
});

test("a reviewer can escalate", () => {
  const selection = selectProfile({
    complexity: "simple",
    reviewerEscalation: "comprehensive",
    capabilities: FULL,
  });
  assert.equal(selection.level, "comprehensive");
  assert.ok(selection.reason.includes("reviewer_escalated"));
});

test("a reviewer cannot de-escalate", () => {
  const selection = selectProfile({
    complexity: "complex",
    reviewerEscalation: "minimal",
    capabilities: FULL,
  });
  assert.equal(selection.level, "comprehensive");
});

/* ── Mandatory floor ──────────────────────────────────────────────────────── */

test("security and source contract are mandatory at every level", () => {
  assert.ok(MANDATORY_CHECKS.includes("security"));
  assert.ok(MANDATORY_CHECKS.includes("source_contract"));
  for (const level of ["minimal", "standard", "comprehensive"] as const) {
    const checks = checksForProfile(level);
    assert.ok(checks.includes("security"), `${level} must include security`);
    assert.ok(checks.includes("source_contract"), `${level} must include source_contract`);
  }
});

test("minimal still plans security and source contract", () => {
  const selection = selectProfile({ complexity: "simple", capabilities: NO_CAPABILITIES });
  const planned = effectiveChecks(selection);
  assert.ok(planned.includes("security"));
  assert.ok(planned.includes("source_contract"));
});

/* ── Capability filtering ─────────────────────────────────────────────────── */

test("a project with no build tooling reports build as unsupported, not passed", () => {
  const selection = selectProfile({
    complexity: "moderate",
    capabilities: { ...FULL, buildTooling: false },
  });
  const build = selection.unsupported.find((entry) => entry.checkType === "build");
  assert.ok(build, "build must be recorded as unsupported");
  assert.equal(build?.missingCapability, "buildTooling");
  assert.equal(
    selection.planned.some((entry) => entry.checkType === "build"),
    false,
    "an unsupported check must not be planned as if it will run",
  );
});

test("browser checks are unsupported when automation is unavailable", () => {
  const selection = selectProfile({
    complexity: "complex",
    capabilities: { ...FULL, browserAutomation: false },
  });
  const responsive = selection.unsupported.find((entry) => entry.checkType === "responsive");
  const accessibility = selection.unsupported.find((entry) => entry.checkType === "accessibility");
  assert.ok(responsive);
  assert.ok(accessibility);
});

test("screenshots gate the visual check independently", () => {
  const selection = selectProfile({
    complexity: "complex",
    capabilities: { ...FULL, screenshots: false },
  });
  const visual = selection.unsupported.find((entry) => entry.checkType === "visual");
  assert.ok(visual);
  assert.equal(visual?.missingCapability, "screenshots");
});

test("deterministic checks need no capability", () => {
  const selection = selectProfile({ complexity: "moderate", capabilities: NO_CAPABILITIES });
  const planned = effectiveChecks(selection);
  assert.ok(planned.includes("source_contract"));
  assert.ok(planned.includes("dependency"));
  assert.ok(planned.includes("security"));
});

/* ── Blocking ─────────────────────────────────────────────────────────────── */

test("no mandatory check is blocked when capabilities are absent", () => {
  const selection = selectProfile({ complexity: "simple", capabilities: NO_CAPABILITIES });
  assert.equal(blockedMandatoryChecks(selection).length, 0);
});

test("checks outside the profile are recorded as not selected", () => {
  const selection = selectProfile({ complexity: "simple", capabilities: FULL });
  assert.ok(selection.notSelected.includes("build"));
  assert.ok(selection.notSelected.includes("accessibility"));
});

test("every planned check carries a reason", () => {
  const selection = selectProfile({ complexity: "moderate", capabilities: FULL });
  for (const entry of selection.planned) {
    assert.ok(entry.reason.length > 0, `${entry.checkType} needs a reason`);
  }
});
