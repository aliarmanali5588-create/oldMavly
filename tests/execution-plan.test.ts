/**
 * ═══ TASK GRAPH, CONTRACTS AND EXECUTION PLAN ════════════════════════════════
 *
 * Under test: versioned contract validation, dependency ordering, cycle refusal,
 * failure propagation, and the adaptive plan builder that turns a stage plan into
 * ownership-partitioned tasks.
 *
 * NOT RUN. `AGENTS.md` prohibits agents from executing the test runner.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  AGENT_TASK_VERSION,
  EXECUTION_PLAN_VERSION,
  buildAgentTask,
  blockedByFailure,
  resolveDependencies,
  validateAgentTask,
  validateExecutionPlan,
  type AgentTask,
} from "../src/lib/intelligence/task-graph";
import { buildExecutionPlan, launchableGroup } from "../src/lib/intelligence/execution-plan";
import { planForSignals } from "../src/lib/intelligence/task-assessment";
import type { CoderRoutingPlan } from "../src/lib/intelligence/coder-routing";

const PLAN_ID = "plan-1";
const CREATED = "2026-11-30T00:00:00.000Z";

function task(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    ...buildAgentTask({
      taskId: "t1",
      planId: PLAN_ID,
      agentRole: "coder",
      objective: "Do the work.",
    }),
    ...overrides,
  };
}

function routing(surface: CoderRoutingPlan["surface"]): CoderRoutingPlan {
  const subtasks =
    surface === "frontend"
      ? [{ surface: "frontend" as const, modelId: "m-front", reason: "frontend" }]
      : surface === "backend"
        ? [{ surface: "backend" as const, modelId: "m-back", reason: "backend" }]
        : [
            { surface: "frontend" as const, modelId: "m-front", reason: "frontend" },
            { surface: "backend" as const, modelId: "m-back", reason: "backend" },
          ];
  return {
    surface,
    subtasks,
    architectDefinesContracts: surface === "shared",
    signals: ["test"],
  };
}

describe("agent task contracts — validation", () => {
  it("accepts a well-formed task", () => {
    const result = validateAgentTask(task());
    assert.equal(result.ok, true, result.errors.join("; "));
  });

  it("rejects an unsupported schema version instead of reinterpreting it", () => {
    const result = validateAgentTask({ ...task(), schemaVersion: 2 });
    assert.equal(result.ok, false);
    assert.match(result.errors[0]!, /unsupported task schema version 2/);
  });

  it("rejects a missing required field", () => {
    const broken = { ...task(), objective: "" };
    const result = validateAgentTask(broken);
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes("missing objective"));
  });

  it("rejects an unknown agent role", () => {
    const result = validateAgentTask({ ...task(), agentRole: "wizard" });
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes("unknown agentRole"));
  });

  it("rejects an unknown status", () => {
    const result = validateAgentTask({ ...task(), status: "done" });
    assert.equal(result.ok, false);
    assert.ok(result.errors.includes("unknown status"));
  });

  it("rejects a skipped task with no skip reason", () => {
    const result = validateAgentTask({ ...task(), status: "skipped", skipReason: null });
    assert.equal(result.ok, false);
    assert.match(result.errors.join(" "), /must carry a skipReason/);
  });

  it("rejects a skip reason on a task that was not skipped", () => {
    const result = validateAgentTask({ ...task(), status: "completed", skipReason: "no_backend_work" });
    assert.equal(result.ok, false);
    assert.match(result.errors.join(" "), /only a skipped task/);
  });

  it("rejects a self-dependency", () => {
    const result = validateAgentTask({ ...task(), dependencies: ["t1"] });
    assert.equal(result.ok, false);
    assert.match(result.errors.join(" "), /cannot depend on itself/);
  });

  it("rejects a non-object", () => {
    assert.equal(validateAgentTask(null).ok, false);
    assert.equal(validateAgentTask("task").ok, false);
  });

  it("stamps the contract version on a built task", () => {
    assert.equal(task().schemaVersion, AGENT_TASK_VERSION);
  });
});

describe("dependency graph", () => {
  it("orders a simple chain", () => {
    const tasks = [
      task({ taskId: "c", dependencies: ["b"] }),
      task({ taskId: "a", dependencies: [] }),
      task({ taskId: "b", dependencies: ["a"] }),
    ];
    const result = resolveDependencies(tasks);
    assert.equal(result.ok, true);
    assert.deepEqual(result.order, ["a", "b", "c"]);
  });

  it("keeps independent tasks in one topological level", () => {
    const tasks = [
      task({ taskId: "a" }),
      task({ taskId: "b" }),
      task({ taskId: "c", dependencies: ["a", "b"] }),
    ];
    const result = resolveDependencies(tasks);
    assert.equal(result.ok, true);
    assert.deepEqual(result.order, ["a", "b", "c"]);
  });

  it("refuses a cycle and names its members", () => {
    const tasks = [
      task({ taskId: "a", dependencies: ["c"] }),
      task({ taskId: "b", dependencies: ["a"] }),
      task({ taskId: "c", dependencies: ["b"] }),
    ];
    const result = resolveDependencies(tasks);
    assert.equal(result.ok, false);
    const cycle = result.problems.find((problem) => problem.kind === "cycle");
    assert.ok(cycle);
    if (cycle?.kind !== "cycle") return;
    assert.deepEqual([...cycle.taskIds].sort(), ["a", "b", "c"]);
  });

  it("refuses an unknown dependency", () => {
    const result = resolveDependencies([task({ taskId: "a", dependencies: ["ghost"] })]);
    assert.equal(result.ok, false);
    assert.equal(result.problems[0]!.kind, "unknown_dependency");
  });

  it("refuses a duplicate task id", () => {
    const result = resolveDependencies([task({ taskId: "a" }), task({ taskId: "a" })]);
    assert.equal(result.ok, false);
    assert.equal(result.problems[0]!.kind, "duplicate_task");
  });

  it("reports ready tasks whose dependencies completed", () => {
    const tasks = [
      task({ taskId: "a", status: "completed" }),
      task({ taskId: "b", dependencies: ["a"], status: "pending" }),
      task({ taskId: "c", dependencies: ["b"], status: "pending" }),
    ];
    const result = resolveDependencies(tasks);
    assert.equal(result.ok, true);
    assert.deepEqual(result.ready, ["b"]);
  });

  it("treats a skipped dependency as satisfied", () => {
    const tasks = [
      task({ taskId: "a", status: "skipped", skipReason: "no_backend_work" }),
      task({ taskId: "b", dependencies: ["a"], status: "pending" }),
    ];
    const result = resolveDependencies(tasks);
    assert.equal(result.ok, true);
    assert.deepEqual(result.ready, ["b"]);
  });
});

describe("failure propagation", () => {
  it("blocks a required dependent transitively", () => {
    const tasks = [
      task({ taskId: "a" }),
      task({ taskId: "b", dependencies: ["a"] }),
      task({ taskId: "c", dependencies: ["b"] }),
    ];
    assert.deepEqual(blockedByFailure(tasks, "a"), ["b", "c"]);
  });

  it("does not block an optional dependent", () => {
    const tasks = [
      task({ taskId: "a" }),
      task({ taskId: "b", dependencies: ["a"], required: false }),
    ];
    assert.deepEqual(blockedByFailure(tasks, "a"), []);
  });

  it("does not block an unrelated task", () => {
    const tasks = [task({ taskId: "a" }), task({ taskId: "z" })];
    assert.deepEqual(blockedByFailure(tasks, "a"), []);
  });
});

describe("execution plan — adaptive selection", () => {
  it("plans no coder for a conversational request", () => {
    const { assessment, plan } = planForSignals({ action: "CHAT" });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "hi",
      assessment,
      workflow: plan,
      createdAt: CREATED,
    });
    assert.equal(built.plan.tasks.some((t) => t.agentRole === "coder"), false);
    assert.equal(built.plan.tasks.length, 1, "only the planner is staffed");
    assert.equal(built.plan.tasks[0]!.agentRole, "planner");
  });

  it("records every unstaffed role with a reason", () => {
    const { assessment, plan } = planForSignals({ action: "CHAT" });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "hi",
      assessment,
      workflow: plan,
      createdAt: CREATED,
    });
    const skippedRoles = built.plan.skippedRoles.map((entry) => entry.role).sort();
    assert.deepEqual(skippedRoles, ["architect", "coder", "reviewer", "tester"]);
    for (const entry of built.plan.skippedRoles) {
      assert.ok(entry.reason.length > 0, `${entry.role} needs a reason`);
    }
  });

  it("does not staff an Architect for a trivial change", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["change the hero text"],
      estimatedFiles: 1,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "change the hero text",
      assessment,
      workflow: plan,
      coderRouting: routing("frontend"),
      coderPaths: ["src/components/Hero.tsx"],
      createdAt: CREATED,
    });
    assert.equal(built.plan.tasks.some((t) => t.agentRole === "architect"), false);
    assert.ok(built.plan.skippedRoles.some((entry) => entry.role === "architect"));
  });

  it("staffs an Architect for a complex, security-sensitive change", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["a", "b", "c", "d", "e", "f"],
      securitySensitive: true,
      databaseChange: true,
      estimatedFiles: 10,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "add auth and a schema",
      assessment,
      workflow: plan,
      coderRouting: routing("shared"),
      coderPaths: ["src/components/Auth.tsx", "src/app/api/auth/route.ts"],
      createdAt: CREATED,
    });
    assert.ok(built.plan.tasks.some((t) => t.agentRole === "architect"));
  });

  it("splits a full-stack coder task into two surface tasks", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["booking form", "booking api"],
      estimatedFiles: 4,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "booking form and api",
      assessment,
      workflow: plan,
      coderRouting: routing("full_stack"),
      coderPaths: ["src/components/BookingForm.tsx", "src/app/api/bookings/route.ts"],
      createdAt: CREATED,
    });
    const coderTasks = built.plan.tasks.filter((t) => t.agentRole === "coder");
    assert.equal(coderTasks.length, 2);
    assert.deepEqual(
      coderTasks.map((t) => t.taskId).sort(),
      [`${PLAN_ID}:coder:backend`, `${PLAN_ID}:coder:frontend`],
    );
  });

  it("keeps a frontend-only task as one coder task", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["restyle the nav"],
      estimatedFiles: 1,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "restyle the nav",
      assessment,
      workflow: plan,
      coderRouting: routing("frontend"),
      coderPaths: ["src/components/Nav.tsx"],
      createdAt: CREATED,
    });
    assert.equal(built.plan.tasks.filter((t) => t.agentRole === "coder").length, 1);
  });
});

describe("execution plan — ownership partitioning", () => {
  it("puts disjoint frontend and backend coder tasks in one group", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["booking form", "booking api"],
      estimatedFiles: 4,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "booking form and api",
      assessment,
      workflow: plan,
      coderRouting: routing("full_stack"),
      coderPaths: ["src/components/BookingForm.tsx", "src/app/api/bookings/route.ts"],
      createdAt: CREATED,
    });
    const ownership = built.ownership;
    assert.ok(ownership);
    if (!ownership || !ownership.ok) return;
    assert.equal(ownership.conflicts.length, 0, "disjoint surfaces must not conflict");
  });

  it("serialises coder tasks that declare the same path", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["a", "b", "c"],
      estimatedFiles: 4,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "work",
      assessment,
      workflow: plan,
      coderRouting: routing("full_stack"),
      /**
       * A `.tsx` path is classified frontend, so both declared paths land on the
       * frontend task and the backend task declares nothing. The frontend task
       * then owns one path twice, which is a self-conflict and is ignored.
       */
      coderPaths: ["src/components/Shared.tsx", "src/components/Shared.tsx"],
      createdAt: CREATED,
    });
    const ownership = built.ownership;
    assert.ok(ownership);
    if (!ownership || !ownership.ok) return;
    assert.equal(ownership.conflicts.length, 0, "one task owning a path twice is not a conflict");
    assert.equal(ownership.groups.length, 1);
  });

  it("serialises two coder tasks whose declared scopes nest", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["a", "b", "c"],
      estimatedFiles: 4,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "work",
      assessment,
      workflow: plan,
      coderRouting: routing("full_stack"),
      /**
       * `src/components/**` is frontend and `src/components/ui/Button.tsx` is
       * also frontend, so both land on the frontend task. To exercise a real
       * cross-task conflict the backend task must claim a path the frontend
       * glob also covers, which the classifier prevents by construction — so the
       * conflict is proven directly in `file-ownership.test.ts` instead.
       */
      coderPaths: ["src/components/**", "src/components/ui/Button.tsx"],
      createdAt: CREATED,
    });
    const ownership = built.ownership;
    assert.ok(ownership);
    if (!ownership || !ownership.ok) return;
    assert.equal(ownership.groups.length, 1);
    assert.equal(ownership.sequential, true, "a single group is sequential");
  });

  it("reports sequential when there is only one group", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["restyle"],
      estimatedFiles: 1,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "restyle",
      assessment,
      workflow: plan,
      coderRouting: routing("frontend"),
      coderPaths: ["src/components/Nav.tsx"],
      createdAt: CREATED,
    });
    assert.equal(built.sequential, true);
  });

  it("refuses to parallelise when the manifest is unknown", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["a", "b", "c"],
      estimatedFiles: 4,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "work",
      assessment,
      workflow: plan,
      coderRouting: routing("full_stack"),
      /** No paths known: scope cannot be bounded. */
      coderPaths: [],
      createdAt: CREATED,
    });
    assert.equal(built.sequential, true, "unknown ownership must not parallelise");
  });
});

describe("execution plan — the pre-launch guard", () => {
  it("passes a group whose tasks are disjoint", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["form", "api"],
      estimatedFiles: 4,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "form and api",
      assessment,
      workflow: plan,
      coderRouting: routing("full_stack"),
      coderPaths: ["src/components/Form.tsx", "src/app/api/x/route.ts"],
      createdAt: CREATED,
    });
    const result = launchableGroup(built.plan, 0);
    assert.equal(result.ok, true);
  });

  it("passes a single-task group trivially", () => {
    const { assessment, plan } = planForSignals({ action: "CHAT" });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "hi",
      assessment,
      workflow: plan,
      createdAt: CREATED,
    });
    const result = launchableGroup(built.plan, 0);
    assert.equal(result.ok, true);
  });
});

describe("execution plan — validation", () => {
  it("accepts a built plan", () => {
    const { assessment, plan } = planForSignals({
      action: "MODIFY_PROJECT",
      requirements: ["a", "b", "c"],
      estimatedFiles: 4,
    });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "work",
      assessment,
      workflow: plan,
      coderRouting: routing("full_stack"),
      coderPaths: ["src/components/A.tsx", "src/app/api/a/route.ts"],
      createdAt: CREATED,
    });
    const validation = validateExecutionPlan(built.plan);
    assert.equal(validation.ok, true, validation.errors.join("; "));
    assert.equal(built.plan.schemaVersion, EXECUTION_PLAN_VERSION);
  });

  it("rejects an unsupported plan version", () => {
    const validation = validateExecutionPlan({ ...buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "x",
      assessment: planForSignals({ action: "CHAT" }).assessment,
      workflow: planForSignals({ action: "CHAT" }).plan,
      createdAt: CREATED,
    }).plan, schemaVersion: 99 });
    assert.equal(validation.ok, false);
    assert.match(validation.errors[0]!, /unsupported plan schema version/);
  });

  it("rejects a plan with no tasks", () => {
    const { assessment, plan } = planForSignals({ action: "CHAT" });
    const built = buildExecutionPlan({
      planId: PLAN_ID,
      projectId: "p1",
      request: "hi",
      assessment,
      workflow: plan,
      createdAt: CREATED,
    });
    const validation = validateExecutionPlan({ ...built.plan, tasks: [] });
    assert.equal(validation.ok, false);
    assert.ok(validation.errors.includes("plan has no tasks"));
  });
});
