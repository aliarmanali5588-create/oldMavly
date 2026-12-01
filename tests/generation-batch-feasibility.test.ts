/**
 * ═══ P0: PREFLIGHT AND DISPATCH EVALUATE THE SAME GROUPS ═════════════════════
 *
 * The confirmed defect this file pins:
 *
 *   The preflight asked `planFileOutput([entry], …)` about ONE file at a time
 *   while `buildLegacyBatches` dispatched groups of up to
 *   `MAX_BATCH_ESTIMATED_BYTES`. A group of six 8 KB files passed every per-file
 *   check and was then sent with a ceiling that could not hold it, so the run
 *   paid for `finish_reason: "length"` and then paid again for a compact retry.
 *
 * Every assertion here is pure arithmetic over the real modules. No provider is
 * called, no file is written, and no database is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  MAX_BATCH_ESTIMATED_BYTES,
  MAX_BATCH_FILES,
  batchGroupBytes,
  batchOutputTokensFor,
  planBatchFeasibility,
  type AgentManifestEntry,
} from "../src/lib/ai/agent";
import {
  outputTokensForBytes,
  usableOutputTokens,
} from "../src/lib/generation/file-output-budget";
import { resolveCoderBatchAssignment } from "../src/lib/ai/generation-coder";

function entry(path: string, estimatedBytes: number): AgentManifestEntry {
  return { path, estimatedBytes };
}

/** The ceiling the dispatcher will actually request for this group. */
function dispatchCeiling(group: readonly AgentManifestEntry[], preview = false): number {
  const assignment = resolveCoderBatchAssignment(group, "website");
  assert.equal(assignment.ok, true, "every fixture group must have one owner");
  if (!assignment.ok) throw new Error("unreachable");
  return batchOutputTokensFor(
    batchGroupBytes(group),
    preview,
    assignment.assignment.model.maxOutputTokens,
  );
}

/** Every path in the plan, in order, with duplicates preserved. */
function allPaths(groups: readonly (readonly AgentManifestEntry[])[]): string[] {
  return groups.flatMap((group) => group.map((item) => item.path));
}

const model = (() => {
  const resolved = resolveCoderBatchAssignment([entry("app/page.tsx", 1_000)], "website");
  assert.equal(resolved.ok, true);
  if (!resolved.ok) throw new Error("unreachable");
  return resolved.assignment.model;
})();

const USABLE = usableOutputTokens(model.maxOutputTokens);

/**
 * A group whose combined estimate exceeds what one response can hold.
 *
 * `outputTokensForBytes` is `ceil(bytes / 3) + 1200`, so the group must exceed
 * `(USABLE - 1200) * 3` bytes to be infeasible. Four files at 20 KB each is
 * 80 KB, comfortably above that line while every single file stays feasible.
 */
const INFEASIBLE_GROUP: AgentManifestEntry[] = [
  entry("app/page.tsx", 20_000),
  entry("app/layout.tsx", 20_000),
  entry("components/hero.tsx", 20_000),
  entry("components/nav.tsx", 20_000),
];

test("a group that cannot fit one response is split before dispatch", () => {
  const groupBytes = batchGroupBytes(INFEASIBLE_GROUP);
  assert.ok(
    outputTokensForBytes(groupBytes) > dispatchCeiling(INFEASIBLE_GROUP),
    "fixture must be infeasible as one group",
  );

  const plan = planBatchFeasibility([INFEASIBLE_GROUP], "website");

  assert.equal(plan.ok, true);
  assert.ok(plan.splitGroups > 0, "the infeasible group must be split");
  assert.ok(plan.groups.length > 1, "splitting must produce more than one group");
  assert.deepEqual(plan.oversizedPaths, []);
});

test("a group that fits is dispatched unchanged", () => {
  const group = [entry("app/page.tsx", 2_000), entry("app/layout.tsx", 2_000)];
  assert.ok(
    outputTokensForBytes(batchGroupBytes(group)) <= dispatchCeiling(group),
    "fixture must be feasible as one group",
  );

  const plan = planBatchFeasibility([group], "website");

  assert.equal(plan.ok, true);
  assert.equal(plan.splitGroups, 0);
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(plan.groups[0].map((item) => item.path), ["app/page.tsx", "app/layout.tsx"]);
});

test("every group the plan returns is itself feasible at its own dispatch ceiling", () => {
  const plan = planBatchFeasibility([INFEASIBLE_GROUP], "website");
  assert.equal(plan.ok, true);

  for (const group of plan.groups) {
    const preview = group.some((item) => item.path === "preview.html");
    assert.ok(
      outputTokensForBytes(batchGroupBytes(group)) <= dispatchCeiling(group, preview),
      `group [${group.map((item) => item.path).join(", ")}] still cannot fit its own ceiling`,
    );
  }
});

test("splitting is recursive only as far as necessary", () => {
  /**
   * Two files that fit together must stay together: the split must stop at the
   * first feasible grouping rather than halving down to single files.
   */
  const pair = [entry("app/a.tsx", 20_000), entry("app/b.tsx", 20_000)];
  assert.ok(
    outputTokensForBytes(batchGroupBytes(pair)) <= dispatchCeiling(pair),
    "the pair must fit as one group",
  );
  const pairPlan = planBatchFeasibility([pair], "website");
  assert.equal(pairPlan.splitGroups, 0);
  assert.equal(pairPlan.groups.length, 1);

  /** The four-file group is infeasible, so it must split — and only enough. */
  const quadPlan = planBatchFeasibility([INFEASIBLE_GROUP], "website");
  assert.ok(quadPlan.splitGroups > 0);
  for (const group of quadPlan.groups) {
    assert.ok(
      outputTokensForBytes(batchGroupBytes(group)) <= dispatchCeiling(group),
      "no returned group may exceed its ceiling",
    );
  }
});

test("a single oversized file is reported, never split forever", () => {
  /**
   * A single file cannot be halved. It must come back as an oversized path so
   * the caller refuses before the provider is paid, and the plan must terminate.
   */
  const huge = [entry("app/page.tsx", 120_000)];
  assert.ok(
    outputTokensForBytes(batchGroupBytes(huge)) > dispatchCeiling(huge),
    "fixture must exceed the model's usable output",
  );

  const plan = planBatchFeasibility([huge], "website");

  assert.equal(plan.ok, false);
  assert.deepEqual(plan.oversizedPaths, ["app/page.tsx"]);
  assert.deepEqual(plan.groups, []);
  assert.equal(plan.splitGroups, 0);
});

test("no path is lost or duplicated while splitting", () => {
  const plan = planBatchFeasibility([INFEASIBLE_GROUP], "website");
  assert.equal(plan.ok, true);

  const dispatched = allPaths(plan.groups);
  const original = INFEASIBLE_GROUP.map((item) => item.path);

  assert.equal(dispatched.length, original.length, "no path may be dropped or duplicated");
  assert.deepEqual([...dispatched].sort(), [...original].sort());
  assert.equal(new Set(dispatched).size, dispatched.length, "no path may appear twice");
});

test("manifest order is preserved across the split", () => {
  const plan = planBatchFeasibility([INFEASIBLE_GROUP], "website");
  assert.equal(plan.ok, true);
  assert.deepEqual(
    allPaths(plan.groups),
    INFEASIBLE_GROUP.map((item) => item.path),
    "splitting must not reorder the plan",
  );
});

test("empty groups are never produced", () => {
  const plan = planBatchFeasibility([INFEASIBLE_GROUP, [], []], "website");
  assert.equal(plan.ok, true);
  for (const group of plan.groups) {
    assert.ok(group.length > 0, "an empty group must never be dispatched");
  }
});

test("preview.html keeps its own batch and its own ceiling", () => {
  /**
   * `buildLegacyBatches` isolates the preview. The feasibility pass must not
   * merge it back, and it must evaluate it with the preview ceiling rather than
   * the generic batch floor.
   */
  const preview = [entry("preview.html", 20_000)];
  const plan = planBatchFeasibility([preview], "website");

  assert.equal(plan.ok, true);
  assert.equal(plan.groups.length, 1);
  assert.deepEqual(plan.groups[0].map((item) => item.path), ["preview.html"]);

  const previewCeiling = dispatchCeiling(preview, true);
  assert.ok(
    outputTokensForBytes(batchGroupBytes(preview)) <= previewCeiling,
    "the preview must fit the preview ceiling it is dispatched with",
  );
});

test("the same byte estimate and ceiling are used by preflight and dispatch", () => {
  /**
   * The invariant, stated directly: for every group the plan returns, the
   * arithmetic the preflight used to accept it is the arithmetic the dispatcher
   * uses to size the request.
   */
  const plan = planBatchFeasibility([INFEASIBLE_GROUP], "website");
  assert.equal(plan.ok, true);

  for (const group of plan.groups) {
    const preview = group.some((item) => item.path === "preview.html");
    const bytes = batchGroupBytes(group);
    const ceiling = dispatchCeiling(group, preview);
    assert.equal(
      outputTokensForBytes(bytes) <= ceiling,
      true,
      "preflight acceptance must equal dispatch feasibility",
    );
  }
});

test("boundary cases immediately below, at and above the effective budget", () => {
  /**
   * The threshold is `outputTokensForBytes(bytes) == usableOutputTokens(max)`.
   * With `bytesPerToken = 3` and `overhead = 1200`, that is
   * `bytes = (usable - 1200) * 3`. Probe one byte either side of it.
   */
  const thresholdBytes = (USABLE - 1_200) * 3;

  for (const [label, bytes] of [
    ["below", thresholdBytes - 1],
    ["at", thresholdBytes],
    ["above", thresholdBytes + 1],
  ] as const) {
    const group = [entry("app/page.tsx", bytes)];
    const plan = planBatchFeasibility([group], "website");
    const fits = outputTokensForBytes(bytes) <= dispatchCeiling(group);
    assert.equal(
      plan.ok,
      fits,
      `${label} the budget (${bytes} bytes): plan.ok must equal dispatch feasibility`,
    );
    if (!fits) assert.deepEqual(plan.oversizedPaths, ["app/page.tsx"]);
  }
});

test("the existing group limits are the ones enforced", () => {
  /**
   * The feasibility pass must not invent a new grouping policy: it receives the
   * groups `buildLegacyBatches` + `partitionCoderBatch` already produced and only
   * splits them further. A group at the file limit with small files stays whole.
   */
  const atFileLimit = Array.from({ length: MAX_BATCH_FILES }, (_, index) =>
    entry(`components/c${index}.tsx`, 1_000),
  );
  assert.ok(
    batchGroupBytes(atFileLimit) <= MAX_BATCH_ESTIMATED_BYTES,
    "fixture must sit inside the byte ceiling",
  );

  const plan = planBatchFeasibility([atFileLimit], "website");
  assert.equal(plan.ok, true);
  assert.equal(plan.groups.length, 1, "a feasible group at the file limit must not be split");
  assert.equal(plan.groups[0].length, MAX_BATCH_FILES);
});

test("the plan is a pure function of its input", () => {
  /**
   * `planBatchFeasibility` is called before any provider call and must not
   * mutate the groups it is handed — the caller still holds `normalizedFiles`.
   */
  const original = INFEASIBLE_GROUP.map((item) => ({ ...item }));
  const before = JSON.stringify(original);
  planBatchFeasibility([original], "website");
  assert.equal(JSON.stringify(original), before, "the input groups must not be mutated");
});
