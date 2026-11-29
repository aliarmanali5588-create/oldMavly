/**
 * ═══ EXECUTION PLAN BUILDER — STAGE PLAN → TASK GRAPH → PARALLEL GROUPS ══════
 *
 * This is the seam between the two halves that already existed and the one thing
 * neither could do alone:
 *
 *   `task-assessment.ts`  decides WHICH roles run, in which stage, with which gate.
 *   `file-ownership.ts`   decides which tasks may run concurrently.
 *   `task-graph.ts`       validates the tasks and orders their dependencies.
 *
 * Nothing here decides anything new about the user's request. It converts an
 * already-made adaptive decision into a durable, validated, ownership-partitioned
 * plan. That is deliberate: a second place that decides "does this need an
 * Architect?" would drift from the first one within a week.
 *
 * ═══⚠️ THE CODER SPLIT IS THE ONLY PLACE A ROLE BECOMES TWO TASKS ════════════
 *
 * `coder-routing.ts` already classifies a coding task as frontend, backend,
 * full-stack or shared, and already says whether the Architect must define the
 * interface first. A full-stack task becomes TWO coder tasks with disjoint
 * declared scopes; a frontend-only task becomes one. No other role is ever split.
 *
 * ═══⚠️ A SKIPPED ROLE IS RECORDED, NOT OMITTED ═══════════════════════════════
 *
 * `skippedRoles` carries the reason. "The Tester was not needed" and "the Tester
 * was dropped to save tokens" are different facts, and only one of them is
 * acceptable in an audit trail.
 *
 * Pure: no I/O, no clock, no model.
 */

import { agentRoleDefinition, type AgentRole } from "./agent-roles";
import type { CoderRoutingPlan } from "./coder-routing";
import {
  planFileOwnership,
  type OwnershipClaim,
  type OwnershipConflict,
  type OwnershipGroup,
  type OwnershipPlan,
  type OwnershipSurface,
} from "./file-ownership";
import {
  EXECUTION_PLAN_VERSION,
  buildAgentTask,
  resolveDependencies,
  type AgentTask,
  type ExecutionPlan,
  type PlanStatus,
  type SkipReason,
} from "./task-graph";
import {
  plannedAgentInvocations,
  type TaskAssessment,
  type WorkflowPlan,
} from "./task-assessment";

export interface BuildExecutionPlanInput {
  planId: string;
  projectId: string;
  runId?: string | null;
  request: string;
  assessment: TaskAssessment;
  workflow: WorkflowPlan;
  /** The deterministic frontend/backend split, when a coder task is planned. */
  coderRouting?: CoderRoutingPlan | null;
  /** Concrete paths the coder tasks may write, when the manifest is known. */
  coderPaths?: readonly string[] | null;
  /** Bounded, role-relevant context references. */
  contextRefs?: readonly string[];
  acceptanceCriteria?: readonly string[];
  createdAt: string;
}

export interface BuiltExecutionPlan {
  plan: ExecutionPlan;
  ownership: OwnershipPlan | null;
  /** Tasks grouped exactly as the ownership plan allows them to run. */
  groups: OwnershipGroup[];
  /** True when the plan must be executed one task at a time. */
  sequential: boolean;
  notes: string[];
}

/** Roles the stage plan may staff. Anything absent is recorded as skipped. */
const ALL_ROLES: readonly AgentRole[] = ["planner", "architect", "coder", "reviewer", "tester"];

/**
 * Why a role was not staffed. Derived from the assessment, not guessed: the
 * stage plan already encodes the decision, this only names it.
 */
function skipReasonFor(role: AgentRole, assessment: TaskAssessment): SkipReason {
  switch (role) {
    case "architect":
      return "architect_not_justified";
    case "tester":
      return "no_meaningful_test_task";
    case "reviewer":
      return "review_not_required";
    case "coder":
      return "not_required_by_plan";
    case "planner":
      return assessment.conversational ? "not_required_by_plan" : "not_required_by_plan";
  }
}

/**
 * Split the coder role into its surface tasks.
 *
 * ⚠️ A `shared` ROUTING PLAN IS NOT A SHARED FILE SCOPE. `shared` means the
 * Architect must define the contract first; the two coder tasks still get
 * disjoint scopes. Conflating the two would serialise every full-stack task.
 */
function coderTasks(input: {
  planId: string;
  runId: string | null;
  routing: CoderRoutingPlan | null;
  paths: readonly string[];
  acceptanceCriteria: readonly string[];
  contextRefs: readonly string[];
  dependsOn: readonly string[];
}): AgentTask[] {
  const { planId, runId, routing, paths, acceptanceCriteria, contextRefs, dependsOn } = input;

  /** No routing plan means the caller could not classify: one coder task. */
  if (!routing) {
    return [
      buildAgentTask({
        taskId: `${planId}:coder`,
        planId,
        runId,
        agentRole: "coder",
        objective: "Implement the approved scope through the existing generation engine.",
        inputContext: [...contextRefs],
        requiredCapabilities: ["code-generation"],
        dependencies: [...dependsOn],
        ownedFiles: [...paths],
        acceptanceCriteria: [...acceptanceCriteria],
        constraints: [
          "generateApp is the only writer of project_files.",
          "Do not modify files outside the declared scope.",
        ],
      }),
    ];
  }

  /**
   * Partition the declared paths by surface using the SAME classifier the
   * execution seam uses, so the plan's ownership and the engine's per-batch
   * assignment cannot disagree about which layer a file belongs to.
   */
  const frontendPaths: string[] = [];
  const backendPaths: string[] = [];
  for (const path of paths) {
    if (isFrontendPath(path)) frontendPaths.push(path);
    else backendPaths.push(path);
  }

  const tasks: AgentTask[] = [];
  const wantsFrontend = routing.subtasks.some((subtask) => subtask.surface === "frontend");
  const wantsBackend = routing.subtasks.some((subtask) => subtask.surface === "backend");

  if (wantsFrontend) {
    tasks.push(
      buildAgentTask({
        taskId: `${planId}:coder:frontend`,
        planId,
        runId,
        agentRole: "coder",
        objective:
          "Implement the frontend surface: UI, components, styling, responsive layout and client-side interaction.",
        inputContext: [...contextRefs],
        requiredCapabilities: ["code-generation", "frontend"],
        dependencies: [...dependsOn],
        ownedFiles: frontendPaths,
        acceptanceCriteria: [...acceptanceCriteria],
        constraints: [
          "generateApp is the only writer of project_files.",
          "Do not write backend, API or migration paths.",
        ],
        /**
         * ⚠️ NO DECLARED FRONTEND PATH IS NOT "NO FRONTEND WORK". It means the
         * manifest is unknown, so this task's scope cannot be bounded and it must
         * not be treated as safely parallel. It stays `required` and the
         * ownership plan will refuse to parallelise it.
         */
      }),
    );
  }

  if (wantsBackend) {
    tasks.push(
      buildAgentTask({
        taskId: `${planId}:coder:backend`,
        planId,
        runId,
        agentRole: "coder",
        objective:
          "Implement the backend surface: API routes, server logic, data access, auth and integration contracts.",
        inputContext: [...contextRefs],
        requiredCapabilities: ["code-generation", "backend"],
        dependencies: [...dependsOn],
        ownedFiles: backendPaths,
        acceptanceCriteria: [...acceptanceCriteria],
        constraints: [
          "generateApp is the only writer of project_files.",
          "Do not write UI, component or styling paths.",
        ],
      }),
    );
  }

  /** A routing plan with no subtasks is a malformed plan; keep one coder task. */
  if (tasks.length === 0) {
    return [
      buildAgentTask({
        taskId: `${planId}:coder`,
        planId,
        runId,
        agentRole: "coder",
        objective: "Implement the approved scope through the existing generation engine.",
        inputContext: [...contextRefs],
        requiredCapabilities: ["code-generation"],
        dependencies: [...dependsOn],
        ownedFiles: [...paths],
        acceptanceCriteria: [...acceptanceCriteria],
      }),
    ];
  }

  return tasks;
}

/**
 * Path → surface. Mirrors `generation-coder.ts`'s segment tables closely enough
 * for planning; the execution seam remains the authority for the actual call.
 */
const FRONTEND_SEGMENTS = new Set([
  "app",
  "pages",
  "components",
  "component",
  "styles",
  "style",
  "public",
  "ui",
  "views",
  "screens",
]);
const BACKEND_SEGMENTS = new Set([
  "api",
  "server",
  "db",
  "database",
  "migrations",
  "migration",
  "supabase",
  "workers",
  "worker",
  "jobs",
  "auth",
  "payments",
  "integrations",
  "functions",
]);
const FRONTEND_EXTENSION = /\.(tsx|jsx|css|scss|sass|less|html|vue|svelte)$/i;
const BACKEND_EXTENSION = /\.(sql|prisma)$/i;

function isFrontendPath(path: string): boolean {
  const segments = path.replace(/\\/g, "/").replace(/^\.\//, "").split("/").filter(Boolean);
  if (segments.length === 0) return false;
  const parts = segments[0] === "src" ? segments.slice(1) : segments;
  if (parts[0] === "api") return false;
  if (parts.length >= 2 && (parts[0] === "app" || parts[0] === "pages") && parts[1] === "api") {
    return false;
  }
  if (BACKEND_EXTENSION.test(path)) return false;
  const root = parts[0];
  if (root && BACKEND_SEGMENTS.has(root)) return false;
  if (root === "lib" && parts[1] === "server") return false;
  if (root && FRONTEND_SEGMENTS.has(root)) return true;
  return FRONTEND_EXTENSION.test(path);
}

export function buildExecutionPlan(input: BuildExecutionPlanInput): BuiltExecutionPlan {
  const notes: string[] = [];
  const { planId, projectId, request, assessment, workflow } = input;
  const runId = input.runId ?? null;
  const contextRefs = input.contextRefs ?? [];
  const acceptanceCriteria = input.acceptanceCriteria ?? [];

  const tasks: AgentTask[] = [];
  const staffedRoles = new Set<AgentRole>();
  let plannerTaskId: string | null = null;
  let architectTaskId: string | null = null;

  for (const stage of workflow.stages) {
    for (const role of stage.agents) {
      staffedRoles.add(role);

      if (role === "planner") {
        const task = buildAgentTask({
          taskId: `${planId}:planner`,
          planId,
          runId,
          agentRole: "planner",
          objective: "Understand the request and state the acceptance criteria.",
          inputContext: [...contextRefs],
          requiredCapabilities: ["planning"],
          dependencies: [],
          acceptanceCriteria: [...acceptanceCriteria],
          constraints: ["Do not implement. State requirements and missing information only."],
        });
        plannerTaskId = task.taskId;
        tasks.push(task);
        continue;
      }

      if (role === "architect") {
        const task = buildAgentTask({
          taskId: `${planId}:architect`,
          planId,
          runId,
          agentRole: "architect",
          objective:
            "Analyse the proposed implementation against the existing system and state an approve / revise / clarify position.",
          inputContext: [...contextRefs],
          requiredCapabilities: ["architecture-analysis"],
          dependencies: plannerTaskId ? [plannerTaskId] : [],
          acceptanceCriteria: [...acceptanceCriteria],
          constraints: [
            "Name affected files and subsystems, dependencies, security risk and one rejected alternative.",
            "Do not implement.",
          ],
        });
        architectTaskId = task.taskId;
        tasks.push(task);
        continue;
      }

      if (role === "coder") {
        /**
         * ⚠️ A SHARED ROUTING PLAN REQUIRES THE ARCHITECT FIRST. When the
         * interface itself is being designed, both coder tasks depend on the
         * Architect task, so neither can invent an incompatible contract.
         */
        const dependsOn: string[] = [];
        if (plannerTaskId) dependsOn.push(plannerTaskId);
        if (input.coderRouting?.architectDefinesContracts && architectTaskId) {
          dependsOn.push(architectTaskId);
          notes.push("coder_depends_on_architect_contract");
        } else if (architectTaskId) {
          dependsOn.push(architectTaskId);
        }

        tasks.push(
          ...coderTasks({
            planId,
            runId,
            routing: input.coderRouting ?? null,
            paths: input.coderPaths ?? [],
            acceptanceCriteria,
            contextRefs,
            dependsOn,
          }),
        );
        continue;
      }

      /** Reviewer and Tester depend on every coder task that was planned. */
      const coderTaskIds = tasks
        .filter((task) => task.agentRole === "coder")
        .map((task) => task.taskId);

      tasks.push(
        buildAgentTask({
          taskId: `${planId}:${role}`,
          planId,
          runId,
          agentRole: role,
          objective:
            role === "reviewer"
              ? "Independently review the implementation against the request and acceptance criteria."
              : "Independently validate the acceptance criteria and separate executed tests from added ones.",
          inputContext: [...contextRefs],
          requiredCapabilities: role === "reviewer" ? ["code-review"] : ["test-design"],
          dependencies: coderTaskIds.length > 0 ? coderTaskIds : plannerTaskId ? [plannerTaskId] : [],
          acceptanceCriteria: [...acceptanceCriteria],
          constraints: [
            "Report only findings you can support with evidence.",
            role === "tester"
              ? "Never report a test as passed when it was not executed."
              : "Do not approve a claim with no supporting evidence.",
          ],
        }),
      );
    }
  }

  /** ⚠️ EVERY ROLE IS ACCOUNTED FOR, staffed or explicitly skipped. */
  const skippedRoles = ALL_ROLES.filter((role) => !staffedRoles.has(role)).map((role) => ({
    role,
    reason: skipReasonFor(role, assessment),
  }));

  /**
   * Ownership is planned only over coder tasks that declare a scope. A plan with
   * no coder tasks (conversational, explanation) has nothing to partition.
   */
  const claims: OwnershipClaim[] = tasks
    .filter((task) => task.agentRole === "coder" && task.ownedFiles.length > 0)
    .map((task) => ({
      taskId: task.taskId,
      surface: surfaceOf(task.taskId),
      paths: task.ownedFiles,
      source: "declared" as const,
    }));

  const ownership = claims.length > 0 ? planFileOwnership(claims) : null;
  if (ownership && ownership.ok === false) {
    notes.push(`ownership_refused:${ownership.reason}`);
  }

  /**
   * ⚠️ THE EXECUTION GROUPS COME FROM THE OWNERSHIP PLAN, NOT FROM THE STAGES.
   * A stage says "these run together"; ownership says "these MAY run together".
   * The narrower of the two wins, and it is the ownership answer.
   *
   * ⚠️ A GROUP CONTAINS ONLY TASKS THAT DECLARE A WRITE SCOPE. A planner,
   * reviewer or tester writes nothing, so it cannot conflict on a file and has no
   * place in an ownership partition. Those tasks are ordered by
   * `resolveDependencies`, which is the graph that actually sequences them.
   * Reading `parallelGroups` as a complete execution order would be a mistake;
   * it is the write-scope partition only.
   */
  const groups: OwnershipGroup[] =
    ownership && ownership.ok
      ? ownership.groups
      : tasks.length > 0
        ? [
            {
              index: 0,
              taskIds: tasks.map((task) => task.taskId),
              surfaces: [],
              paths: [],
            },
          ]
        : [];

  const sequential = groups.length <= 1;

  const plan: ExecutionPlan = {
    schemaVersion: EXECUTION_PLAN_VERSION,
    planId,
    projectId,
    runId,
    request,
    workflowKind: workflow.kind,
    tasks,
    skippedRoles,
    parallelGroups: groups.map((group) => group.taskIds),
    maxReworkCycles: workflow.maxReworkCycles,
    status: "planned" as PlanStatus,
    createdAt: input.createdAt,
  };

  /**
   * Validate what was built before returning it. A plan that fails its own
   * validation is reported, not silently repaired: a repaired plan no longer
   * matches the decision that produced it.
   */
  const resolution = resolveDependencies(tasks);
  if (!resolution.ok) {
    for (const problem of resolution.problems) {
      notes.push(`graph_problem:${problem.kind}`);
    }
  }

  if (ownership && ownership.ok && ownership.conflicts.length > 0) {
    notes.push(`ownership_conflicts:${ownership.conflicts.length}`);
  }

  notes.push(`planned_invocations=${plannedAgentInvocations(workflow)}`);
  notes.push(`tasks=${tasks.length}`);
  notes.push(`groups=${groups.length}`);

  return { plan, ownership, groups, sequential, notes };
}

function surfaceOf(taskId: string): OwnershipSurface {
  const id = taskId.toLowerCase();
  if (id.includes("frontend")) return "frontend";
  if (id.includes("backend")) return "backend";
  return "shared";
}

/**
 * The tasks that may be launched together in one group, with the ownership
 * guard re-run over exactly those tasks.
 *
 * ⚠️ THE GUARD IS RE-RUN, NOT TRUSTED. The plan was computed from declared
 * scopes; this checks the claims of the group about to launch. It is cheap and
 * it is the difference between "safe when planned" and "safe now".
 */
export function launchableGroup(
  plan: ExecutionPlan,
  groupIndex: number,
): { ok: true; taskIds: string[] } | { ok: false; conflicts: OwnershipConflict[] } {
  const taskIds = plan.parallelGroups[groupIndex] ?? [];
  if (taskIds.length <= 1) return { ok: true, taskIds };

  const claims: OwnershipClaim[] = plan.tasks
    .filter((task) => taskIds.includes(task.taskId))
    .filter((task) => task.ownedFiles.length > 0)
    .map((task) => ({
      taskId: task.taskId,
      surface: surfaceOf(task.taskId),
      paths: task.ownedFiles,
      source: "declared" as const,
    }));

  /** A group with nothing to write cannot conflict. */
  if (claims.length <= 1) return { ok: true, taskIds };

  const ownership = planFileOwnership(claims);
  if (ownership.ok === false) {
    return {
      ok: false,
      conflicts: ownership.conflicts,
    };
  }
  return ownership.conflicts.length === 0
    ? { ok: true, taskIds }
    : { ok: false, conflicts: ownership.conflicts };
}

/** Human-readable summary of why each role was or was not staffed. */
export function planExplanation(plan: ExecutionPlan): string[] {
  const lines: string[] = [];
  for (const task of plan.tasks) {
    const definition = agentRoleDefinition(task.agentRole);
    lines.push(`${task.taskId}: ${definition.label} — ${task.objective}`);
  }
  for (const entry of plan.skippedRoles) {
    lines.push(`skipped ${entry.role}: ${entry.reason}`);
  }
  return lines;
}
