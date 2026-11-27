/**
 * Task-aware instruction loading and prompt-context regression coverage.
 *
 * These tests are static/deterministic. They do not call a provider.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { AGENT_RULES_CONTENT, compileProjectRulesPrompt, projectRulesPromptProfile } from "../src/lib/project-rules/rules";
import {
  compactWorkState,
  projectGenerationContext,
  projectRulesSystemBlock,
} from "../src/lib/project-rules/prompt";

test("AGENT_RULES_CONTENT remains the authoritative full file with core invariants", () => {
  assert.match(AGENT_RULES_CONTENT, /<!-- mavly:agent-rules v1 -->/);
  assert.match(AGENT_RULES_CONTENT, /## 1\. Project control files/);
  assert.match(AGENT_RULES_CONTENT, /## 7\. Backend, security and protected behavior/);
  assert.match(AGENT_RULES_CONTENT, /## 11\. Engineering rules/);
  assert.match(AGENT_RULES_CONTENT, /Never bypass server-side authorization or RLS/);
  assert.match(AGENT_RULES_CONTENT, /Never write, rename or delete anything under `\.mavly\/`/);
  assert.match(AGENT_RULES_CONTENT, /::selection \{ background-color: #000000; color: #FFFFFF; \}/);
});

test("task-aware prompt compilation keeps core rules and drops irrelevant batch sections", () => {
  const simpleBatch = compileProjectRulesPrompt({
    phase: "batch",
    changeClass: "simple",
    changeScope: "visual",
  });
  assert.match(simpleBatch, /## 1\. Project control files/);
  assert.match(simpleBatch, /## 7\. Backend, security and protected behavior/);
  assert.match(simpleBatch, /## 11\. Engineering rules/);
  assert.doesNotMatch(simpleBatch, /## 5\. Website structure by category/);
  assert.doesNotMatch(simpleBatch, /## 8\. Agent responsibilities/);

  const majorManifest = compileProjectRulesPrompt({
    phase: "manifest",
    changeClass: "major",
    changeScope: "full",
  });
  assert.match(majorManifest, /## 5\. Website structure by category/);
  assert.match(majorManifest, /## 10\. Managed project starter/);
  assert.match(majorManifest, /## 3\. Scope contract/);
});

test("projectRulesSystemBlock is task-aware and includes scope rule once", () => {
  const block = projectRulesSystemBlock("full rules on disk", "simple", "visual", { phase: "batch" });
  assert.match(block, /Prompt view: batch \/ simple \/ visual/);
  assert.match(block, /Scope: SMALL VISUAL\/CONTENT CHANGE/);
  assert.equal(block.match(/Scope: SMALL VISUAL\/CONTENT CHANGE/g)?.length, 1);
  assert.doesNotMatch(block, /## 5\. Website structure by category/);
});

test("projectGenerationContext compacts work state for batches and omits duplicated scope rule", () => {
  const workState = ["# Agent work log", "", "## 2026-01-01 — Newest", "- Result: ok", "", "## 2025-01-01 — Older", "- Result: old"].join("\n");
  const batch = projectGenerationContext({
    workState,
    changeClass: "simple",
    changeScope: "visual",
    workStateMode: "compact",
  });
  assert.match(batch, /Mavly work state/);
  assert.doesNotMatch(batch, /Scope: SMALL VISUAL\/CONTENT CHANGE/);
  assert.match(batch, /Newest/);

  const longWork = `## 2026-01-01 — Newest\n${"x".repeat(4000)}\n\n## 2025-01-01 — Older\nold`;
  const compact = compactWorkState(longWork);
  assert.match(compact, /Older work-log entries omitted/);
  assert.ok(compact.length < longWork.length);
});

test("instruction profile id is stable and task-specific", () => {
  assert.equal(projectRulesPromptProfile({ phase: "batch", changeClass: "simple", changeScope: "visual" }), "website:batch:simple:visual");
  assert.equal(projectRulesPromptProfile({ phase: "manifest", changeClass: "major", changeScope: "full" }), "website:manifest:major:full");
});
