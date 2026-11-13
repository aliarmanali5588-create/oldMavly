import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const RUN_AGENT = readFileSync(
  new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
  "utf8",
);
const API = readFileSync(
  new URL("../src/lib/mavly/api.ts", import.meta.url),
  "utf8",
);
const STORE = readFileSync(
  new URL("../src/lib/orchestration/store.ts", import.meta.url),
  "utf8",
);
const HISTORY = readFileSync(
  new URL("../src/lib/orchestration/history.ts", import.meta.url),
  "utf8",
);
const WORKER = readFileSync(
  new URL("../src/lib/generation/worker.ts", import.meta.url),
  "utf8",
);
const MIGRATION = readFileSync(
  new URL("../supabase/migrations/66_workflow_lifecycle_reconciliation.sql", import.meta.url),
  "utf8",
);
const EVENTS = readFileSync(
  new URL("../src/lib/observability/events.ts", import.meta.url),
  "utf8",
);

function functionBody(source: string, start: string, end: string): string {
  const startAt = source.indexOf(start);
  const endAt = source.indexOf(end, startAt + start.length);
  assert.notEqual(startAt, -1, `missing source marker: ${start}`);
  assert.notEqual(endAt, -1, `missing source marker: ${end}`);
  return source.slice(startAt, endAt);
}

test("successful completion reconciles only after the fenced durable run write", () => {
  const complete = functionBody(RUN_AGENT, "async function complete(", "async function fail(");
  const terminalWrite = complete.indexOf('finishRun(\n    input.runId,\n    "done"');
  const reconciliation = complete.indexOf("reconcileWorkflowOutcome(input, guard)");
  assert.notEqual(terminalWrite, -1);
  assert.notEqual(reconciliation, -1);
  assert.ok(terminalWrite < reconciliation);
});

test("retry scheduling leaves workflow state nonterminal", () => {
  const failure = functionBody(RUN_AGENT, "async function fail(", "async function maybeHandoffToWorker(");
  const retryBranch = failure.indexOf('if (scheduled.data.status === "retry")');
  const retryReturn = failure.indexOf('status: "retry"', retryBranch);
  const deadLetterBranch = failure.indexOf('if (scheduled.data.status === "dead_letter")');
  assert.ok(retryBranch >= 0);
  assert.ok(retryReturn > retryBranch);
  assert.ok(deadLetterBranch > retryReturn);
  assert.doesNotMatch(failure.slice(retryBranch, deadLetterBranch), /reconcileWorkflowOutcome/);
  assert.doesNotMatch(RUN_AGENT, /failWorkflowForRun\(/);
});

test("a later successful retry uses the same durable-success reconciliation path", () => {
  const complete = functionBody(RUN_AGENT, "async function complete(", "async function fail(");
  assert.match(complete, /finishRun\([\s\S]*?"done"[\s\S]*?\n  if \(!finished\)/);
  assert.match(complete, /if \(!finished\)[\s\S]*?return \{ status: "skipped"[\s\S]*?\}\s*\n\s*await reconcileWorkflowOutcome/);
});

test("terminal failure reconciles only after finishRun succeeds", () => {
  const failure = functionBody(RUN_AGENT, "async function fail(", "async function maybeHandoffToWorker(");
  const terminalWrite = failure.lastIndexOf('finishRun(\n    input.runId,\n    "error"');
  const reconciliation = failure.indexOf("reconcileWorkflowOutcome(input, guard)", terminalWrite);
  assert.notEqual(terminalWrite, -1);
  assert.ok(reconciliation > terminalWrite);
  assert.match(failure.slice(terminalWrite, reconciliation), /if \(!finished\)[\s\S]*?return/);
});

test("dead-letter terminal outcomes reconcile after the retry RPC confirms dead letter", () => {
  const failure = functionBody(RUN_AGENT, "async function fail(", "async function maybeHandoffToWorker(");
  const deadLetter = failure.indexOf('if (scheduled.data.status === "dead_letter")');
  const reconciliation = failure.indexOf("reconcileWorkflowOutcome(input, guard)", deadLetter);
  assert.notEqual(deadLetter, -1);
  assert.ok(reconciliation > deadLetter);
});

test("owner cancellation terminalizes the run before reconciling its workflow", () => {
  const cancel = functionBody(API, "async function cancelAgentResponse(", "async function reconcileCancelledWorkflow(");
  const runWrite = cancel.indexOf("const cancelled = await finishOwnerRun(");
  const reconciliation = cancel.indexOf("reconcileCancelledWorkflow(projectId, run.id)");
  assert.notEqual(runWrite, -1);
  assert.ok(reconciliation > runWrite);
  assert.match(MIGRATION, /v_run\.stage <> 'cancelled'/);
});

test("workflow persistence failures are surfaced and retried by bounded worker recovery", () => {
  assert.match(RUN_AGENT, /if \(isWorkflowStoreFailure\(result\)\)[\s\S]*?workflow_reconciliation_failed/);
  assert.match(API, /if \(isWorkflowStoreFailure\(result\)\)[\s\S]*?WORKFLOW_RECONCILIATION_PENDING/);
  assert.match(STORE, /66_workflow_lifecycle_reconciliation\.sql/);
  assert.match(WORKER, /reconcileTerminalWorkflows\(client, 10\)/);
  assert.match(MIGRATION, /reconcile_terminal_generation_workflows/);
  assert.match(EVENTS, /"generation\.workflow_reconciled"/);
});

test("duplicate reconciliation is idempotent and conflicting terminal outcomes are preserved", () => {
  assert.match(MIGRATION, /if v_workflow\.state = v_target_state[\s\S]*?'already_terminal'/);
  assert.match(MIGRATION, /'terminal_conflict'[\s\S]*?'runOutcome', v_target_state/);
  assert.match(MIGRATION, /and w\.state not in \('completed', 'failed', 'cancelled'\)/);
});

test("claim timestamp and durable run lock fence stale workers from a later attempt", () => {
  const runLock = MIGRATION.indexOf("from public.project_runs r\n  where r.id = p_run_id and r.project_id = p_project_id\n  for update");
  const staleFence = MIGRATION.indexOf("v_run.claimed_at is distinct from p_expected_claimed_at");
  const workflowLock = MIGRATION.indexOf("from public.agent_workflows w\n  where w.project_id = p_project_id and w.run_id = p_run_id\n  for update");
  assert.ok(runLock >= 0);
  assert.ok(staleFence > runLock);
  assert.ok(workflowLock > staleFence);
});

test("historical workflows remain owner-readable and their task projection is unchanged", () => {
  assert.match(API, /action === "agent\/workflow" && method === "GET"/);
  assert.match(API, /toWorkflowView\(workflow\.data, tasks\.data\)/);
  assert.match(HISTORY, /runId: workflow\.run_id/);
  assert.match(HISTORY, /tasks: tasks\.map/);
});
