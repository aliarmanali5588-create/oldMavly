import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyTaskComplexity } from "../src/lib/generation/task-complexity";
import { estimateFileOutputTokens, outputTokensForBytes, planFileOutput } from "../src/lib/generation/file-output-budget";

/** Adaptive task classification: a small change is not a full rebuild. */
test("class A conversational prompts never plan generation work", () => {
  const result = classifyTaskComplexity({ prompt: "hello", hasProject: false, action: "CHAT" });
  assert.equal(result.class, "A");
  assert.equal(result.guidance.planningPass, false);
  assert.equal(result.guidance.maxFocusFiles, 0);
});

test("class B small existing-project edit prefers a targeted diff", () => {
  const result = classifyTaskComplexity({ prompt: "change the button color to blue", hasProject: true });
  assert.equal(result.class, "B");
  assert.equal(result.guidance.preferTargetedDiff, true);
  assert.equal(result.guidance.planningPass, false);
});

test("class C single login UI route is scoped to one page", () => {
  const result = classifyTaskComplexity({ prompt: "create a login page", hasProject: false });
  assert.equal(result.class, "C");
  assert.equal(result.guidance.maxFocusFiles, 8);
  assert.equal(result.guidance.allowParallelBatches, false);
});

test("class E full-stack auth request keeps full planning", () => {
  const result = classifyTaskComplexity({ prompt: "create a full-stack app with authentication and a database", hasProject: false });
  assert.equal(result.class, "E");
  assert.equal(result.guidance.planningPass, true);
});

test("class F debugging uses evidence gathering, not a planning pass", () => {
  const result = classifyTaskComplexity({ prompt: "fix the build error in the login page", hasProject: true });
  assert.equal(result.class, "F");
  assert.equal(result.guidance.planningPass, false);
  assert.equal(result.guidance.preferTargetedDiff, true);
});

/** File-aware output budgeting: the login-page incident is a preflight failure. */
test("an oversized single file is flagged before any provider call", () => {
  const plan = planFileOutput(
    [{ path: "app/login/page.tsx", estimatedBytes: 120_000 }],
    { modelMaxOutputTokens: 8_000 },
  );
  assert.deepEqual(plan.decomposePaths, ["app/login/page.tsx"]);
  assert.equal(plan.groups.length, 0);
  assert.ok(plan.estimates[0].suggestedParts > 1);
});

test("normal files are grouped within the byte and file ceilings", () => {
  const plan = planFileOutput(
    [
      { path: "app/page.tsx", estimatedBytes: 4_000 },
      { path: "app/globals.css", estimatedBytes: 6_000 },
    ],
    { modelMaxOutputTokens: 16_000 },
  );
  assert.deepEqual(plan.decomposePaths, []);
  assert.deepEqual(plan.groups, [["app/page.tsx", "app/globals.css"]]);
});

test("file output estimate includes the response envelope exactly once", () => {
  /**
   * ⚠️ ONE ENVELOPE PER RESPONSE. A single file IS one response, so its
   * requirement is the same number the request builder asks for. The old helper
   * added a 120-token per-file margin on top of a 1,200-token response reserve,
   * which let a file be feasible by one helper and infeasible by another.
   */
  const tokens = estimateFileOutputTokens(
    { path: "a.tsx", estimatedBytes: 3_000 },
    { modelMaxOutputTokens: 8_000 },
  );
  assert.equal(tokens, outputTokensForBytes(3_000));
  assert.equal(tokens, 2_200);
});

import { measureContextRepetition } from "../src/lib/generation/context-dedup";
import { classifyLoginIntent } from "../src/lib/generation/auth-intent";

test("repeated source injection is measured, not guessed", () => {
  const report = measureContextRepetition([
    { contentHashes: ["a", "b"], purpose: "manifest" },
    { contentHashes: ["a", "c"], purpose: "batch-1" },
    { contentHashes: ["a", "c"], purpose: "batch-2" },
  ]);
  assert.equal(report.totalInclusions, 6);
  assert.equal(report.uniqueContentHashes, 3);
  assert.equal(report.repeatedInclusions, 3);
  assert.deepEqual(report.repeatedHashes, ["a", "c"]);
});

test("a plain login page is UI-only and needs no database", () => {
  const result = classifyLoginIntent({ prompt: "add a login page" });
  assert.equal(result.intent, "ui_only");
  assert.equal(result.requiresBackend, false);
});

test("functional authentication needs a confirmed backend", () => {
  const result = classifyLoginIntent({ prompt: "add working authentication with user accounts" });
  assert.equal(result.intent, "functional_auth");
  assert.equal(result.requiresBackend, true);
});
