import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  canHandOffVerification,
  classifyFinalizationSource,
  finalizationCompletionDecision,
} from "../src/lib/mavly/finalization";
import type { SnapshotSummary } from "../src/lib/mavly/snapshots";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "proj_test";

function snapshot(overrides: Partial<SnapshotSummary> = {}): SnapshotSummary {
  return {
    id: "snapshot-1",
    projectId: PROJECT_ID,
    userId: "user-1",
    runId: RUN_ID,
    kind: "result",
    description: "The source this run produced",
    sourceHash: "abc123",
    fileCount: 2,
    changedPaths: ["app/page.tsx"],
    status: "ready",
    restoredAt: null,
    restoreOfSnapshotId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const isControlPath = (path: string) => path.startsWith(".mavly/");

test("successful generation with a valid snapshot completes and can verify", () => {
  const state = classifyFinalizationSource({
    changedPaths: ["app/page.tsx", ".mavly/.agentwork.md"],
    isControlPath,
    resultSnapshot: snapshot(),
  });
  assert.equal(state, "changed");
  assert.deepEqual(finalizationCompletionDecision(state), { status: "completed" });
  assert.equal(
    canHandOffVerification({ worker: true, state, resultSnapshot: snapshot() }),
    true,
  );
});

test("changed source with snapshot creation failure fails explicitly", () => {
  const state = classifyFinalizationSource({
    changedPaths: ["app/page.tsx"],
    isControlPath,
    resultSnapshot: null,
  });
  assert.equal(state, "snapshot_failed");
  assert.deepEqual(finalizationCompletionDecision(state), {
    status: "failed",
    errorCode: "GENERATION_PERSIST_FAILED",
    message:
      "The generated source was saved, but its required recovery point could not be stored. The run did not complete.",
  });
  assert.equal(
    canHandOffVerification({ worker: true, state, resultSnapshot: null }),
    false,
  );
});

test("a failed snapshot row is never treated as a valid recovery point", () => {
  const failed = snapshot({ status: "failed" });
  const state = classifyFinalizationSource({
    changedPaths: ["app/page.tsx"],
    isControlPath,
    resultSnapshot: failed,
  });
  assert.equal(state, "snapshot_failed");
  assert.equal(finalizationCompletionDecision(state).status, "failed");
  assert.equal(
    canHandOffVerification({ worker: true, state, resultSnapshot: failed }),
    false,
  );
});

test("no-change generation is successful but never verified", () => {
  const state = classifyFinalizationSource({
    changedPaths: [".mavly/.agentwork.md"],
    isControlPath,
    resultSnapshot: null,
  });
  assert.equal(state, "source_unchanged");
  assert.deepEqual(finalizationCompletionDecision(state), { status: "completed" });
  assert.equal(
    canHandOffVerification({ worker: true, state, resultSnapshot: snapshot() }),
    false,
  );
});

test("inline runs never hand off verification", () => {
  assert.equal(
    canHandOffVerification({
      worker: false,
      state: "changed",
      resultSnapshot: snapshot(),
    }),
    false,
  );
});

test("verification disabled or enqueue failure leaves the successful generation intact", () => {
  // The pure completion decision has no verification input: a generation can
  // complete while verification is disabled, not ready, outside the cohort or
  // failed to enqueue. Those states are reported through verification events.
  assert.deepEqual(finalizationCompletionDecision("changed"), { status: "completed" });
});

test("finalization is deterministic for duplicate delivery and worker restart", () => {
  const facts = {
    changedPaths: ["app/page.tsx"],
    isControlPath,
    resultSnapshot: snapshot(),
  };
  const first = classifyFinalizationSource(facts);
  const replay = classifyFinalizationSource(facts);
  assert.equal(first, replay);
  assert.deepEqual(finalizationCompletionDecision(first), finalizationCompletionDecision(replay));
});

test("snapshot hashes are computed from the persisted file contents", () => {
  const source = readFileSync("src/lib/mavly/snapshots.ts", "utf8");
  assert.match(source, /const sourceHash = hashSource\(files\)/);
  assert.match(source, /source_hash: sourceHash/);
  assert.match(source, /status: "failed"/);
  assert.match(source, /onConflict: "snapshot_id,path"/);
});

test("run-agent fails terminal success when the result snapshot is missing", () => {
  const source = readFileSync("src/lib/mavly/run-agent.ts", "utf8");
  const snapshotCall = source.indexOf('"The source this run produced"');
  const decision = source.indexOf("finalizationCompletionDecision(observedState)");
  const finish = source.indexOf('finishRun(\n    input.runId,\n    "done"');
  assert.ok(snapshotCall > 0);
  assert.ok(decision > snapshotCall);
  assert.ok(finish > decision);
  assert.match(source, /reason: "result_snapshot_unavailable"/);
  assert.match(source, /code: completionDecision\.errorCode!/);
});

test("verification handoff uses the observed finalization state", () => {
  const source = readFileSync("src/lib/mavly/run-agent.ts", "utf8");
  assert.match(source, /canHandOffVerification\(\{/);
  assert.match(source, /state: observedState/);
  assert.match(source, /reason: observedState === "source_unchanged" \? "source_unchanged" : "snapshot_unavailable"/);
});
