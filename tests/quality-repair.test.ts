/**
 * ═══ LAYER D — REPAIR AND DURABILITY TESTS ═══════════════════════════════════
 *
 * The tests that prove repair is bounded, owned, and cannot loop.
 *
 * ⚠️ NOT RUN. `AGENTS.md:29-35` prohibits agents from running `npm test`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MAX_REPAIR_ROUNDS,
  buildRepairPlan,
  groupRepairTasks,
  hasOverlappingOwnership,
  repairFingerprint,
  repairRoleFor,
  repairabilityOf,
} from "../src/lib/quality/repair-plan";
import {
  mayRecordResult,
  planResume,
  qualityStateToRunOutcome,
  repairBudget,
  shouldFailRun,
  type DurableVerificationFacts,
} from "../src/lib/quality/durability";
import { QUALITY_CONTRACT_VERSION, type QualityCheckResult } from "../src/lib/quality/contracts";

const REVISION = "a".repeat(64);

function failed(overrides: Partial<QualityCheckResult> = {}): QualityCheckResult {
  return {
    schemaVersion: QUALITY_CONTRACT_VERSION,
    checkId: `attempt:${overrides.checkType ?? "dependency"}`,
    runId: "run-1",
    projectId: "proj-1",
    verificationAttemptId: "attempt",
    checkType: "dependency",
    status: "FAILED",
    severity: "high",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:01.000Z",
    durationMs: 1_000,
    tool: "static-parser",
    commandReference: null,
    exitCode: null,
    evidence: [],
    affectedFiles: ["app/page.tsx"],
    summary: "broken import",
    failureDetails: "unresolved internal imports: app/page.tsx",
    limitations: [],
    projectRevision: REVISION,
    verifiedBy: "quality-engine",
    verificationMethod: "static_source_inspection",
    ...overrides,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * REPAIRABILITY
 * ═══════════════════════════════════════════════════════════════════════════ */

test("a dependency defect is model-repairable", () => {
  assert.equal(repairabilityOf(failed()).repairability, "code_defect");
});

test("a build failure is not model-repairable", () => {
  const verdict = repairabilityOf(failed({ checkType: "build" }));
  assert.equal(verdict.repairability, "environment");
});

test("a critical credential exposure requires a human", () => {
  const verdict = repairabilityOf(
    failed({ checkType: "security", severity: "critical" }),
  );
  assert.equal(verdict.repairability, "human_required");
  assert.ok(verdict.reason.includes("cannot_be_undone_by_editing_source"));
});

test("a non-failure is not repairable", () => {
  assert.equal(repairabilityOf(failed({ status: "PASSED" })).repairability, "environment");
});

/* ═══════════════════════════════════════════════════════════════════════════
 * ROLE SELECTION — reuses Layer B's five roles
 * ═══════════════════════════════════════════════════════════════════════════ */

test("a source-contract defect goes to the architect", () => {
  assert.equal(repairRoleFor(failed({ checkType: "source_contract" })), "architect");
});

test("a layout defect goes to the coder", () => {
  assert.equal(repairRoleFor(failed({ checkType: "responsive" })), "coder");
});

test("a security defect goes to the architect", () => {
  assert.equal(repairRoleFor(failed({ checkType: "security" })), "architect");
});

test("no repair role is invented outside Layer B's vocabulary", () => {
  const allowed = new Set(["planner", "architect", "coder", "reviewer", "tester"]);
  for (const checkType of ["source_contract", "dependency", "build", "security", "visual"] as const) {
    assert.ok(allowed.has(repairRoleFor(failed({ checkType }))), checkType);
  }
});

/* ═══════════════════════════════════════════════════════════════════════════
 * REPAIR PLAN
 * ═══════════════════════════════════════════════════════════════════════════ */

function plan(results: QualityCheckResult[], overrides: Record<string, unknown> = {}) {
  return buildRepairPlan({
    runId: "run-1",
    verificationAttemptId: "attempt",
    projectRevision: REVISION,
    results,
    authorizedPaths: ["app/page.tsx", "lib/api.ts"],
    ...overrides,
  });
}

test("a failed check produces a structured repair task", () => {
  const built = plan([failed()]);
  assert.equal(built.tasks.length, 1);
  const task = built.tasks[0]!;
  assert.equal(task.checkType, "dependency");
  assert.equal(task.parentRunId, "run-1");
  assert.equal(task.verificationAttemptId, "attempt");
  assert.ok(task.acceptanceCriteria.length > 0);
  assert.ok(task.evidence.length > 0);
  assert.equal(task.basedOnRevision, REVISION);
});

test("a repair task only owns files inside the authorized set", () => {
  const built = plan([failed({ affectedFiles: ["app/page.tsx", "outside/evil.ts"] })]);
  assert.deepEqual(built.tasks[0]?.ownedPaths, ["app/page.tsx"]);
});

test("a defect with no authorized file is refused", () => {
  const built = plan([failed({ affectedFiles: ["outside/evil.ts"] })]);
  assert.equal(built.tasks.length, 0);
  assert.ok(built.refused.some((entry) => entry.reason === "no_owned_paths_within_authorized_scope"));
});

test("a critical security failure is refused and flagged for a human", () => {
  const built = plan([failed({ checkType: "security", severity: "critical" })]);
  assert.equal(built.tasks.length, 0);
  const refusal = built.refused.find((entry) => entry.requiresHuman);
  assert.ok(refusal, "a human must be required");
});

test("a duplicate failure is refused", () => {
  const defect = failed();
  const built = plan([defect], { attemptedFingerprints: [repairFingerprint(defect)] });
  assert.equal(built.tasks.length, 0);
  assert.ok(built.refused.some((entry) => entry.reason === "duplicate_failure_already_attempted"));
});

test("the repair budget stops further rounds", () => {
  const built = plan([failed()], { roundsCompleted: MAX_REPAIR_ROUNDS });
  assert.equal(built.budgetExhausted, true);
  assert.equal(built.tasks.length, 0);
});

test("repairs are ordered by severity", () => {
  const built = plan([
    failed({ checkType: "dependency", severity: "low", affectedFiles: ["lib/api.ts"] }),
    failed({ checkType: "source_contract", severity: "critical" }),
  ]);
  assert.equal(built.tasks[0]?.checkType, "source_contract");
});

test("a repair requires the failed check and its neighbours to re-run", () => {
  const built = plan([failed({ checkType: "dependency" })]);
  const required = built.tasks[0]?.requiredChecks ?? [];
  assert.ok(required.includes("dependency"));
  assert.ok(required.includes("source_contract"));
  assert.ok(required.includes("security"));
  assert.ok(required.includes("build"), "a dependency fix must re-run the build");
});

test("overlapping ownership is detected", () => {
  const built = plan([
    failed({ checkType: "dependency", affectedFiles: ["app/page.tsx"] }),
    failed({ checkType: "responsive", affectedFiles: ["app/page.tsx"] }),
  ]);
  assert.equal(hasOverlappingOwnership(built.tasks), true);
  assert.ok(built.reason.includes("sequential_required"));
});

test("disjoint ownership is parallel-safe", () => {
  const built = plan([
    failed({ checkType: "dependency", affectedFiles: ["app/page.tsx"] }),
    failed({ checkType: "responsive", affectedFiles: ["lib/api.ts"] }),
  ]);
  assert.equal(hasOverlappingOwnership(built.tasks), false);
  assert.ok(built.reason.includes("parallel_safe"));
});

test("overlapping tasks are grouped sequentially", () => {
  const built = plan([
    failed({ checkType: "dependency", affectedFiles: ["app/page.tsx"] }),
    failed({ checkType: "responsive", affectedFiles: ["app/page.tsx"] }),
  ]);
  const groups = groupRepairTasks(built.tasks);
  assert.equal(groups.length, 2, "overlapping tasks cannot share a group");
});

test("disjoint tasks share a group", () => {
  const built = plan([
    failed({ checkType: "dependency", affectedFiles: ["app/page.tsx"] }),
    failed({ checkType: "responsive", affectedFiles: ["lib/api.ts"] }),
  ]);
  const groups = groupRepairTasks(built.tasks);
  assert.equal(groups.length, 1);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * DURABILITY
 * ═══════════════════════════════════════════════════════════════════════════ */

function facts(overrides: Partial<DurableVerificationFacts> = {}): DurableVerificationFacts {
  return {
    verificationId: "v-1",
    runId: "run-1",
    projectId: "proj-1",
    stage: "building",
    leaseToken: "lease-abc",
    workerId: "worker-1",
    sourceHash: REVISION,
    repairAttempts: 0,
    maxRepairs: 2,
    runCancelled: false,
    projectExists: true,
    ...overrides,
  };
}

test("a valid write is admitted", () => {
  const admission = mayRecordResult({
    facts: facts(),
    workerId: "worker-1",
    leaseToken: "lease-abc",
    projectRevision: REVISION,
  });
  assert.equal(admission.allowed, true);
});

test("a cancelled run refuses a late result", () => {
  const admission = mayRecordResult({
    facts: facts({ runCancelled: true }),
    workerId: "worker-1",
    leaseToken: "lease-abc",
    projectRevision: REVISION,
  });
  assert.equal(admission.allowed, false);
  assert.equal(admission.refusal, "run_cancelled");
});

test("a deleted project refuses a late result", () => {
  const admission = mayRecordResult({
    facts: facts({ projectExists: false }),
    workerId: "worker-1",
    leaseToken: "lease-abc",
    projectRevision: REVISION,
  });
  assert.equal(admission.refusal, "project_deleted");
});

test("a worker without the lease cannot write", () => {
  const admission = mayRecordResult({
    facts: facts(),
    workerId: "worker-1",
    leaseToken: "stale-lease",
    projectRevision: REVISION,
  });
  assert.equal(admission.refusal, "lease_not_held");
});

test("a worker with no lease cannot write", () => {
  const admission = mayRecordResult({
    facts: facts(),
    workerId: "worker-1",
    leaseToken: null,
    projectRevision: REVISION,
  });
  assert.equal(admission.refusal, "lease_not_held");
});

test("a result for a superseded revision is refused", () => {
  const admission = mayRecordResult({
    facts: facts(),
    workerId: "worker-1",
    leaseToken: "lease-abc",
    projectRevision: "b".repeat(64),
  });
  assert.equal(admission.refusal, "revision_superseded");
});

test("a terminal verification refuses further writes", () => {
  const admission = mayRecordResult({
    facts: facts({ stage: "passed" }),
    workerId: "worker-1",
    leaseToken: "lease-abc",
    projectRevision: REVISION,
  });
  assert.equal(admission.refusal, "verification_terminal");
});

/* ── Resume ───────────────────────────────────────────────────────────────── */

test("resume reuses valid results and re-runs the rest", () => {
  const decision = planResume({
    projectRevision: REVISION,
    plannedChecks: ["source_contract", "dependency", "security"],
    existingResults: [
      failed({ checkType: "source_contract", status: "PASSED", failureDetails: null }),
    ],
  });
  assert.deepEqual(decision.reusable, ["source_contract"]);
  assert.deepEqual(decision.pending, ["dependency", "security"]);
});

test("resume does not reuse a result from another revision", () => {
  const decision = planResume({
    projectRevision: REVISION,
    plannedChecks: ["source_contract"],
    existingResults: [failed({ checkType: "source_contract", projectRevision: "z".repeat(64) })],
  });
  assert.deepEqual(decision.reusable, []);
  assert.deepEqual(decision.pending, ["source_contract"]);
});

test("resume does not treat a NOT_RUN result as reusable evidence", () => {
  const decision = planResume({
    projectRevision: REVISION,
    plannedChecks: ["build"],
    existingResults: [
      failed({ checkType: "build", status: "NOT_RUN", durationMs: null, exitCode: null }),
    ],
  });
  assert.deepEqual(decision.reusable, []);
});

/* ── Run outcome mapping ──────────────────────────────────────────────────── */

test("a failed quality check does not fail the run", () => {
  assert.equal(shouldFailRun("failed"), false);
  assert.equal(shouldFailRun("blocked"), false);
  assert.equal(shouldFailRun("not_verified"), false);
});

test("only cancellation fails the run", () => {
  assert.equal(shouldFailRun("cancelled"), true);
});

test("a verified run is terminal and not failed", () => {
  const outcome = qualityStateToRunOutcome("verified");
  assert.equal(outcome.runTerminal, true);
  assert.equal(outcome.runFailed, false);
});

test("an in-progress quality state is not terminal", () => {
  assert.equal(qualityStateToRunOutcome("running").runTerminal, false);
  assert.equal(qualityStateToRunOutcome("repair_running").runTerminal, false);
});

/* ── Budget ───────────────────────────────────────────────────────────────── */

test("the repair budget comes from the durable record", () => {
  assert.equal(repairBudget(facts()).remaining, 2);
  assert.equal(repairBudget(facts({ repairAttempts: 1 })).remaining, 1);
});

test("an exhausted budget refuses further repair", () => {
  const budget = repairBudget(facts({ repairAttempts: 2 }));
  assert.equal(budget.allowed, false);
  assert.ok(budget.reason.includes("exhausted"));
});
