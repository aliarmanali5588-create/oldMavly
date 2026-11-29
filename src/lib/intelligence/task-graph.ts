/**
 * ═══ VERSIONED AGENT TASK CONTRACTS AND DEPENDENCY GRAPH ═════════════════════
 *
 * The orchestrator plans STAGES (`task-assessment.ts`): "these roles, in this
 * order, with this gate". A stage is the right unit for deciding WHO runs. It is
 * the wrong unit for deciding WHAT each agent is allowed to touch, because two
 * agents in one stage may write different files and must be able to run together
 * while two others must not.
 *
 * This module is the missing middle: a durable, validated task graph between the
 * stage plan and the agent calls.
 *
 * ═══⚠️ IT COMPLEMENTS THE EXISTING CONTRACTS, IT DOES NOT REPLACE THEM ═══════
 *
 *   · `handoff.ts` (AgentHandoff, v1) is the agent's OUTPUT contract and is
 *     already validated. It is reused unchanged as the result shape.
 *   · `contracts.ts` (UserIntent, v1) is the Planner's output.
 *   · `findings.ts` (Finding) is the review vocabulary.
 *
 * What did not exist is the INPUT contract: what a task is, what it may write,
 * what it depends on, and how a malformed one is refused. That is `AgentTask`.
 *
 * ═══⚠️ NO NEW VALIDATION DEPENDENCY ══════════════════════════════════════════
 *
 * Validation is hand-written against the same style `validateHandoff` already
 * uses. Adding zod or ajv for six interfaces would be a dependency for its own
 * sake, and `AGENTS.md` asks for a concrete need.
 *
 * ═══⚠️ UNSUPPORTED VERSIONS ARE REFUSED, NEVER REINTERPRETED ════════════════
 *
 * A v2 task arriving at a v1 reader is a hard refusal with a named reason. The
 * alternative — best-effort field mapping — silently drops whatever the newer
 * version added, which is how a contract becomes a suggestion.
 *
 * Pure: no I/O, no clock, no model.
 */

import { AGENT_ROLES, isAgentRole, type AgentRole } from "./agent-roles";
import type { OwnershipClaim, OwnershipSurface } from "./file-ownership";

export const AGENT_TASK_VERSION = 1 as const;

export const TASK_STATUSES = [
  "pending",
  "ready",
  "running",
  "completed",
  "failed",
  "skipped",
  "blocked",
] as const;
export type AgentTaskStatus = (typeof TASK_STATUSES)[number];

export function isAgentTaskStatus(value: unknown): value is AgentTaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

/**
 * Why a task was not run. Recorded rather than inferred, because "skipped" and
 * "never planned" are different facts and an audit trail that blurs them is
 * useless for cost review.
 */
export const SKIP_REASONS = [
  "not_required_by_plan",
  "no_backend_work",
  "no_frontend_work",
  "no_meaningful_test_task",
  "architect_not_justified",
  "review_not_required",
  "dependency_failed",
  "invocation_ceiling",
  "cancelled",
] as const;
export type SkipReason = (typeof SKIP_REASONS)[number];

export function isSkipReason(value: unknown): value is SkipReason {
  return typeof value === "string" && (SKIP_REASONS as readonly string[]).includes(value);
}

export interface AgentTask {
  schemaVersion: typeof AGENT_TASK_VERSION;
  taskId: string;
  runId: string | null;
  planId: string;
  agentRole: AgentRole;
  /** The one thing this task must achieve. Not a restatement of the request. */
  objective: string;
  /** Bounded, role-relevant context references. Never the whole repository. */
  inputContext: readonly string[];
  requiredCapabilities: readonly string[];
  /** Task ids that must reach `completed` before this one may start. */
  dependencies: readonly string[];
  /** Paths or globs this task may write. Empty means read-only. */
  ownedFiles: readonly string[];
  acceptanceCriteria: readonly string[];
  constraints: readonly string[];
  status: AgentTaskStatus;
  /** Present only when `status` is `skipped`. */
  skipReason: SkipReason | null;
  /** True when a failure of this task must block its dependents. */
  required: boolean;
}

export interface AgentTaskValidation {
  ok: boolean;
  errors: string[];
}

const MAX_LIST = 40;
const MAX_TEXT = 2_000;

function isNonEmptyString(value: unknown, max = MAX_TEXT): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max;
}

function isStringList(value: unknown, max = MAX_LIST): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= max &&
    value.every((item) => typeof item === "string" && item.length <= MAX_TEXT)
  );
}

/**
 * Validate one task at the agent boundary.
 *
 * ⚠️ THE VERSION CHECK COMES FIRST. Every later check assumes v1 field
 * semantics, so running them against a v2 payload would produce confident
 * nonsense instead of a clean refusal.
 */
export function validateAgentTask(value: unknown): AgentTaskValidation {
  const errors: string[] = [];
  if (!value || typeof value !== "object") {
    return { ok: false, errors: ["task is not an object"] };
  }
  const task = value as Record<string, unknown>;

  if (task.schemaVersion !== AGENT_TASK_VERSION) {
    return {
      ok: false,
      errors: [
        `unsupported task schema version ${String(task.schemaVersion)}; this reader accepts ${AGENT_TASK_VERSION} only`,
      ],
    };
  }

  if (!isNonEmptyString(task.taskId, 200)) errors.push("missing taskId");
  if (!isNonEmptyString(task.planId, 200)) errors.push("missing planId");
  if (!isAgentRole(task.agentRole)) errors.push("unknown agentRole");
  if (!isNonEmptyString(task.objective)) errors.push("missing objective");
  if (!isStringList(task.inputContext)) errors.push("inputContext must be a string list");
  if (!isStringList(task.requiredCapabilities)) errors.push("requiredCapabilities must be a string list");
  if (!isStringList(task.dependencies)) errors.push("dependencies must be a string list");
  if (!isStringList(task.ownedFiles)) errors.push("ownedFiles must be a string list");
  if (!isStringList(task.acceptanceCriteria)) errors.push("acceptanceCriteria must be a string list");
  if (!isStringList(task.constraints)) errors.push("constraints must be a string list");
  if (!isAgentTaskStatus(task.status)) errors.push("unknown status");
  if (typeof task.required !== "boolean") errors.push("required must be a boolean");
  if (task.runId !== null && !isNonEmptyString(task.runId, 200)) errors.push("runId must be a string or null");

  if (task.status === "skipped" && !isSkipReason(task.skipReason)) {
    errors.push("a skipped task must carry a skipReason");
  }
  if (task.status !== "skipped" && task.skipReason !== null && task.skipReason !== undefined) {
    errors.push("only a skipped task may carry a skipReason");
  }

  /** A task cannot depend on itself; that is an unstartable task, not a cycle. */
  if (Array.isArray(task.dependencies) && task.dependencies.includes(task.taskId)) {
    errors.push("a task cannot depend on itself");
  }

  return { ok: errors.length === 0, errors };
}

/** Build a task with the defaults this codebase uses, so callers stay terse. */
export function buildAgentTask(input: {
  taskId: string;
  planId: string;
  runId?: string | null;
  agentRole: AgentRole;
  objective: string;
  inputContext?: readonly string[];
  requiredCapabilities?: readonly string[];
  dependencies?: readonly string[];
  ownedFiles?: readonly string[];
  acceptanceCriteria?: readonly string[];
  constraints?: readonly string[];
  status?: AgentTaskStatus;
  skipReason?: SkipReason | null;
  required?: boolean;
}): AgentTask {
  return {
    schemaVersion: AGENT_TASK_VERSION,
    taskId: input.taskId,
    runId: input.runId ?? null,
    planId: input.planId,
    agentRole: input.agentRole,
    objective: input.objective,
    inputContext: [...(input.inputContext ?? [])].slice(0, MAX_LIST),
    requiredCapabilities: [...(input.requiredCapabilities ?? [])].slice(0, MAX_LIST),
    dependencies: [...(input.dependencies ?? [])].slice(0, MAX_LIST),
    ownedFiles: [...(input.ownedFiles ?? [])].slice(0, MAX_LIST),
    acceptanceCriteria: [...(input.acceptanceCriteria ?? [])].slice(0, MAX_LIST),
    constraints: [...(input.constraints ?? [])].slice(0, MAX_LIST),
    status: input.status ?? "pending",
    skipReason: input.skipReason ?? null,
    required: input.required ?? true,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * DEPENDENCY GRAPH
 * ═══════════════════════════════════════════════════════════════════════════ */

export type GraphProblem =
  | { kind: "unknown_dependency"; taskId: string; dependency: string }
  | { kind: "cycle"; taskIds: string[] }
  | { kind: "duplicate_task"; taskId: string }
  | { kind: "invalid_task"; taskId: string; errors: string[] };

export interface DependencyResolution {
  ok: boolean;
  problems: GraphProblem[];
  /** Task ids in a valid execution order. Empty when the graph is invalid. */
  order: string[];
  /** Tasks whose dependencies are all satisfied, in declaration order. */
  ready: string[];
}

/**
 * Resolve dependencies into an execution order.
 *
 * ⚠️ A CYCLE IS A HARD FAILURE, NOT A WARNING. A cyclic plan cannot be executed
 * in any order, so returning a partial order would let a caller run half a plan
 * and report success. Kahn's algorithm leaves the cycle members unordered; those
 * are exactly the ids reported.
 */
export function resolveDependencies(tasks: readonly AgentTask[]): DependencyResolution {
  const problems: GraphProblem[] = [];
  const byId = new Map<string, AgentTask>();

  for (const task of tasks) {
    const validation = validateAgentTask(task);
    if (!validation.ok) {
      problems.push({ kind: "invalid_task", taskId: task.taskId, errors: validation.errors });
      continue;
    }
    if (byId.has(task.taskId)) {
      problems.push({ kind: "duplicate_task", taskId: task.taskId });
      continue;
    }
    byId.set(task.taskId, task);
  }

  if (problems.length > 0) {
    return { ok: false, problems, order: [], ready: [] };
  }

  for (const task of byId.values()) {
    for (const dependency of task.dependencies) {
      if (!byId.has(dependency)) {
        problems.push({ kind: "unknown_dependency", taskId: task.taskId, dependency });
      }
    }
  }
  if (problems.length > 0) {
    return { ok: false, problems, order: [], ready: [] };
  }

  const order: string[] = [];
  const settled = new Set<string>();
  const remaining = new Map<string, AgentTask>(byId);

  while (remaining.size > 0) {
    const batch = [...remaining.values()].filter((task) =>
      task.dependencies.every((dependency) => settled.has(dependency)),
    );
    if (batch.length === 0) {
      problems.push({ kind: "cycle", taskIds: [...remaining.keys()] });
      return { ok: false, problems, order: [], ready: [] };
    }
    for (const task of batch) {
      order.push(task.taskId);
      settled.add(task.taskId);
      remaining.delete(task.taskId);
    }
  }

  const ready = tasks
    .filter((task) => task.status === "pending" || task.status === "ready")
    .filter((task) => task.dependencies.every((dependency) => {
      const parent = byId.get(dependency);
      return parent?.status === "completed" || parent?.status === "skipped";
    }))
    .map((task) => task.taskId);

  return { ok: true, problems, order, ready };
}

/**
 * Which tasks a failure blocks.
 *
 * ⚠️ A SKIPPED DEPENDENCY DOES NOT BLOCK. A skipped task was deliberately not
 * required, so its dependents are still valid — that is the whole point of
 * recording a skip reason instead of leaving a hole.
 */
export function blockedByFailure(
  tasks: readonly AgentTask[],
  failedTaskId: string,
): string[] {
  const blocked = new Set<string>();
  let frontier = [failedTaskId];
  while (frontier.length > 0) {
    const next: string[] = [];
    for (const task of tasks) {
      if (blocked.has(task.taskId) || task.taskId === failedTaskId) continue;
      if (!task.dependencies.some((dependency) => frontier.includes(dependency))) continue;
      /**
       * ⚠️ AN OPTIONAL DEPENDENT IS RECORDED, NOT BLOCKED, AND THE CHAIN STOPS
       * THERE. Continuing past it would block a required grandchild on a failure
       * its own optional parent already absorbed.
       */
      if (!task.required) continue;
      blocked.add(task.taskId);
      next.push(task.taskId);
    }
    frontier = next;
  }
  return [...blocked];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * EXECUTION PLAN
 * ═══════════════════════════════════════════════════════════════════════════ */

export const EXECUTION_PLAN_VERSION = 1 as const;

export type PlanStatus =
  | "planned"
  | "running"
  | "completed"
  | "failed"
  | "blocked"
  | "cancelled";

export interface ExecutionPlan {
  schemaVersion: typeof EXECUTION_PLAN_VERSION;
  planId: string;
  projectId: string;
  runId: string | null;
  /** The untouched user request this plan serves. */
  request: string;
  /** The stage plan that produced it, for traceability. */
  workflowKind: string;
  tasks: readonly AgentTask[];
  /** Roles that were considered and deliberately not staffed. */
  skippedRoles: readonly { role: AgentRole; reason: SkipReason }[];
  /** Parallel groups from `file-ownership.ts`, as task-id sets. */
  parallelGroups: readonly string[][];
  maxReworkCycles: number;
  status: PlanStatus;
  createdAt: string;
}

export interface ExecutionPlanValidation {
  ok: boolean;
  errors: string[];
}

export function validateExecutionPlan(value: unknown): ExecutionPlanValidation {
  const errors: string[] = [];
  if (!value || typeof value !== "object") return { ok: false, errors: ["plan is not an object"] };
  const plan = value as Record<string, unknown>;

  if (plan.schemaVersion !== EXECUTION_PLAN_VERSION) {
    return {
      ok: false,
      errors: [
        `unsupported plan schema version ${String(plan.schemaVersion)}; this reader accepts ${EXECUTION_PLAN_VERSION} only`,
      ],
    };
  }

  if (!isNonEmptyString(plan.planId, 200)) errors.push("missing planId");
  if (!isNonEmptyString(plan.projectId, 200)) errors.push("missing projectId");
  if (plan.runId !== null && !isNonEmptyString(plan.runId, 200)) errors.push("runId must be a string or null");
  if (!isNonEmptyString(plan.request)) errors.push("missing request");
  if (typeof plan.maxReworkCycles !== "number" || plan.maxReworkCycles < 0) {
    errors.push("maxReworkCycles must be a non-negative number");
  }
  if (!Array.isArray(plan.tasks) || plan.tasks.length === 0) errors.push("plan has no tasks");

  if (Array.isArray(plan.tasks)) {
    for (const task of plan.tasks) {
      const validation = validateAgentTask(task);
      if (!validation.ok) {
        const id = (task as { taskId?: unknown })?.taskId;
        errors.push(`task ${String(id)}: ${validation.errors.join("; ")}`);
      }
    }
  }

  /** ⚠️ EVERY PLANNED ROLE MUST APPEAR IN THE TASK LIST OR IN skippedRoles. */
  if (Array.isArray(plan.tasks) && Array.isArray(plan.skippedRoles)) {
    const staffed = new Set(
      plan.tasks
        .map((task) => (task as { agentRole?: unknown }).agentRole)
        .filter((role): role is AgentRole => isAgentRole(role)),
    );
    for (const entry of plan.skippedRoles) {
      const role = (entry as { role?: unknown })?.role;
      if (isAgentRole(role) && staffed.has(role)) {
        errors.push(`role ${role} is both staffed and skipped`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

/** Every role the plan accounts for, staffed or explicitly skipped. */
export function accountedRoles(plan: ExecutionPlan): AgentRole[] {
  const roles = new Set<AgentRole>();
  for (const task of plan.tasks) roles.add(task.agentRole);
  for (const entry of plan.skippedRoles) roles.add(entry.role);
  return AGENT_ROLES.filter((role) => roles.has(role));
}

/** Ownership claims derived from the plan's tasks, for `planFileOwnership`. */
export function ownershipClaimsFromPlan(plan: ExecutionPlan): OwnershipClaim[] {
  return plan.tasks
    .filter((task) => task.agentRole === "coder" && task.ownedFiles.length > 0)
    .map((task) => ({
      taskId: task.taskId,
      surface: surfaceForTask(task),
      paths: task.ownedFiles,
      source: "declared" as const,
    }));
}

/**
 * The surface a coder task writes. Derived from the task id convention the
 * caller uses (`...frontend...` / `...backend...`), defaulting to `shared` so an
 * unlabelled coder task can never be treated as safely parallel.
 */
function surfaceForTask(task: AgentTask): OwnershipSurface {
  const id = task.taskId.toLowerCase();
  if (id.includes("frontend")) return "frontend";
  if (id.includes("backend")) return "backend";
  return "shared";
}
