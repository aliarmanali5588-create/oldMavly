import type { AgentTask, WorkflowRow, WorkflowView } from "./contracts";

/** Project migration-29 records are read as history; new runs create none. */
export function toWorkflowView(
  workflow: WorkflowRow,
  tasks: readonly AgentTask[],
): WorkflowView {
  return {
    id: workflow.id,
    runId: workflow.run_id,
    state: workflow.state,
    complexity: workflow.complexity,
    summary: workflow.summary,
    errorClass: workflow.error_class,
    startedAt: workflow.started_at,
    finishedAt: workflow.finished_at,
    providerCalls: workflow.provider_calls,
    repairAttempts: workflow.repair_attempts,
    reportedCostUsd: workflow.reported_cost_usd,
    costKnown: workflow.cost_known,
    tasks: tasks.map((task) => ({
      key: task.key,
      role: task.role,
      kind: task.kind,
      title: task.title,
      status: task.status,
      dependsOn: task.dependsOn.map((dependency) => dependency.key),
      required: task.required,
      attempt: task.attempt,
      maxAttempts: task.maxAttempts,
      summary: task.output?.summary ?? null,
      filesChanged: task.output?.filesChanged ?? [],
      findings: task.output?.findings ?? [],
      verification: task.output?.verification ?? null,
      errorClass: task.errorClass,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
    })),
  };
}
