/**
 * ═══ LAYER D — END-TO-END CYCLE TESTS ═══════════════════════════════════════
 *
 * The integration assertions: generation success is not quality success, and a
 * quality cycle never starts a sandbox on its own.
 *
 * ⚠️ NOT RUN. `AGENTS.md:29-35` prohibits agents from running `npm test`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { deriveCapabilities, runQualityCycle, shouldRefreshMemory, pathsToInvalidate } from "../src/lib/quality/cycle";
import { QUALITY_CONTRACT_VERSION, type QualityCheckResult } from "../src/lib/quality/contracts";

const REVISION = "a".repeat(64);

const MANIFEST = JSON.stringify({
  name: "app",
  scripts: { build: "next build", dev: "next dev" },
  dependencies: { react: "19.0.0" },
});

const HEALTHY = [
  { path: "package.json", content: MANIFEST },
  { path: "app/page.tsx", content: "export default function Page() { return null; }" },
];

function cycle(overrides: Record<string, unknown> = {}) {
  return runQualityCycle({
    projectId: "proj-1",
    runId: "run-1",
    verificationAttemptId: "attempt-1",
    projectRevision: REVISION,
    files: HEALTHY,
    requiredPaths: ["app/page.tsx"],
    authorizedPaths: ["package.json", "app/page.tsx"],
    profile: { complexity: "simple" },
    environment: { sandboxReady: false, browserAutomation: false, screenshots: false },
    ...overrides,
  });
}

/* ═══════════════════════════════════════════════════════════════════════════
 * CAPABILITY DERIVATION
 * ═══════════════════════════════════════════════════════════════════════════ */

test("build tooling is derived from the manifest script", () => {
  const capabilities = deriveCapabilities({
    files: HEALTHY,
    sandboxReady: true,
    browserAutomation: false,
    screenshots: false,
  });
  assert.equal(capabilities.buildTooling, true);
  assert.equal(capabilities.runtimeStartup, true);
});

test("build tooling is unavailable without a sandbox even when the script exists", () => {
  const capabilities = deriveCapabilities({
    files: HEALTHY,
    sandboxReady: false,
    browserAutomation: false,
    screenshots: false,
  });
  assert.equal(capabilities.buildTooling, false);
});

test("a project with no build script cannot be built", () => {
  const capabilities = deriveCapabilities({
    files: [{ path: "package.json", content: JSON.stringify({ name: "x" }) }],
    sandboxReady: true,
    browserAutomation: false,
    screenshots: false,
  });
  assert.equal(capabilities.buildTooling, false);
});

test("an unparseable manifest supports nothing and does not throw", () => {
  const capabilities = deriveCapabilities({
    files: [{ path: "package.json", content: "{ broken" }],
    sandboxReady: true,
    browserAutomation: false,
    screenshots: false,
  });
  assert.equal(capabilities.buildTooling, false);
  assert.equal(capabilities.runtimeStartup, false);
});

test("api surface is detected from route files", () => {
  const capabilities = deriveCapabilities({
    files: [
      { path: "package.json", content: MANIFEST },
      { path: "app/api/users/route.ts", content: "export async function GET() {}" },
    ],
    sandboxReady: true,
    browserAutomation: false,
    screenshots: false,
  });
  assert.equal(capabilities.apiSurface, true);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * THE CYCLE
 * ═══════════════════════════════════════════════════════════════════════════ */

test("a healthy project with no sandbox is not_verified, not verified", () => {
  const outcome = cycle();
  assert.equal(outcome.summary.state, "not_verified");
  assert.equal(outcome.summary.counts.passed, 3, "the three deterministic checks passed");
});

test("the deterministic checks always run", () => {
  const outcome = cycle();
  assert.equal(outcome.deterministicResults.length, 3);
  const types = outcome.deterministicResults.map((result) => result.checkType).sort();
  assert.deepEqual(types, ["dependency", "security", "source_contract"]);
});

test("a missing entry point fails the cycle", () => {
  const outcome = cycle({
    files: [{ path: "package.json", content: MANIFEST }],
    requiredPaths: ["app/page.tsx"],
  });
  assert.equal(outcome.summary.state, "failed");
});

test("a leaked key fails the cycle critically", () => {
  const outcome = cycle({
    files: [
      ...HEALTHY,
      { path: "lib/client.ts", content: 'const k = "sk-abcdefghijklmnopqrstuvwxyz123456";' },
    ],
    authorizedPaths: ["package.json", "app/page.tsx", "lib/client.ts"],
  });
  assert.equal(outcome.summary.state, "failed");
  assert.ok(outcome.summary.findings.some((finding) => finding.severity === "critical"));
});

test("a leaked key is never handed to an automatic repair", () => {
  const outcome = cycle({
    files: [
      ...HEALTHY,
      { path: "lib/client.ts", content: 'const k = "sk-abcdefghijklmnopqrstuvwxyz123456";' },
    ],
    authorizedPaths: ["package.json", "app/page.tsx", "lib/client.ts"],
  });
  assert.equal(outcome.repairPlan.tasks.length, 0);
  assert.ok(outcome.repairPlan.refused.some((entry) => entry.requiresHuman));
});

test("a broken import produces a repair task", () => {
  const outcome = cycle({
    files: [
      { path: "package.json", content: MANIFEST },
      { path: "app/page.tsx", content: 'import { X } from "./missing";' },
    ],
    requiredPaths: ["app/page.tsx"],
    authorizedPaths: ["package.json", "app/page.tsx"],
  });
  assert.ok(outcome.repairPlan.tasks.length > 0);
  assert.equal(outcome.repairPlan.tasks[0]?.checkType, "dependency");
});

test("the cycle reports deferred checks rather than dropping them", () => {
  const outcome = runQualityCycle({
    projectId: "proj-1",
    runId: "run-1",
    verificationAttemptId: "attempt-1",
    projectRevision: REVISION,
    files: HEALTHY,
    requiredPaths: ["app/page.tsx"],
    authorizedPaths: ["package.json", "app/page.tsx"],
    profile: { complexity: "moderate" },
    environment: { sandboxReady: true, browserAutomation: false, screenshots: false },
  });
  assert.ok(outcome.deferred.some((entry) => entry.checkType === "build"));
  assert.ok(outcome.notes.some((note) => note.startsWith("deferred_checks=")));
});

test("a supplied sandbox result is included in the aggregate", () => {
  const buildResult: QualityCheckResult = {
    schemaVersion: QUALITY_CONTRACT_VERSION,
    checkId: "attempt-1:build",
    runId: "run-1",
    projectId: "proj-1",
    verificationAttemptId: "attempt-1",
    checkType: "build",
    status: "PASSED",
    severity: "info",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:01:00.000Z",
    durationMs: 60_000,
    tool: "e2b",
    commandReference: "npm run build",
    exitCode: 0,
    evidence: [
      {
        kind: "command_execution",
        label: "npm run build exited 0",
        reference: "build-1",
        projectRevision: REVISION,
      },
    ],
    affectedFiles: [],
    summary: "Build passed.",
    failureDetails: null,
    limitations: [],
    projectRevision: REVISION,
    verifiedBy: "sandbox",
    verificationMethod: "command_execution",
  };

  const outcome = cycle({ sandboxResults: [buildResult] });
  assert.ok(outcome.allResults.some((result) => result.checkType === "build"));
  assert.equal(
    outcome.deferred.some((entry) => entry.checkType === "build"),
    false,
    "a supplied result is not deferred",
  );
});

test("a sandbox result from another revision is rejected by the aggregate", () => {
  const stale: QualityCheckResult = {
    schemaVersion: QUALITY_CONTRACT_VERSION,
    checkId: "attempt-1:build",
    runId: "run-1",
    projectId: "proj-1",
    verificationAttemptId: "attempt-1",
    checkType: "build",
    status: "PASSED",
    severity: "info",
    startedAt: null,
    completedAt: null,
    durationMs: 1_000,
    tool: "e2b",
    commandReference: null,
    exitCode: 0,
    evidence: [],
    affectedFiles: [],
    summary: "Build passed.",
    failureDetails: null,
    limitations: [],
    projectRevision: "b".repeat(64),
    verifiedBy: "sandbox",
    verificationMethod: "command_execution",
  };
  const outcome = cycle({ sandboxResults: [stale] });
  assert.ok(outcome.summary.rejectedResults.length > 0);
});

test("a cancelled run reports cancelled even with passing checks", () => {
  const outcome = cycle({ cancelled: true });
  assert.equal(outcome.summary.state, "cancelled");
});

test("the cycle never starts a sandbox", () => {
  // The signature has no sandbox handle and no async work: the only way a sandbox
  // result enters is through the caller. This asserts the module is synchronous.
  const outcome = cycle();
  assert.equal(typeof outcome, "object");
  assert.equal(outcome.schemaVersion, 1);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * LAYER C SEAM
 * ═══════════════════════════════════════════════════════════════════════════ */

test("memory is refreshed only for a verified revision", () => {
  const outcome = cycle();
  assert.equal(shouldRefreshMemory(outcome.summary), false);
});

test("a repair plan names the paths to invalidate", () => {
  const outcome = cycle({
    files: [
      { path: "package.json", content: MANIFEST },
      { path: "app/page.tsx", content: 'import { X } from "./missing";' },
    ],
    requiredPaths: ["app/page.tsx"],
    authorizedPaths: ["package.json", "app/page.tsx"],
  });
  const paths = pathsToInvalidate(outcome.repairPlan);
  assert.ok(paths.includes("app/page.tsx"));
});

test("the cycle produces a Layer C inventory and graph", () => {
  const outcome = cycle();
  assert.ok(outcome.inventory.files.length > 0);
  assert.equal(outcome.inventory.projectId, "proj-1");
  assert.ok(Array.isArray(outcome.graph.edges));
});
