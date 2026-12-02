/**
 * ═══ STAGE A P0 REGRESSION: COMPLETION USES FRESH VERIFIED EVIDENCE ══════════
 *
 * RC-1: `completedPaths` was computed from the batches that existed BEFORE the
 * invocation generated anything. A cold run that wrote and checkpointed every
 * planned file therefore handed the completion gate an empty set and failed
 * `GENERATION_INCOMPLETE`.
 *
 * The fix derives the gate's evidence from the batches and current file contents
 * as they exist at completion time. These tests pin the derivation itself and the
 * source wiring that uses it, so the stale-set regression cannot return.
 *
 * Pure: no provider, no database, no file writes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { verifyCheckpointBatches, hashFileContent } from "../src/lib/mavly/checkpoints";
import { verifyRunCompletion } from "../src/lib/mavly/completion-gate";
import type { RunBatchRow } from "../src/lib/mavly/store";
import type { AgentFile, AgentManifest } from "../src/lib/ai/agent";

const runAgentSource = readFileSync(
  new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
  "utf8",
);

const MANIFEST: AgentManifest = {
  message: "plan",
  files: [
    { path: "app/layout.tsx", estimatedBytes: 1_000 },
    { path: "app/page.tsx", estimatedBytes: 2_000 },
  ],
  deletedPaths: [],
};

function batchRow(
  index: number,
  files: readonly AgentFile[],
  status: RunBatchRow["status"] = "done",
): RunBatchRow {
  return {
    batch_index: index,
    paths: files.map((file) => file.path),
    path_hashes: Object.fromEntries(
      files.map((file) => [file.path, hashFileContent(file.content)]),
    ),
    status,
  } as RunBatchRow;
}

const LAYOUT: AgentFile = {
  path: "app/layout.tsx",
  content: "export default function RootLayout({ children }) { return children; }",
};
const PAGE: AgentFile = {
  path: "app/page.tsx",
  content: "export default function Page() { return <main>restaurant</main>; }",
};

test("a cold run that checkpointed every file passes the gate with fresh evidence", () => {
  const files = [LAYOUT, PAGE];
  const batches = [batchRow(0, [LAYOUT]), batchRow(1, [PAGE])];

  // What the old code passed: the pre-run set, empty on a cold run.
  const stale = verifyRunCompletion({
    manifest: MANIFEST,
    files,
    mode: "create",
    profile: "website",
    completedPaths: [],
  });
  assert.equal(stale.ok, false, "the stale set is exactly the defect");

  // What the fix passes: the set derived from current batches and content.
  const fresh = verifyCheckpointBatches(batches, files);
  assert.deepEqual(fresh.completedPaths, ["app/layout.tsx", "app/page.tsx"]);

  const gate = verifyRunCompletion({
    manifest: MANIFEST,
    files,
    mode: "create",
    profile: "website",
    completedPaths: fresh.completedPaths,
  });
  assert.equal(gate.ok, true, gate.reason ?? "a complete cold run must pass");
});

test("a missing planned file still fails with fresh evidence", () => {
  const files = [LAYOUT];
  const fresh = verifyCheckpointBatches([batchRow(0, [LAYOUT])], files);
  const gate = verifyRunCompletion({
    manifest: MANIFEST,
    files,
    mode: "create",
    profile: "website",
    completedPaths: fresh.completedPaths,
  });
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.incompletePaths, ["app/page.tsx"]);
});

test("a file whose content no longer matches its checkpoint is not counted as verified", () => {
  const tampered: AgentFile = { path: "app/page.tsx", content: "export default function Page() {" };
  const files = [LAYOUT, tampered];
  const batches = [batchRow(0, [LAYOUT]), batchRow(1, [PAGE])];

  const fresh = verifyCheckpointBatches(batches, files);
  assert.deepEqual(fresh.completedPaths, ["app/layout.tsx"]);
  assert.deepEqual(fresh.mismatchedPaths, ["app/page.tsx"]);

  const gate = verifyRunCompletion({
    manifest: MANIFEST,
    files,
    mode: "create",
    profile: "website",
    completedPaths: fresh.completedPaths,
  });
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.unverifiedPaths, ["app/page.tsx"]);
});

test("a file present with no checkpoint at all is not counted as verified", () => {
  const files = [LAYOUT, PAGE];
  const fresh = verifyCheckpointBatches([batchRow(0, [LAYOUT])], files);
  assert.deepEqual(fresh.completedPaths, ["app/layout.tsx"]);

  const gate = verifyRunCompletion({
    manifest: MANIFEST,
    files,
    mode: "create",
    profile: "website",
    completedPaths: fresh.completedPaths,
  });
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.unverifiedPaths, ["app/page.tsx"]);
});

test("a batch that never reached done contributes no verified path", () => {
  const files = [LAYOUT, PAGE];
  const batches = [batchRow(0, [LAYOUT]), batchRow(1, [PAGE], "failed" as RunBatchRow["status"])];
  const fresh = verifyCheckpointBatches(batches, files);
  assert.deepEqual(fresh.completedPaths, ["app/layout.tsx"]);
});

test("a resumed run reuses every previously verified path", () => {
  const files = [LAYOUT, PAGE];
  const batches = [batchRow(0, [LAYOUT])];
  const fresh = verifyCheckpointBatches(batches, files);
  assert.deepEqual(fresh.completedPaths, ["app/layout.tsx"]);
  assert.equal(fresh.nextBatchIndex, 1, "the next batch continues after the persisted one");
});

test("the completion gate is given freshly derived evidence, not the pre-run set", () => {
  /**
   * Source wiring: the gate call must consume a set derived from a batch read
   * that happens at completion time, and must fail closed when that read fails.
   */
  const gateCall = runAgentSource.slice(
    runAgentSource.indexOf("const afterCompletionGateFiles"),
    runAgentSource.indexOf("completedPaths: verifiedCompletedPaths"),
  );
  assert.ok(gateCall.length > 0, "the completion gate block must exist");
  assert.match(gateCall, /listRunBatches\(runId, guard\.client\)/);
  assert.match(gateCall, /verifyCheckpointBatches\(finalBatches\.data, afterCompletionGateFiles\)/);
  assert.match(gateCall, /GENERATION_PERSIST_FAILED/);
  assert.match(
    runAgentSource,
    /completedPaths: verifiedCompletedPaths/,
    "the gate must receive the fresh set",
  );
  assert.doesNotMatch(
    gateCall,
    /completedPaths,\s*\}\);/,
    "the gate must not receive the stale pre-run set",
  );
});

/**
 * ═══ A4: TRUNCATION IS NOT A DEAD LETTER ════════════════════════════════════
 *
 * The gate used to require `missingPaths.length === 0` before it would report
 * truncation, so a run that truncated ONE file and never wrote ANOTHER was
 * classified `GENERATION_INCOMPLETE` — terminal. That is the common shape: the
 * budget dies mid-batch, so the file being written is truncated and the rest of
 * the batch is missing. The condition excluded exactly the case it was written
 * for.
 *
 * Retry safety does not live in the gate. It lives in
 * `hasRecoverableTruncationProgress`, which is why both sides of it are pinned
 * here: a mixed failure WITH progress retries, and a lone oversized file does
 * not loop.
 */

/** Three planned files: one done, one truncated, one never written. */
const MIXED_MANIFEST: AgentManifest = {
  message: "plan",
  files: [
    { path: "app/layout.tsx", estimatedBytes: 1_000 },
    { path: "app/page.tsx", estimatedBytes: 2_000 },
    { path: "app/globals.css", estimatedBytes: 500 },
  ],
  deletedPaths: [],
};

test("mixed truncation WITH recoverable progress is classified GENERATION_TRUNCATED", async () => {
  const { classifyGenerationFailure, hasRecoverableTruncationProgress } = await import(
    "../src/lib/generation/state-machine"
  );

  // app/page.tsx was truncated; app/globals.css was never written at all.
  const gate = verifyRunCompletion({
    manifest: MIXED_MANIFEST,
    files: [LAYOUT],
    mode: "create",
    profile: "website",
    completedPaths: ["app/layout.tsx"],
    truncatedPaths: ["app/page.tsx"],
  });

  assert.equal(gate.ok, false);
  assert.deepEqual(gate.truncatedPaths, ["app/page.tsx"]);
  assert.deepEqual(gate.missingPaths, ["app/globals.css"]);
  assert.ok(
    gate.truncatedPaths.length > 0,
    "truncation evidence must survive a mixed incomplete set — this is the A4 defect",
  );

  const planned = MIXED_MANIFEST.files.map((file) => file.path);
  const progress = hasRecoverableTruncationProgress(["app/layout.tsx"], planned);
  assert.equal(progress, true, "a checkpointed file plus a multi-file remainder is recoverable");

  const classified = classifyGenerationFailure({
    code: "GENERATION_TRUNCATED",
    hasRecoverableProgress: progress,
  });
  assert.equal(classified.retryable, true);
  assert.equal(classified.errorClass, "generation_truncated");
});

test("mixed truncation WITHOUT recoverable progress stays terminal", async () => {
  const { classifyGenerationFailure, hasRecoverableTruncationProgress } = await import(
    "../src/lib/generation/state-machine"
  );

  /**
   * ⚠️ A LONE OVERSIZED FILE MUST NOT LOOP. Nothing was checkpointed and only one
   * path is unfinished, so a retry would send the same deterministic request and
   * truncate it again. The gate still reports the truncation honestly; the
   * classifier is what refuses the retry.
   */
  const progress = hasRecoverableTruncationProgress(
    [],
    ["app/page.tsx"],
    { hasPartialCheckpoint: true },
  );
  assert.equal(progress, false);

  const classified = classifyGenerationFailure({
    code: "GENERATION_TRUNCATED",
    hasRecoverableProgress: progress,
  });
  assert.equal(classified.retryable, false);
});
