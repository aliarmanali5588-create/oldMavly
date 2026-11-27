/**
 * Regression coverage for the production incident on run
 * 7bb0a6de-4ee2-450c-92bd-dac529b1aff8 (project simple-landing-page-book):
 *
 *   - batches reported "N of N" and the UI said "Execution finished" at 6/6
 *     while the run still had more batches, retries and a blocked completion;
 *   - the compact `stage: completion / status: blocked` log carried no reason;
 *   - the terminal spinner/summary could be kept alive by stale in-progress
 *     activity events.
 *
 * These are source-contract and pure-state assertions. They do NOT execute a
 * generation, a provider call, a database write or a browser. Per AGENTS.md
 * automated verification is human-run; this file documents the invariants the
 * implementation must satisfy.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  mergeActivityEvents,
  hasTerminalFailure,
  terminalActivity,
  RUN_TERMINAL_EVENT_TYPES,
} from "../src/lib/agent-activity/timeline-state";
import type { AgentActivityEvent } from "../src/lib/agent-activity/contract";

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

function event(
  sequence: number,
  type: AgentActivityEvent["type"],
  status: AgentActivityEvent["status"],
  extra: Partial<AgentActivityEvent> = {},
): AgentActivityEvent {
  return {
    id: `run-1:${sequence}`,
    schemaVersion: 1,
    runId: "run-1",
    conversationId: "conv-1",
    projectId: "project-1",
    sequence,
    stepId: null,
    parentStepId: null,
    type,
    stage: "files",
    status,
    occurredAt: `2026-11-27T10:00:${String(sequence).padStart(2, "0")}.000Z`,
    locale: "en",
    target: "standard_web",
    messageKey: type,
    ...extra,
  };
}

test("a completed batch is never the run's terminal outcome", () => {
  const events = [
    event(1, "execution_started", "started"),
    event(2, "generation_batch_completed", "completed", {
      messageParams: { count: 6 },
    }),
    event(3, "generation_batch_completed", "completed", {
      messageParams: { count: 8 },
    }),
  ];
  assert.equal(terminalActivity(events), null);
  assert.equal(hasTerminalFailure(events), false);
});

test("only execution_completed / failed / blocked are run-terminal", () => {
  assert.deepEqual([...RUN_TERMINAL_EVENT_TYPES], [
    "execution_completed",
    "execution_failed",
    "execution_blocked",
  ]);
  for (const type of [
    "plan_created",
    "provider_response_received",
    "generation_batch_completed",
    "validation_completed",
  ] as const) {
    assert.equal(
      terminalActivity([event(1, type, "completed")]),
      null,
      `${type} must not end the run`,
    );
  }
});

test("batch checkpoint 6 of 6 no longer implies a finished run", () => {
  const runAgent = read("src/lib/mavly/run-agent.ts");
  assert.match(runAgent, /messageKey: "generation_checkpoint_saved"/);
  assert.match(runAgent, /messageParams: \{ count: writtenPaths\.size \}/);
  // The old misleading "batch N of N" producer must be gone.
  assert.doesNotMatch(
    runAgent,
    /batch: checkpoint\.data\.batch_index \+ 1,\s*\n\s*total: checkpoint\.data\.batch_index \+ 1/,
  );
});

test("completion-blocked activity carries a machine-readable reason", () => {
  const runAgent = read("src/lib/mavly/run-agent.ts");
  const emitter = read("src/lib/agent-activity/emitter.ts");
  assert.match(runAgent, /errorClass: classification\.errorClass/);
  assert.match(runAgent, /retryable: classification\.retryable/);
  assert.match(
    emitter,
    /typeof event\.safeDetails\?\.errorClass === "string"[\s\S]{0,120}event\.safeDetails\.errorClass/,
  );
  // errorClass is an allowlisted observability field.
  const events = read("src/lib/observability/events.ts");
  assert.match(events, /"errorClass"/);
});

test("a real terminal failure wins over stale in-progress events", () => {
  const events = [
    event(1, "execution_started", "started"),
    event(2, "generation_batch_completed", "completed"),
    event(3, "retry_started", "retrying"),
    event(4, "execution_completed", "completed"),
    event(5, "execution_blocked", "blocked", {
      stage: "completion",
      safeDetails: { errorClass: "provider_timeout" },
    }),
  ];
  const terminal = terminalActivity(events);
  assert.ok(terminal);
  assert.equal(terminal.type, "execution_blocked");
  assert.equal(terminal.status, "blocked");
  assert.equal(hasTerminalFailure(events), true);
});

test("a stale terminal completion cannot be overwritten by later batch events", () => {
  const completion = event(2, "execution_completed", "completed");
  const merged = mergeActivityEvents([completion], [
    event(1, "generation_batch_completed", "completed"),
    event(3, "generation_batch_completed", "completed"),
  ]);
  // merge is chronological; the run-level terminal event remains the outcome.
  assert.equal(terminalActivity(merged)?.id, completion.id);
  assert.equal(terminalActivity(merged)?.status, "completed");
});

test("dedup keeps one copy of each terminal event", () => {
  const failure = event(9, "execution_failed", "failed");
  const merged = mergeActivityEvents([failure], [failure, failure]);
  assert.equal(merged.filter((e) => e.id === failure.id).length, 1);
  assert.equal(terminalActivity(merged)?.id, failure.id);
});

test("completion gate still runs before execution_completed", () => {
  const source = read("src/lib/mavly/run-agent.ts");
  const gate = source.indexOf("verifyRunCompletion");
  const completed = source.indexOf('type: "execution_completed"');
  assert.ok(gate > 0 && completed > gate, "completion gate must precede the success event");
  const gateImpl = read("src/lib/mavly/completion-gate.ts");
  assert.match(gateImpl, /verifyRunCompletion/);
});

test("dead-letter emits failed before dead_letter in the exhausted terminal path", () => {
  const source = read("src/lib/mavly/run-agent.ts");
  // There are two dead_letter sites: a stale-counter branch earlier and the
  // exhausted terminal branch. Assert the ordering within the terminal branch.
  const failed = source.indexOf('emitGenerationEvent("generation.failed"');
  const exhaustedBranch = source.indexOf("if (exhausted) {", failed);
  const terminalDeadLetter = source.indexOf('emitGenerationEvent("generation.dead_letter"', failed);
  assert.ok(failed > 0 && exhaustedBranch > failed && terminalDeadLetter > exhaustedBranch);
  assert.match(source, /errorClass: classification\.errorClass/);
});

test("provider timeout classification remains retryable at the worker boundary", () => {
  const stateMachine = read("src/lib/generation/state-machine.ts");
  assert.match(stateMachine, /GENERATION_TIMEOUT[\s\S]{0,120}retryable: true[\s\S]{0,120}provider_timeout/);
  // The request ceiling is not raised by this fix.
  const agent = read("src/lib/ai/agent.ts");
  assert.match(agent, /DEFAULT_MAX_PROVIDER_ATTEMPTS_PER_RUN = 12/);
  assert.match(agent, /MAX_PROVIDER_ATTEMPTS_PER_RUN = 40/);
});
