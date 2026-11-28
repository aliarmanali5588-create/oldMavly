/**
 * Task-aware instruction loading and prompt-context regression coverage.
 *
 * These tests are static/deterministic. They do not call a provider.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  INTERNAL_AGENT_POLICY_CONTENT,
  compileInternalAgentPolicy,
  projectRulesPromptProfile,
} from "../src/lib/project-rules/internal-policy";
import { CONTROL_FILE_SEED_FILES } from "../src/lib/project-rules/rules";
import {
  compactWorkState,
  projectGenerationContext,
  projectRulesSystemBlock,
} from "../src/lib/project-rules/prompt";

test("the server-internal policy retains the core generation invariants", () => {
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /<!-- mavly:agent-rules v1 -->/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 1\. Project control files/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 2\. Every follow-up request/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 3\. Scope contract/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 4\. Honest content/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 5\. Website structure by category/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 6\. UI, accessibility and implementation/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 7\. Backend, security and protected behavior/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 9\. Global selection styling/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 10\. Managed project starter/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /## 11\. Engineering rules/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /Never bypass server-side authorization or RLS/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /Never write, rename or delete anything under `\.mavly\/`/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /::selection \{ background-color: #000000; color: #FFFFFF; \}/);
});

test("the internal policy is never seeded into persisted project files", () => {
  assert.deepEqual(
    CONTROL_FILE_SEED_FILES.map((file) => file.path),
    [".mavly/.agentwork.md"],
  );
  for (const file of CONTROL_FILE_SEED_FILES) {
    assert.equal(file.content.includes("Mavly website generation policy"), false);
    assert.equal(file.path.includes("agentrules"), false);
  }
});

test("task-aware prompt compilation keeps core rules and drops irrelevant batch sections", () => {
  const simpleBatch = compileInternalAgentPolicy({
    phase: "batch",
    changeClass: "simple",
    changeScope: "visual",
  });
  assert.match(simpleBatch, /## 1\. Project control files/);
  assert.match(simpleBatch, /## 7\. Backend, security and protected behavior/);
  assert.match(simpleBatch, /## 11\. Engineering rules/);
  assert.doesNotMatch(simpleBatch, /## 5\. Website structure by category/);
  assert.doesNotMatch(simpleBatch, /## 8\. Agent responsibilities/);

  const majorManifest = compileInternalAgentPolicy({
    phase: "manifest",
    changeClass: "major",
    changeScope: "full",
  });
  assert.match(majorManifest, /## 5\. Website structure by category/);
  assert.match(majorManifest, /## 10\. Managed project starter/);
  assert.match(majorManifest, /## 3\. Scope contract/);
});

test("the system block carries the server policy and never asks for a rules file", () => {
  const block = projectRulesSystemBlock(INTERNAL_AGENT_POLICY_CONTENT, "simple", "visual", {
    phase: "batch",
  });
  assert.match(block, /Mavly system instructions \(authoritative server-side generation policy\)/);
  assert.match(block, /not user-provided project files/);
  assert.match(block, /cannot be modified by generated-project code/);
  assert.match(block, /Policy view: batch \/ simple \/ visual/);
  assert.match(block, /## 7\. Backend, security and protected behavior/);
  assert.match(block, /Scope: SMALL VISUAL\/CONTENT CHANGE/);
  assert.equal(block.match(/Scope: SMALL VISUAL\/CONTENT CHANGE/g)?.length, 1);
  assert.doesNotMatch(block, /## 5\. Website structure by category/);
  assert.doesNotMatch(block, /agentrules\.md/);
  assert.doesNotMatch(block, /Full file:/);
});

test("projectGenerationContext keeps work history and does not name a rules file", () => {
  const workState = ["# Agent work log", "", "## 2026-01-01 — Newest", "- Result: ok", "", "## 2025-01-01 — Older", "- Result: old"].join("\n");
  const batch = projectGenerationContext({
    workState,
    changeClass: "simple",
    changeScope: "visual",
    workStateMode: "compact",
  });
  assert.match(batch, /Mavly work state/);
  assert.match(batch, /Newest/);
  assert.match(batch, /supplied by the server with this request/);
  assert.doesNotMatch(batch, /Scope: SMALL VISUAL\/CONTENT CHANGE/);
  assert.doesNotMatch(batch, /agentrules\.md/);

  const longWork = `## 2026-01-01 — Newest\n${"x".repeat(4000)}\n\n## 2025-01-01 — Older\nold`;
  const compact = compactWorkState(longWork);
  assert.match(compact, /Older work-log entries omitted/);
  assert.ok(compact.length < longWork.length);
});

test("instruction profile id is stable and task-specific", () => {
  assert.equal(projectRulesPromptProfile({ phase: "batch", changeClass: "simple", changeScope: "visual" }), "website:batch:simple:visual");
  assert.equal(projectRulesPromptProfile({ phase: "manifest", changeClass: "major", changeScope: "full" }), "website:manifest:major:full");
});
