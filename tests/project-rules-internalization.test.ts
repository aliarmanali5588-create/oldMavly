/**
 * Internal policy migration regression coverage.
 *
 * These tests are static/deterministic: they exercise pure modules and read
 * source text. They do not call a provider, a database, a dev server or a
 * migration runner.
 */

import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

import {
  AGENT_WORK_PATH,
  CONTROL_FILE_SEED_FILES,
  isAgentControlFile,
  isAgentControlPath,
} from "../src/lib/project-rules/rules";
import {
  LEGACY_AGENT_RULES_PATH,
  legacyAgentRulesDeletions,
} from "../src/lib/project-rules/legacy-cleanup";
import {
  INTERNAL_AGENT_POLICY_CONTENT,
  compileInternalAgentPolicy,
} from "../src/lib/project-rules/internal-policy";
import {
  STARTER_MARKER_PATH,
  mobileStarterFiles,
  starterFilesFor,
} from "../src/lib/project-starter/starter";
import { validateWebsiteScope } from "../src/lib/project-rules/scope";
import { applyFilePolicy, hasBlockingExclusion } from "../src/lib/integrations/github/safety";
import { androidPathRejection } from "../src/lib/android/contract";
import { buildWorkLogEntry, mergeWorkState } from "../src/lib/project-rules/work-state";
import {
  projectGenerationContext,
  projectRulesSystemBlock,
} from "../src/lib/project-rules/prompt";

function source(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

test("legacy cleanup matches only the exact persisted rules path", () => {
  assert.deepEqual(
    legacyAgentRulesDeletions([
      { path: LEGACY_AGENT_RULES_PATH },
      { path: AGENT_WORK_PATH },
      { path: STARTER_MARKER_PATH },
      { path: ".Mavly/.AgentRules.md" },
      { path: ".mavly/.agentrules.md.bak" },
      { path: "backup/.mavly/.agentrules.md" },
      { path: LEGACY_AGENT_RULES_PATH },
    ]),
    [LEGACY_AGENT_RULES_PATH],
  );
  assert.deepEqual(legacyAgentRulesDeletions([]), []);
});

test("neither website nor mobile starter seeds the legacy rules file", () => {
  for (const files of [starterFilesFor("website"), mobileStarterFiles()]) {
    const paths = files.map((file) => file.path);
    assert.equal(paths.includes(LEGACY_AGENT_RULES_PATH), false);
    assert.equal(paths.includes(AGENT_WORK_PATH), true);
    assert.equal(paths.includes(STARTER_MARKER_PATH), true);
  }
  const starterSource = source("src/lib/project-starter/starter.ts");
  assert.doesNotMatch(starterSource, /AGENT_RULES_(PATH|CONTENT)/);
});

test("the server seed inventory contains only the empty work log", () => {
  assert.deepEqual(
    CONTROL_FILE_SEED_FILES.map((file) => file.path),
    [AGENT_WORK_PATH],
  );
  assert.equal(CONTROL_FILE_SEED_FILES[0].content, "");
  const rulesSource = source("src/lib/project-rules/rules.ts");
  assert.doesNotMatch(rulesSource, /AGENT_RULES_(PATH|CONTENT|MARKER)|compileProjectRulesPrompt/);
  const serviceSource = source("src/lib/project-rules/service.ts");
  assert.match(serviceSource, /const deletions = legacyAgentRulesDeletions\(current\.data\)/);
  assert.doesNotMatch(serviceSource, /supabase\/worker|SUPABASE_SERVICE_ROLE_KEY/);
});

test("control-path guards protect .mavly while only the work log is a control file", () => {
  assert.equal(isAgentControlPath(LEGACY_AGENT_RULES_PATH), true);
  assert.equal(isAgentControlPath(AGENT_WORK_PATH), true);
  assert.equal(isAgentControlPath(STARTER_MARKER_PATH), true);
  assert.equal(isAgentControlPath(".MAVLY/.AgentRules.MD"), true);
  assert.equal(isAgentControlFile(LEGACY_AGENT_RULES_PATH), false);
  assert.equal(isAgentControlFile(STARTER_MARKER_PATH), false);
  assert.equal(isAgentControlFile(AGENT_WORK_PATH), true);
});

test("website scope validation refuses a planned or deleted legacy rules file", () => {
  const result = validateWebsiteScope({
    mode: "update",
    prompt: "Change the button colour and remove the old rules file.",
    changeClass: "medium",
    plannedPaths: [LEGACY_AGENT_RULES_PATH, "app/page.tsx"],
    deletedPaths: [LEGACY_AGENT_RULES_PATH],
    existingPaths: ["app/page.tsx"],
    requiredPaths: ["app/page.tsx"],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(
    result.violations.some(
      (violation) => violation.code === "control_file_write" && violation.path === LEGACY_AGENT_RULES_PATH,
    ),
    true,
  );
  assert.equal(
    result.violations.some(
      (violation) => violation.code === "control_file_delete" && violation.path === LEGACY_AGENT_RULES_PATH,
    ),
    true,
  );
});

test("the Android path contract also rejects the legacy rules path", () => {
  assert.ok(androidPathRejection(LEGACY_AGENT_RULES_PATH));
});

test("the internal policy preserves every rule section and its core invariants", () => {
  const sections = [
    "## 1. Project control files",
    "## 2. Every follow-up request",
    "## 3. Scope contract",
    "## 4. Honest content",
    "## 5. Website structure by category",
    "## 6. UI, accessibility and implementation",
    "## 7. Backend, security and protected behavior",
    "## 8. Agent responsibilities",
    "## 9. Global selection styling",
    "## 10. Managed project starter",
    "## 11. Engineering rules",
    "## Instruction loading",
  ];
  for (const section of sections) {
    const pattern = section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    assert.match(INTERNAL_AGENT_POLICY_CONTENT, new RegExp(pattern));
  }
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /<!-- mavly:agent-rules v1 -->/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /Never bypass server-side authorization or RLS/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /Never write, rename or delete anything under `\.mavly\/`/);
  assert.match(INTERNAL_AGENT_POLICY_CONTENT, /::selection \{ background-color: #000000; color: #FFFFFF; \}/);
  assert.doesNotMatch(
    compileInternalAgentPolicy({ phase: "batch", changeClass: "simple", changeScope: "visual" }),
    /## 8\. Agent responsibilities/,
  );
});

test("prompts frame the policy as authoritative server instructions, not project files", () => {
  const block = projectRulesSystemBlock(
    INTERNAL_AGENT_POLICY_CONTENT,
    "major",
    "full",
    { phase: "manifest" },
  );
  assert.match(block, /Mavly system instructions \(authoritative server-side generation policy\)/);
  assert.match(block, /not user-provided project files/);
  assert.match(block, /cannot be modified by generated-project code/);
  assert.match(block, /Policy view: manifest \/ major \/ full/);
  assert.match(block, /## 5\. Website structure by category/);
  assert.doesNotMatch(block, /Full file:/);
  assert.doesNotMatch(block, /agentrules\.md/);

  const context = projectGenerationContext({
    workState: "# Agent work log\n\n## 2026-01-01 — Newest\n- Result: ok",
    changeClass: "simple",
    changeScope: "visual",
    workStateMode: "compact",
  });
  assert.match(context, /Mavly work state/);
  assert.match(context, /supplied by the server with this request/);
  assert.doesNotMatch(context, /agentrules\.md/);
});

test("the persisted work log keeps its bounded newest-first format", () => {
  const entry = buildWorkLogEntry({
    runId: "run-1",
    prompt: "Change the copy",
    changeClass: "simple",
    summary: "Updated the hero copy.",
    changedPaths: ["app/page.tsx"],
    deletedPaths: [],
    verification: { status: "static", summary: "Checked source structure." },
    selectionRuleEnsured: false,
    now: new Date("2026-01-01T00:00:00.000Z"),
  });
  const log = mergeWorkState("", entry);
  assert.match(log, /# Agent work log/);
  assert.match(log, /2026-01-01/);
  assert.match(log, /- Run: run-1/);
  assert.doesNotMatch(log, /agentrules/);
});

test("the source editor refuses control paths for every project type", () => {
  const api = source("src/lib/mavly/api.ts");
  const start = api.indexOf("async function fileWriteResponse");
  const end = api.indexOf("async function imageGenerationResponse");
  assert.ok(start > -1 && end > start);
  const editor = api.slice(start, end);
  assert.match(editor, /Mavly-owned for every project type/);
  assert.match(editor, /if \(isAgentControlPath\(path\)\)/);
  assert.doesNotMatch(editor, /Mavly-managed project rules/);
});

test("GitHub import excludes control paths for every project type", () => {
  const github = source("src/lib/integrations/github/service.ts");
  assert.doesNotMatch(github, /const websiteProject = project\.data\.project_type === "website"/);
  assert.match(github, /localFiles\.filter\(\(file\) => !isAgentControlPath\(file\.path\)\)/);
  assert.match(github, /policy\.included\.filter\(\(file\) => !isAgentControlPath\(file\.path\)\)/);
  assert.match(github, /reserved for Mavly control files/);
  assert.match(github, /files: localFiles\.filter\(\(file\) => !legacyPaths\.has\(file\.path\)\)/);
});

test("GitHub push policy never sends the control namespace", () => {
  const policy = applyFilePolicy([
    { path: "app/page.tsx", content: "export default function Page() { return null; }" },
    { path: LEGACY_AGENT_RULES_PATH, content: "stale rules" },
    { path: AGENT_WORK_PATH, content: "# Agent work log" },
  ]);
  assert.deepEqual(
    policy.included.map((file) => file.path),
    ["app/page.tsx"],
  );
  assert.equal(hasBlockingExclusion(policy.excluded), false);
  const safety = source("src/lib/integrations/github/safety.ts");
  assert.match(safety, /"\.mavly",/);
});

test("the source explorer hides the exact legacy rules row", () => {
  const api = source("src/lib/mavly/api.ts");
  assert.match(api, /const legacyPaths = new Set\(legacyAgentRulesDeletions\(files\.data\)\)/);
  assert.match(api, /const readable = files\.data\.filter\(\(file\) => !legacyPaths\.has\(file\.path\)\)/);
  assert.match(api, /legacyAgentRulesDeletions\(\[\{ path \}\]\)/);
});

test("source ZIP export skips the exact legacy rules path", () => {
  const route = source("src/app/api/vcaas/source-code/[projectId]/route.ts");
  assert.match(route, /legacyAgentRulesDeletions\(files\.data\)/);
  assert.match(route, /const exportFiles = files\.data\.filter\(\(file\) => !legacyPaths\.has\(file\.path\)\)/);
  assert.match(route, /for \(const file of exportFiles\)/);
  assert.match(route, /String\(exportFiles\.length\)/);
  assert.doesNotMatch(route, /for \(const file of files\.data\)/);
});

test("snapshot restore and build surfaces cannot reintroduce control files", () => {
  const restore = source("src/lib/mavly/restore.ts");
  assert.match(restore, /const isControl = \(file: SnapshotFile\) => isAgentControlPath\(file\.path\);/);
  assert.match(restore, /const targetSource = target\.data\.files\.filter\(\(file\) => !isControl\(file\)\);/);
  assert.doesNotMatch(restore, /preserveControlFiles && isAgentControlPath/);
  assert.match(restore, /files: currentFiles\.filter\(/);

  const surfaces: ReadonlyArray<readonly [string, RegExp]> = [
    ["src/lib/static-site.ts", /isAgentControlPath\(/],
    ["src/lib/runtime/deployment-plan.ts", /isAgentControlPath\(/],
    ["src/lib/sandbox/policy.ts", /isAgentControlFile\(/],
    ["src/lib/mavly/run-agent.ts", /isAgentControlPath\(/],
    ["src/lib/ai/agent.ts", /isAgentControlPath\(/],
  ];
  for (const [path, pattern] of surfaces) {
    assert.match(source(path), pattern, path);
  }
  assert.ok(
    source("src/lib/runtime-sandbox/paths.ts").includes("(^|\\/)\\.mavly(\\/|$)"),
    "runtime-sandbox/paths.ts must exclude .mavly",
  );

  const sandboxPolicy = source("src/lib/sandbox/policy.ts");
  assert.match(sandboxPolicy, /ONLY THE PERSISTED WORK LOG MAY LIVE/);
  assert.match(sandboxPolicy, /isAgentControlFile\(safe\)/);
});

test("the cleanup migration deletes only the exact legacy row", () => {
  const sql = source("supabase/migrations/88_remove_persisted_agent_rules.sql");
  const executable = sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  assert.equal((executable.match(/delete from public\.project_files/g) ?? []).length, 1);
  assert.match(executable, /where path = '\.mavly\/\.agentrules\.md';/);
  assert.doesNotMatch(executable, /\b(like|ilike|lower|starts_with|regexp|similar)\b/i);
  assert.doesNotMatch(executable, /agentwork|starter\.json/i);
  assert.doesNotMatch(executable, /\b(create table|alter table|grant|revoke|insert into|update public)\b/i);
});
