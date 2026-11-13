/**
 * ═══ WORKFLOW PERSISTENCE (WORKER-OWNED) ════════════════════════════════════
 *
 * Every write goes through the caller-scoped client the run already owns. In
 * worker mode that is the confined service-role client, after `run-agent`
 * re-verified the project owner; in any other mode the caller passes `null` and
 * no workflow is created. The browser has SELECT-only RLS and can never write a
 * task, an event or a state transition directly.
 *
 * ⚠️ TRANSITIONS ARE COMPARE-AND-SET. `transitionTask`/`updateWorkflow` include
 * the expected current status/state in the UPDATE. A duplicate queue delivery
 * or a stale worker therefore gets `null` instead of rewriting a terminal row.
 *
 * ⚠️ A MISSING MIGRATION IS `migration_required`, never a silent no-op that makes
 * the workspace claim a workflow exists.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import type {
  AgentOutput,
  AgentTask,
  AgentTaskDefinition,
  AgentTaskStatus,
  TaskComplexity,
  WorkflowEventRow,
  WorkflowRow,
  WorkflowState,
} from "./contracts";
import { isAgentRole, isAgentTaskKind, isAgentTaskStatus } from "./contracts";

export type WorkflowStoreCode =
  | "unavailable"
  | "migration_required"
  | "conflict"
  | "unauthorized"
  | "not_found"
  | "error";

export interface WorkflowStoreFailure {
  ok: false;
  code: WorkflowStoreCode;
  error: string;
}

export type WorkflowStoreResult<T> = { ok: true; data: T } | WorkflowStoreFailure;

export function isWorkflowStoreFailure<T>(
  result: WorkflowStoreResult<T>,
): result is WorkflowStoreFailure {
  return result.ok === false;
}

const WORKFLOW_COLUMNS =
  "id,project_id,run_id,user_id,state,complexity,prompt_excerpt,plan_context,design_directives,summary,error_class,provider_calls,repair_attempts,reported_cost_usd,cost_known,started_at,finished_at,created_at,updated_at";

const TASK_COLUMNS =
  "id,workflow_id,project_id,task_key,role,kind,title,status,depends_on,writes_files,required,max_attempts,attempt,idempotency_key,output,error_class,error_summary,started_at,finished_at,created_at,updated_at";

function failure(code: WorkflowStoreCode, error: string): WorkflowStoreFailure {
  return { ok: false, code, error };
}

function mapError(scope: string, error: { code?: string; message?: string } | null): WorkflowStoreFailure {
  const code = error?.code ?? "unknown";
  console.warn(`[orchestration] ${scope} failed (${code})`);
  if (
    code === "42P01" ||
    code === "42703" ||
    code === "PGRST202" ||
    code === "PGRST204" ||
    code === "PGRST205"
  ) {
    const migration = scope.includes("reconcile") || scope.includes("cancel")
      ? "supabase/migrations/66_workflow_lifecycle_reconciliation.sql"
      : "supabase/migrations/29_multi_agent_orchestration.sql";
    return failure(
      "migration_required",
      `Workflow storage is not installed. Apply ${migration}.`,
    );
  }
  if (code === "28000" || code === "42501") {
    return failure("unauthorized", "This project is not authorized for workflow storage.");
  }
  if (code === "23505") {
    return failure("conflict", "The workflow record already exists.");
  }
  return failure("error", "Could not complete the workflow storage operation.");
}

function taskFromRow(row: Record<string, unknown>): AgentTask {
  const dependsOn = Array.isArray(row.depends_on)
    ? row.depends_on
        .map((entry) => {
          if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
          const record = entry as Record<string, unknown>;
          const key = typeof record.key === "string" ? record.key : null;
          if (!key) return null;
          return { key, required: record.required !== false };
        })
        .filter((entry): entry is { key: string; required: boolean } => entry !== null)
    : [];

  const output =
    row.output && typeof row.output === "object" && !Array.isArray(row.output)
      ? (row.output as AgentOutput)
      : null;

  return {
    id: String(row.id),
    workflowId: String(row.workflow_id),
    key: String(row.task_key),
    role: isAgentRole(row.role) ? row.role : "planner",
    kind: isAgentTaskKind(row.kind) ? row.kind : "plan",
    title: String(row.title ?? ""),
    dependsOn,
    writesFiles: row.writes_files === true,
    required: row.required !== false,
    maxAttempts: Number(row.max_attempts ?? 1),
    status: isAgentTaskStatus(row.status) ? row.status : "failed",
    attempt: Number(row.attempt ?? 0),
    idempotencyKey: String(row.idempotency_key ?? ""),
    output,
    errorClass: typeof row.error_class === "string" ? row.error_class : null,
    errorSummary: typeof row.error_summary === "string" ? row.error_summary : null,
    startedAt: typeof row.started_at === "string" ? row.started_at : null,
    finishedAt: typeof row.finished_at === "string" ? row.finished_at : null,
  };
}

function workflowFromRow(row: Record<string, unknown>): WorkflowRow {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    run_id: String(row.run_id),
    user_id: String(row.user_id),
    state: row.state as WorkflowState,
    complexity: row.complexity as TaskComplexity,
    prompt_excerpt: String(row.prompt_excerpt ?? ""),
    plan_context: typeof row.plan_context === "string" ? row.plan_context : null,
    design_directives: typeof row.design_directives === "string" ? row.design_directives : null,
    summary: typeof row.summary === "string" ? row.summary : null,
    error_class: typeof row.error_class === "string" ? row.error_class : null,
    provider_calls: Number(row.provider_calls ?? 0),
    repair_attempts: Number(row.repair_attempts ?? 0),
    reported_cost_usd:
      typeof row.reported_cost_usd === "number" ? row.reported_cost_usd : null,
    cost_known: row.cost_known === true,
    started_at: String(row.started_at),
    finished_at: typeof row.finished_at === "string" ? row.finished_at : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export interface EnsureWorkflowInput {
  client: SupabaseClient;
  userId: string;
  projectId: string;
  runId: string;
  complexity: TaskComplexity;
  promptExcerpt: string;
  startedAt: string;
}

/**
 * Insert once per run, or return the row a previous attempt already created.
 * The unique `run_id` constraint is the idempotency guard; a duplicate delivery
 * never resets progress.
 */
export async function ensureWorkflow(
  input: EnsureWorkflowInput,
): Promise<WorkflowStoreResult<WorkflowRow>> {
  const { data, error } = await input.client
    .from("agent_workflows")
    .insert({
      project_id: input.projectId,
      run_id: input.runId,
      user_id: input.userId,
      state: "queued",
      complexity: input.complexity,
      prompt_excerpt: input.promptExcerpt.slice(0, 500),
      started_at: input.startedAt,
    })
    .select(WORKFLOW_COLUMNS)
    .single();

  if (!error && data) {
    return { ok: true, data: workflowFromRow(data as Record<string, unknown>) };
  }
  if (error && error.code !== "23505") return mapError("ensure workflow", error);

  const existing = await getWorkflowForRun(input.client, input.projectId, input.runId);
  if (isWorkflowStoreFailure(existing)) return existing;
  if (!existing.data) return failure("error", "The workflow row could not be read after insert.");
  return { ok: true, data: existing.data };
}

export async function getWorkflowForRun(
  client: SupabaseClient,
  projectId: string,
  runId: string,
): Promise<WorkflowStoreResult<WorkflowRow | null>> {
  const { data, error } = await client
    .from("agent_workflows")
    .select(WORKFLOW_COLUMNS)
    .eq("project_id", projectId)
    .eq("run_id", runId)
    .maybeSingle();
  if (error) return mapError("read workflow", error);
  return {
    ok: true,
    data: data ? workflowFromRow(data as Record<string, unknown>) : null,
  };
}

export async function getWorkflowById(
  client: SupabaseClient,
  projectId: string,
  workflowId: string,
): Promise<WorkflowStoreResult<WorkflowRow | null>> {
  const { data, error } = await client
    .from("agent_workflows")
    .select(WORKFLOW_COLUMNS)
    .eq("project_id", projectId)
    .eq("id", workflowId)
    .maybeSingle();
  if (error) return mapError("read workflow", error);
  return {
    ok: true,
    data: data ? workflowFromRow(data as Record<string, unknown>) : null,
  };
}

export async function getLatestWorkflow(
  client: SupabaseClient,
  projectId: string,
): Promise<WorkflowStoreResult<WorkflowRow | null>> {
  const { data, error } = await client
    .from("agent_workflows")
    .select(WORKFLOW_COLUMNS)
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) return mapError("read latest workflow", error);
  return {
    ok: true,
    data: data ? workflowFromRow(data as Record<string, unknown>) : null,
  };
}

export interface WorkflowPatch {
  state?: WorkflowState;
  plan_context?: string | null;
  design_directives?: string | null;
  summary?: string | null;
  error_class?: string | null;
  provider_calls?: number;
  repair_attempts?: number;
  reported_cost_usd?: number | null;
  cost_known?: boolean;
  finished_at?: string | null;
}

/**
 * Compare-and-set the workflow. `expectedStates` empty means "any non-terminal
 * writer may apply this patch" and is used only for additive usage counters.
 */
export async function updateWorkflow(
  client: SupabaseClient,
  projectId: string,
  workflowId: string,
  patch: WorkflowPatch,
  expectedStates?: readonly WorkflowState[],
): Promise<WorkflowStoreResult<WorkflowRow | null>> {
  let query = client
    .from("agent_workflows")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("project_id", projectId)
    .eq("id", workflowId);
  if (expectedStates && expectedStates.length > 0) {
    query = query.in("state", expectedStates as string[]);
  }
  const { data, error } = await query.select(WORKFLOW_COLUMNS).maybeSingle();
  if (error) return mapError("update workflow", error);
  return {
    ok: true,
    data: data ? workflowFromRow(data as Record<string, unknown>) : null,
  };
}

/**
 * Create the planned tasks once. `onConflict` ignores a row a previous attempt
 * already inserted, so resume never duplicates or resets completed work.
 */
export async function ensureTasks(
  client: SupabaseClient,
  workflowId: string,
  projectId: string,
  definitions: readonly AgentTaskDefinition[],
  attempt: number,
): Promise<WorkflowStoreResult<AgentTask[]>> {
  if (definitions.length === 0) return { ok: true, data: [] };

  const rows = definitions.map((definition) => ({
    workflow_id: workflowId,
    project_id: projectId,
    task_key: definition.key,
    role: definition.role,
    kind: definition.kind,
    title: definition.title,
    status: "pending",
    depends_on: definition.dependsOn,
    writes_files: definition.writesFiles,
    required: definition.required,
    max_attempts: definition.maxAttempts,
    attempt,
    idempotency_key: `${workflowId}:${definition.key}:${attempt}`,
    output: null,
  }));

  const { error } = await client
    .from("agent_tasks")
    .upsert(rows, { onConflict: "workflow_id,task_key", ignoreDuplicates: true });
  if (error) return mapError("create tasks", error);
  return listTasks(client, workflowId);
}

export async function listTasks(
  client: SupabaseClient,
  workflowId: string,
): Promise<WorkflowStoreResult<AgentTask[]>> {
  const { data, error } = await client
    .from("agent_tasks")
    .select(TASK_COLUMNS)
    .eq("workflow_id", workflowId)
    .order("created_at", { ascending: true });
  if (error) return mapError("list tasks", error);
  return {
    ok: true,
    data: (data ?? []).map((row) => taskFromRow(row as Record<string, unknown>)),
  };
}

export interface TaskTransition {
  taskKey: string;
  from: readonly AgentTaskStatus[];
  to: AgentTaskStatus;
  attempt?: number;
  output?: AgentOutput | null;
  errorClass?: string | null;
  errorSummary?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
}

export async function transitionTask(
  client: SupabaseClient,
  workflowId: string,
  projectId: string,
  transition: TaskTransition,
): Promise<WorkflowStoreResult<AgentTask | null>> {
  const patch: Record<string, unknown> = {
    status: transition.to,
    updated_at: new Date().toISOString(),
  };
  if (transition.attempt !== undefined) patch.attempt = transition.attempt;
  if (transition.output !== undefined) patch.output = transition.output;
  if (transition.errorClass !== undefined) patch.error_class = transition.errorClass;
  if (transition.errorSummary !== undefined) patch.error_summary = transition.errorSummary;
  if (transition.startedAt !== undefined) patch.started_at = transition.startedAt;
  if (transition.finishedAt !== undefined) patch.finished_at = transition.finishedAt;

  const { data, error } = await client
    .from("agent_tasks")
    .update(patch)
    .eq("workflow_id", workflowId)
    .eq("project_id", projectId)
    .eq("task_key", transition.taskKey)
    .in("status", transition.from as string[])
    .select(TASK_COLUMNS)
    .maybeSingle();
  if (error) return mapError("transition task", error);
  return {
    ok: true,
    data: data ? taskFromRow(data as Record<string, unknown>) : null,
  };
}

export async function recordWorkflowEvent(
  client: SupabaseClient,
  input: {
    workflowId: string;
    projectId: string;
    taskKey?: string | null;
    kind: string;
    message: string;
    data?: Record<string, unknown>;
  },
): Promise<WorkflowStoreResult<null>> {
  const { error } = await client.from("agent_workflow_events").insert({
    workflow_id: input.workflowId,
    project_id: input.projectId,
    task_key: input.taskKey ?? null,
    kind: input.kind.slice(0, 80),
    message: input.message.slice(0, 500),
    data: boundedEventData(input.data ?? {}),
  });
  if (error) return mapError("record workflow event", error);
  return { ok: true, data: null };
}

function boundedEventData(value: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "string") result[key] = entry.slice(0, 500);
    else if (typeof entry === "number" && Number.isFinite(entry)) result[key] = entry;
    else if (typeof entry === "boolean" || entry === null) result[key] = entry;
  }
  return result;
}

export async function listWorkflowEvents(
  client: SupabaseClient,
  workflowId: string,
  limit = 80,
): Promise<WorkflowStoreResult<WorkflowEventRow[]>> {
  const { data, error } = await client
    .from("agent_workflow_events")
    .select("id,workflow_id,project_id,task_key,kind,message,data,created_at")
    .eq("workflow_id", workflowId)
    .order("id", { ascending: false })
    .limit(Math.max(1, Math.min(200, limit)));
  if (error) return mapError("list workflow events", error);
  return {
    ok: true,
    data: (data ?? []).map((row) => row as unknown as WorkflowEventRow),
  };
}

/** For the owner-facing status API (RLS client), not the worker. */
export async function listOwnedWorkflows(
  client: SupabaseClient,
  projectId: string,
  limit = 10,
): Promise<WorkflowStoreResult<WorkflowRow[]>> {
  const { data, error } = await client
    .from("agent_workflows")
    .select(WORKFLOW_COLUMNS)
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(Math.max(1, Math.min(50, limit)));
  if (error) return mapError("list workflows", error);
  return {
    ok: true,
    data: (data ?? []).map((row) => workflowFromRow(row as Record<string, unknown>)),
  };
}

export type WorkflowReconciliationStatus =
  | "reconciled"
  | "already_terminal"
  | "terminal_conflict"
  | "stale_attempt"
  | "not_terminal"
  | "no_workflow"
  | "run_not_found"
  | "inconsistent_run";

export interface WorkflowReconciliation {
  status: WorkflowReconciliationStatus;
  state: WorkflowState | null;
  workflowId: string | null;
}

function workflowReconciliationFrom(value: unknown): WorkflowReconciliation | null {
  const record = recordOrNull(value);
  if (!record || typeof record.status !== "string") return null;
  const statuses: readonly WorkflowReconciliationStatus[] = [
    "reconciled",
    "already_terminal",
    "terminal_conflict",
    "stale_attempt",
    "not_terminal",
    "no_workflow",
    "run_not_found",
    "inconsistent_run",
  ];
  if (!(statuses as readonly string[]).includes(record.status)) return null;
  const state =
    record.state === "completed" || record.state === "failed" || record.state === "cancelled"
      ? record.state
      : null;
  return {
    status: record.status as WorkflowReconciliationStatus,
    state,
    workflowId: typeof record.workflowId === "string" ? record.workflowId : null,
  };
}

/**
 * The database derives the workflow outcome from a locked, terminal run row.
 * The optional claim timestamp fences a worker attempt that resumed after a
 * retry; callers must treat every non-success status as unreconciled.
 */
export async function reconcileWorkflowForRun(
  client: SupabaseClient,
  projectId: string,
  runId: string,
  expectedClaimedAt?: string | null,
): Promise<WorkflowStoreResult<WorkflowReconciliation>> {
  const { data, error } = await client.rpc("reconcile_generation_workflow", {
    p_project_id: projectId,
    p_run_id: runId,
    p_expected_claimed_at: expectedClaimedAt ?? null,
  });
  if (error) return mapError("reconcile workflow", error);
  const reconciliation = workflowReconciliationFrom(data);
  if (!reconciliation) {
    return failure("error", "Workflow reconciliation returned an invalid response.");
  }
  return { ok: true, data: reconciliation };
}

export interface WorkflowReconciliationSweep {
  checked: number;
  reconciled: number;
  conflicts: number;
  errors: number;
}

export async function reconcileTerminalWorkflows(
  client: SupabaseClient,
  limit = 10,
): Promise<WorkflowStoreResult<WorkflowReconciliationSweep>> {
  const { data, error } = await client.rpc("reconcile_terminal_generation_workflows", {
    p_limit: Math.max(1, Math.min(25, Math.floor(limit))),
  });
  if (error) return mapError("reconcile terminal workflows", error);
  const record = recordOrNull(data);
  if (
    !record ||
    !Number.isInteger(record.checked) ||
    !Number.isInteger(record.reconciled) ||
    !Number.isInteger(record.conflicts) ||
    !Number.isInteger(record.errors)
  ) {
    return failure("error", "Workflow reconciliation sweep returned an invalid response.");
  }
  return {
    ok: true,
    data: {
      checked: record.checked as number,
      reconciled: record.reconciled as number,
      conflicts: record.conflicts as number,
      errors: record.errors as number,
    },
  };
}

/**
 * Legacy owner-cancel wrapper. Migration 66 permits it only after the durable
 * run is cancelled; current API code cancels the run first and reconciles from
 * that persisted outcome.
 */
export async function cancelOwnedWorkflow(
  client: SupabaseClient,
  projectId: string,
  workflowId: string,
  summary = "Cancelled by the project owner.",
): Promise<WorkflowStoreResult<WorkflowRow | null>> {
  const { data, error } = await client.rpc("cancel_agent_workflow", {
    p_project_id: projectId,
    p_workflow_id: workflowId,
    p_summary: summary.slice(0, 500),
  });
  if (error) return mapError("cancel workflow", error);
  const payload = recordOrNull(data);
  if (payload?.ok !== true) {
    return failure(
      "conflict",
      typeof payload?.error === "string" ? payload.error : "The workflow could not be cancelled.",
    );
  }
  return getWorkflowById(client, projectId, workflowId);
}

function recordOrNull(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
