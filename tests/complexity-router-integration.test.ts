import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const router = readFileSync(
  new URL("../src/lib/generation/strategy-router.ts", import.meta.url),
  "utf8",
);
const runAgent = readFileSync(
  new URL("../src/lib/mavly/run-agent.ts", import.meta.url),
  "utf8",
);

/**
 * Static integration guards. The router must put complexity guidance on the
 * SAME planner prompt as the design brief, and the run must feed that guidance
 * into the change class used by the scope guard. No second model call, no new
 * pipeline branch.
 */

test("complexity guidance rides the existing planner prompt block", () => {
  assert.match(router, /renderComplexityGuidance\(complexity\)/);
  assert.match(router, /\[complexityBrief, designBrief\]/);
  assert.match(router, /promptBlock: promptBlock \|\| null/);
  assert.match(router, /promptBlock: \[guidance\.promptBlock, promptBlock\]/);
});

test("strategy metadata records the consumed guidance, not only the class", () => {
  assert.match(router, /taskPlanningPass:/);
  assert.match(router, /taskMaxFocusFiles:/);
  assert.match(router, /taskPrefersTargetedDiff:/);
  assert.match(router, /taskParallelBatchesPermitted:/);
});

test("the strategy records the structured intent projection, not only A-F", () => {
  assert.match(router, /deriveGenerationIntent\(/);
  assert.match(router, /intentProjectType:/);
  assert.match(router, /intentMode:/);
  assert.match(router, /intentRequiresDatabase:/);
  assert.match(router, /intentRequiresAuth:/);
  assert.match(router, /intentRequiresPayments:/);
});

test("the run applies the one-way ratchet before building project rules", () => {
  const classifyAt = runAgent.indexOf("const taskComplexity = classifyRequest(");
  const changeClassAt = runAgent.indexOf("const changeClass = effectiveChangeClass(");
  const rulesAt = runAgent.indexOf("const projectRules =");
  assert.ok(classifyAt > 0, "classifyRequest is called in the run");
  assert.ok(changeClassAt > classifyAt, "the ratchet follows classification");
  assert.ok(rulesAt > changeClassAt, "project rules use the ratcheted class");
});

test("the batch state machine remains sequential and fenced", () => {
  const agent = readFileSync(
    new URL("../src/lib/ai/agent.ts", import.meta.url),
    "utf8",
  );
  assert.match(agent, /while \(pending\.length > 0\)/);
  assert.match(agent, /const group = pending\.shift\(\)!/);
  assert.doesNotMatch(agent, /await Promise\.all\(/);
  assert.doesNotMatch(agent, /await Promise\.allSettled\(/);
});
