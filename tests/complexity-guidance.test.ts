import { test } from "node:test";
import assert from "node:assert/strict";

import { classifyTaskComplexity } from "../src/lib/generation/task-complexity";
import {
  COMPLEXITY_MAX_FOCUS_FILES,
  complexityAllowsParallelBatches,
  effectiveChangeClass,
  renderComplexityGuidance,
} from "../src/lib/generation/complexity-guidance";

/**
 * Complexity guidance must reach the planner, and it must never be used to
 * shrink a request that an independent classifier correctly called large.
 */

test("every complexity class produces a distinct bounded planner instruction", () => {
  const prompts: Array<[string, boolean, string]> = [
    ["hello", false, "CHAT"],
    ["change the button color to blue", true, ""],
    ["create a login page", false, ""],
    ["build a multi-page restaurant website", false, ""],
    ["create a full-stack app with a database and authentication", false, ""],
    ["fix the build error in the login page", true, ""],
  ];
  const blocks = prompts.map(([prompt, hasProject, action]) =>
    renderComplexityGuidance(
      classifyTaskComplexity({ prompt, hasProject, action: action || null }),
    ),
  );
  assert.equal(new Set(blocks).size, 6);
  for (const block of blocks) {
    assert.ok(block.length > 40);
    assert.ok(block.length < 600);
  }
  assert.match(blocks[4], /data model/i);
  assert.match(blocks[1], /at most 4 existing files/);
  assert.match(blocks[5], /evidence/i);
});

test("the ratchet never downgrades a major change to a simple edit", () => {
  assert.equal(effectiveChangeClass("major", "B"), "major");
  assert.equal(effectiveChangeClass("major", "F"), "major");
  assert.equal(effectiveChangeClass("simple", "E"), "major");
  assert.equal(effectiveChangeClass("medium", "D"), "major");
});

test("the ratchet widens a narrow edit when the prompt asks for a backend", () => {
  const complexity = classifyTaskComplexity({
    prompt: "change the button color and add a database with user accounts",
    hasProject: true,
  });
  assert.equal(complexity.class, "E");
  assert.equal(effectiveChangeClass("simple", complexity.class), "major");
});

test("a conversational class does not override an independently classified edit", () => {
  assert.equal(effectiveChangeClass("medium", "A"), "medium");
  assert.equal(effectiveChangeClass(null, "A"), null);
});

test("file ceilings are monotonic except the repair class", () => {
  assert.equal(COMPLEXITY_MAX_FOCUS_FILES.A, 0);
  assert.equal(COMPLEXITY_MAX_FOCUS_FILES.B, 4);
  assert.equal(COMPLEXITY_MAX_FOCUS_FILES.C, 8);
  assert.equal(COMPLEXITY_MAX_FOCUS_FILES.D, 16);
  assert.equal(COMPLEXITY_MAX_FOCUS_FILES.E, 24);
  assert.equal(COMPLEXITY_MAX_FOCUS_FILES.F, 8);
});

test("parallel batch permission is telemetry only and limited to D/E", () => {
  const small = classifyTaskComplexity({ prompt: "create a login page", hasProject: false });
  const large = classifyTaskComplexity({
    prompt: "build a multi-page storefront website",
    hasProject: false,
  });
  assert.equal(complexityAllowsParallelBatches(small), false);
  assert.equal(complexityAllowsParallelBatches(large), true);
});
