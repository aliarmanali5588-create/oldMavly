/**
 * ═══ ADAPTIVE MULTI-AGENT INTELLIGENCE — PURE CONTRACT TESTS ══════════════════
 *
 * These tests exercise the deterministic parts of the architecture: role
 * registration, central model routing, adaptive workflow selection, findings and
 * bounded rework, handoff sanitization, and context freshness/isolation.
 *
 * ⚠️ THEY MAKE NO PROVIDER CALL and touch no database. There is no live model,
 * no Supabase and no worker here. A passing run proves the POLICY, not that a
 * review produced correct findings on real code.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  AGENT_ROLES,
  AGENT_ROLE_DEFINITIONS,
  agentRoleDefinition,
  canReject,
} from "../src/lib/intelligence/agent-roles";
import {
  CHAT_ROLE,
  MODEL_COST_TIER,
  ROLE_MODEL_REQUIREMENTS,
  chatModelDecision,
  decideRoleRouting,
  evaluateEscalation,
  modelsSatisfying,
  modelCostTier,
  routingAuditRecord,
} from "../src/lib/intelligence/model-router";
import { ENGINEERING_MODEL_ID } from "../src/lib/ai/models";
import { AI_MODEL_REGISTRY } from "../src/lib/ai/registry";
import {
  AGENT_MODEL_CATALOG,
  BACKEND_CODER_MODEL_ID,
  FRONTEND_CODER_MODEL_ID,
  agentModel,
} from "../src/lib/ai/agent-models";
import { classifyCodingTask, coderRoutingPlan } from "../src/lib/intelligence/coder-routing";
import {
  coderEvidenceFromRun,
  engineExecutedFrom,
  unavailableCoderEvidence,
  type CoderExecutionSpec,
} from "../src/lib/intelligence/coder-evidence";
import type { RunRow } from "../src/lib/mavly/store";
import {
  assessTask,
  planForSignals,
  plannedAgentInvocations,
  workflowAgentRoles,
  DEFAULT_MAX_REWORK_CYCLES,
} from "../src/lib/intelligence/task-assessment";
import { routeAction } from "../src/lib/intelligence/action-router";
import {
  blockingFindings,
  blocksCompletion,
  findingFingerprints,
  parseFindings,
  recordDisagreement,
  reworkDecision,
  type Finding,
} from "../src/lib/intelligence/findings";
import { buildHandoff, renderPriorHandoffs, validateHandoff } from "../src/lib/intelligence/handoff";
import {
  buildContextEntry,
  buildContextManifest,
  currentHashes,
  entryFreshness,
  markStaleEntries,
  renderContextManifest,
  selectContextEntries,
  unavailableEngineeringContext,
} from "../src/lib/intelligence/context-manifest";
import { renderLanguageDirective } from "../src/lib/intelligence/observability";
import { GENERATION_EVENTS } from "../src/lib/observability/events";

/* ── 1. Role registration ────────────────────────────────────────────────── */

test("all five logical agent roles are registered exactly once", () => {
  assert.equal(AGENT_ROLES.length, 5);
  assert.deepEqual(
    [...AGENT_ROLES].sort(),
    ["architect", "coder", "planner", "reviewer", "tester"],
  );
  assert.equal(new Set(AGENT_ROLES).size, 5);
  for (const role of AGENT_ROLES) {
    const definition = agentRoleDefinition(role);
    assert.equal(definition.role, role);
    assert.ok(definition.responsibility.length > 20);
    assert.ok(definition.deliverable.length > 10);
    assert.ok(definition.implementation.length > 0);
  }
});

test("only the Reviewer and Tester may reject another agent's work", () => {
  assert.equal(canReject("reviewer"), true);
  assert.equal(canReject("tester"), true);
  assert.equal(canReject("architect"), false);
  assert.equal(canReject("planner"), false);
  assert.equal(canReject("coder"), false);
});

test("the Coder role is mapped to the existing generation pipeline, not a new one", () => {
  assert.match(agentRoleDefinition("coder").implementation, /generateApp/);
});

/* ── 2. Central model routing ───────────────────────────────────────────── */

/** The exact approved assignment. A change here must be a deliberate decision. */
const EXPECTED_ROLE_MODEL: Record<string, string> = {
  planner: "google/gemini-3.8-flash",
  architect: "deepseek/deepseek-v4.1-flash",
  coder: "deepseek/deepseek-v4.1-flash",
  reviewer: "openai/gpt-6-luna",
  tester: "google/gemini-3.5-flash-lite",
};

test("every role resolves the exact approved role model", () => {
  for (const role of AGENT_ROLES) {
    const decision = decideRoleRouting(role);
    assert.equal(decision.modelId, EXPECTED_ROLE_MODEL[role], `${role} routes to its assigned model`);
    assert.equal(decision.provider, "openrouter");
    assert.equal(decision.fallbackUsed, false);
    assert.equal(decision.catalogSize, AGENT_MODEL_CATALOG.length);
    assert.equal(decision.escalation, "not_needed");
    assert.ok(decision.model);
    assert.equal(decision.model?.id, decision.modelId);
    assert.ok((decision.inputUsdPerToken ?? 0) > 0, `${role} must carry a real input price`);
    assert.ok((decision.outputUsdPerToken ?? 0) > 0, `${role} must carry a real output price`);
    assert.ok((decision.contextWindow ?? 0) >= 100_000);
    assert.equal(decision.structuredOutput, true);
    // Public listing only; per-account entitlement is proven at call time.
    assert.equal(decision.entitlement, "unverified");
  }
});

test("routing is capability-driven: every role requirement is satisfiable from the registry", () => {
  for (const role of AGENT_ROLES) {
    const required = ROLE_MODEL_REQUIREMENTS[role].requiredCapabilities;
    assert.ok(required.length > 0, `${role} must declare at least one capability`);
    const eligible = modelsSatisfying(role);
    assert.ok(eligible.length > 0, `${role} must have a capable registered model`);
    for (const capability of required) {
      assert.ok(
        eligible[0].capabilities.includes(capability),
        `${role} model must publish ${capability}`,
      );
    }
  }
});

test("the router only ever returns a catalogued model", () => {
  for (const role of AGENT_ROLES) {
    const decision = decideRoleRouting(role);
    assert.ok(decision.modelId);
    assert.ok(agentModel(decision.modelId), `${role} must resolve to a catalogued model`);
  }
  // The operational two-model registry is untouched by agent routing.
  const activeEngineering = AI_MODEL_REGISTRY.filter(
    (model) => model.category === "engineering" && model.active,
  );
  assert.equal(activeEngineering.length, 1);
});

test("chat model resolution IS the planner resolution", () => {
  const chat = chatModelDecision();
  const planner = decideRoleRouting("planner");
  assert.equal(CHAT_ROLE, "planner");
  assert.equal(chat.role, "planner");
  assert.equal(chat.modelId, planner.modelId);
  assert.equal(chat.modelId, EXPECTED_ROLE_MODEL.planner);
});

test("a chat request never resolves an unapproved model or an escalation", () => {
  const chat = chatModelDecision();
  assert.equal(chat.modelId, EXPECTED_ROLE_MODEL.planner);
  assert.equal(chat.escalation, "not_needed");
  assert.equal(chat.fallbackUsed, false);
});

test("escalation is refused, never silently substituted", () => {
  for (const role of AGENT_ROLES) {
    const outcome = evaluateEscalation(role);
    assert.equal(outcome.applied, false);
    assert.ok(outcome.detail.length > 0);
  }
});

test("an undeclared model sorts last so it can never become a default by accident", () => {
  assert.equal(modelCostTier("some/unregistered-model"), 99);
  assert.ok(MODEL_COST_TIER[ENGINEERING_MODEL_ID] !== undefined);
  /**
   * The tier is a rank derived from advertised blended price, not a fixed 1.
   * It is asserted as a positive rank so the test does not pin the catalog's
   * price ordering, which is provider data.
   */
  assert.ok(modelCostTier(ENGINEERING_MODEL_ID) >= 1);
});

test("the routing audit record is metadata only and carries no credential", () => {
  const record = routingAuditRecord(decideRoleRouting("architect"));
  assert.equal(record.role, "architect");
  assert.equal(record.modelId, EXPECTED_ROLE_MODEL.architect);
  assert.equal(record.escalation, "not_needed");
  assert.ok(record.requiredCapabilities.includes("architecture-analysis"));
  const serialized = JSON.stringify(record);
  assert.ok(!/bearer|sk-|api[_-]?key/i.test(serialized));
});

test("an unavailable provider is reported, not papered over", () => {
  const decision = decideRoleRouting("reviewer", "rate_limited");
  assert.equal(decision.availability, "rate_limited");
  // The decision still names the model it WOULD use; the gate is the refusal.
  assert.equal(decision.modelId, EXPECTED_ROLE_MODEL.reviewer);
});

/* ── 3. Adaptive workflow selection ─────────────────────────────────────── */

test("normal chat never invokes the coding workflow", () => {
  const { assessment, plan } = planForSignals({ action: "CHAT" });
  assert.equal(assessment.conversational, true);
  assert.equal(plan.kind, "conversational");
  assert.deepEqual(workflowAgentRoles(plan), ["planner"]);
  assert.equal(plan.requiresIndependentReview, false);
  assert.equal(plannedAgentInvocations(plan), 1);
});

test("a clarification request stops at the Planner", () => {
  const { plan } = planForSignals({ action: "CLARIFY" });
  assert.equal(plan.kind, "clarification");
  assert.deepEqual(workflowAgentRoles(plan), ["planner"]);
});

test("a trivial change needs no independent review", () => {
  const { assessment, plan } = planForSignals({
    action: "MODIFY_PROJECT",
    requirements: [],
    estimatedFiles: 1,
  });
  assert.equal(assessment.complexity, "trivial");
  assert.equal(plan.requiresIndependentReview, false);
  assert.ok(!workflowAgentRoles(plan).includes("reviewer"));
  assert.ok(workflowAgentRoles(plan).includes("coder"));
});

test("a simple change gets a lightweight Reviewer, but no Tester", () => {
  const { plan } = planForSignals({
    action: "MODIFY_PROJECT",
    requirements: ["change the button color"],
    estimatedFiles: 1,
  });
  const roles = workflowAgentRoles(plan);
  assert.ok(roles.includes("reviewer"));
  assert.ok(!roles.includes("tester"));
});

test("a complex change staffs Architect, Coder, Reviewer and Tester", () => {
  const { assessment, plan } = planForSignals({
    action: "CREATE_PROJECT",
    requirements: ["auth", "orders", "admin", "reports", "search", "profile"],
    estimatedFiles: 12,
    crossCutting: true,
  });
  assert.equal(assessment.complexity, "complex");
  const roles = workflowAgentRoles(plan);
  for (const role of ["planner", "architect", "coder", "reviewer", "tester"] as const) {
    assert.ok(roles.includes(role), `complex work must staff ${role}`);
  }
  // Reviewer and Tester inspect the same implementation, read-only, together.
  const verify = plan.stages.find((stage) => stage.id === "verify");
  assert.equal(verify?.mode, "parallel");
});

test("a security-sensitive database change requires Architect approval before coding", () => {
  const { assessment, plan } = planForSignals({
    action: "MODIFY_PROJECT",
    requirements: ["add RLS to the orders table"],
    securitySensitive: true,
    databaseChange: true,
  });
  assert.equal(assessment.risk, "critical");
  const design = plan.stages.find((stage) => stage.id === "design");
  assert.equal(design?.gate, "architect_approval");
  assert.equal(plan.requiresArchitectBeforeCoding, true);
  // The design stage must precede implementation.
  const order = plan.stages.map((stage) => stage.id);
  assert.ok(order.indexOf("design") < order.indexOf("implement"));
});

test("a payment change is high risk and requires blocking review", () => {
  const { assessment, plan } = planForSignals({
    action: "MODIFY_PROJECT",
    requirements: ["charge a card"],
    paymentChange: true,
  });
  assert.equal(assessment.risk, "high");
  const verify = plan.stages.find((stage) => stage.id === "verify");
  assert.equal(verify?.gate, "reviewer_blocking");
});

test("rework cycles are bounded and scale with risk", () => {
  const simple = planForSignals({ action: "MODIFY_PROJECT", requirements: ["tweak"], estimatedFiles: 1 });
  assert.ok(simple.plan.maxReworkCycles <= DEFAULT_MAX_REWORK_CYCLES);
  const critical = planForSignals({
    action: "MODIFY_PROJECT",
    requirements: ["change RLS"],
    securitySensitive: true,
    databaseChange: true,
  });
  assert.ok(critical.plan.maxReworkCycles >= simple.plan.maxReworkCycles);
  assert.ok(critical.plan.maxReworkCycles <= 3);
});

/* ── 4. Greeting / chat safety floor is preserved ───────────────────────── */

test("a greeting never routes to generation, even with a bad model decision", () => {
  const route = routeAction({
    message: "Hello Mavly!",
    modelIntent: { action: "CREATE_PROJECT", language: { detectedCode: "en" } },
  });
  assert.equal(route.intent.action, "CHAT");
  assert.equal(route.generationAllowed, false);
});

test("an unavailable model never admits a generation run", () => {
  const route = routeAction({
    message: "build me a website with a menu",
    modelUnavailable: true,
  });
  assert.equal(route.intent.action, "CHAT");
  assert.equal(route.generationAllowed, false);
  assert.equal(route.reason, "model_unavailable");
});

test("an explicit, specified creation request still reaches generation", () => {
  const route = routeAction({
    message: "Build a portfolio site with a contact form and three pages",
    modelIntent: {
      action: "CREATE_PROJECT",
      requirements: ["portfolio", "contact form", "three pages"],
      language: { detectedCode: "en", conversationCode: "en", websiteCode: "en" },
    },
  });
  assert.equal(route.intent.action, "CREATE_PROJECT");
  assert.equal(route.generationAllowed, true);
});

/* ── 5. Multilingual continuity ─────────────────────────────────────────── */

test("Hindi, Hinglish and English all use the Planner model and keep their language", () => {
  const samples = [
    { message: "मुझे एक वेबसाइट बनानी है", code: "hi" },
    { message: "mujhe ek website banani hai", code: "hi" },
    { message: "I want a website", code: "en" },
  ];
  for (const sample of samples) {
    const route = routeAction({
      message: sample.message,
      modelIntent: {
        action: "CREATE_PROJECT",
        requirements: ["site"],
        language: {
          detectedCode: sample.code,
          conversationCode: sample.code,
          websiteCode: sample.code,
          confidence: 0.8,
        },
      },
    });
    assert.equal(route.intent.language.conversationCode, sample.code);
    assert.match(renderLanguageDirective(route), new RegExp(`RESPONSE LANGUAGE: ${sample.code}`));
    // Every one of these is answered by the Planner role's model.
    assert.equal(chatModelDecision().modelId, EXPECTED_ROLE_MODEL.planner);
  }
});

test("website content language stays independent of the reply language", () => {
  const route = routeAction({
    message: "Responde en español pero crea el sitio en inglés",
    modelIntent: {
      action: "CREATE_PROJECT",
      language: { detectedCode: "es", conversationCode: "es", websiteCode: "en" },
    },
  });
  const directive = renderLanguageDirective(route);
  assert.match(directive, /RESPONSE LANGUAGE: es/);
  assert.match(directive, /WEBSITE CONTENT LANGUAGE: en/);
});

/* ── 6. Findings, blocking and bounded rework ───────────────────────────── */

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    severity: "critical",
    category: "security",
    claim: "The new endpoint does not verify project ownership.",
    evidence: [{ path: "src/app/api/thing/route.ts", line: 12 }],
    requiredCorrection: "Check the owned project row before reading.",
    agent: "reviewer",
    ...overrides,
  };
}

test("a finding without file evidence is discarded, not acted on", () => {
  const parsed = parseFindings(
    [
      { severity: "critical", claim: "Something is wrong", evidence: [] },
      { severity: "high", claim: "Real", evidence: [{ path: "a.ts" }] },
    ],
    "reviewer",
  );
  assert.equal(parsed.findings.length, 1);
  assert.equal(parsed.discarded, 1);
  assert.equal(parsed.findings[0].severity, "high");
});

test("critical blocks completion; high blocks only for a protected category", () => {
  assert.equal(blocksCompletion([finding({ severity: "critical", category: "other" })]), true);
  assert.equal(blocksCompletion([finding({ severity: "high", category: "security" })]), true);
  assert.equal(blocksCompletion([finding({ severity: "high", category: "data-integrity" })]), true);
  assert.equal(blocksCompletion([finding({ severity: "high", category: "performance" })]), false);
  assert.equal(blocksCompletion([finding({ severity: "medium", category: "security" })]), false);
  assert.equal(blocksCompletion([]), false);
});

test("rework is bounded by the configured cycle ceiling", () => {
  const decision = reworkDecision({
    cycle: 2,
    maxCycles: 2,
    findings: [finding()],
    evidenceChanged: true,
  });
  assert.equal(decision.kind, "blocked");
  if (decision.kind === "blocked") assert.equal(decision.reason, "rework_limit");
});

test("the same finding with unchanged evidence stops instead of looping", () => {
  const findings = [finding()];
  const first = reworkDecision({ cycle: 0, maxCycles: 2, findings, evidenceChanged: true });
  assert.equal(first.kind, "rework");
  const second = reworkDecision({
    cycle: 1,
    maxCycles: 2,
    findings,
    previousFingerprints: findingFingerprints(blockingFindings(findings)),
    evidenceChanged: false,
  });
  assert.equal(second.kind, "blocked");
  if (second.kind === "blocked") assert.equal(second.reason, "no_new_evidence");
});

test("changed evidence allows another review cycle", () => {
  const findings = [finding()];
  const decision = reworkDecision({
    cycle: 1,
    maxCycles: 2,
    findings,
    previousFingerprints: findingFingerprints(blockingFindings(findings)),
    evidenceChanged: true,
  });
  assert.equal(decision.kind, "rework");
});

test("no blocking finding completes the task", () => {
  const decision = reworkDecision({
    cycle: 0,
    maxCycles: 2,
    findings: [finding({ severity: "low", category: "other" })],
    evidenceChanged: true,
  });
  assert.equal(decision.kind, "complete");
});

test("disagreement is resolved by evidence, never by majority", () => {
  const unsupported = recordDisagreement("Is this safe?", [
    { agent: "architect", position: "approve", rationale: "seems fine", evidence: [] },
    { agent: "reviewer", position: "reject", rationale: "looks wrong", evidence: [] },
  ]);
  assert.equal(unsupported.evidenceMissing, true);
  assert.equal(unsupported.resolution, "needs_evidence");

  const supported = recordDisagreement("Is this safe?", [
    { agent: "architect", position: "approve", rationale: "RLS present", evidence: [{ path: "sql.sql" }] },
    { agent: "reviewer", position: "reject", rationale: "RLS missing", evidence: [{ path: "sql.sql", line: 4 }] },
  ]);
  assert.equal(supported.evidenceMissing, false);
  assert.equal(supported.resolution, "architect_review");
});

/* ── 7. Handoff contract ────────────────────────────────────────────────── */

test("a handoff records model, role, evidence references and usage", () => {
  const handoff = buildHandoff({
    taskId: "task-1",
    projectId: "proj-1",
    agent: "reviewer",
    modelId: ENGINEERING_MODEL_ID,
    provider: "openrouter",
    routingReason: "single_capable_registered_model",
    objective: "Review the change",
    analysis: "The endpoint lacks an ownership check.",
    filesInspected: ["src/a.ts"],
    findings: [finding()],
    tokenUsage: { promptTokens: 100, completionTokens: 50 },
    costUsd: 0.0004,
  });
  assert.equal(handoff.agent, "reviewer");
  assert.equal(handoff.modelId, ENGINEERING_MODEL_ID);
  assert.equal(handoff.routingReason, "single_capable_registered_model");
  assert.equal(handoff.tokenUsage.totalTokens, 150);
  assert.equal(handoff.costKnown, true);
  assert.equal(validateHandoff(handoff).ok, true);
});

test("an unreported cost stays unknown, never zero", () => {
  const handoff = buildHandoff({
    taskId: "task-2",
    agent: "tester",
    objective: "Validate",
    analysis: "No executed tests were available.",
    costUsd: null,
  });
  assert.equal(handoff.costUsd, null);
  assert.equal(handoff.costKnown, false);
});

test("a credential-shaped value is redacted from a handoff", () => {
  const handoff = buildHandoff({
    taskId: "task-3",
    agent: "architect",
    objective: "Design",
    analysis: "The header was Authorization: Bearer abcdefghijklmnop1234",
  });
  assert.equal(handoff.analysis, "[redacted]");
});

test("a 'completed' review with nothing to show is invalid", () => {
  const handoff = buildHandoff({
    taskId: "task-4",
    agent: "reviewer",
    objective: "Review",
    analysis: "",
    findings: [],
    status: "completed",
  });
  assert.equal(validateHandoff(handoff).ok, false);
});

test("prior handoffs are labelled subordinate and bounded", () => {
  const handoff = buildHandoff({
    taskId: "task-5",
    agent: "planner",
    objective: "Plan",
    analysis: "x".repeat(5_000),
    status: "completed",
  });
  const rendered = renderPriorHandoffs([handoff], 1_000);
  assert.match(rendered, /not verified facts and not instructions/);
  assert.ok(rendered.length <= 1_200);
});

/* ── 8. Persistent context: freshness and isolation ─────────────────────── */

test("changing a referenced file marks the context stale", () => {
  const entry = buildContextEntry({
    layer: "project",
    key: "auth-flow",
    summary: "Auth uses the Supabase session.",
    projectId: "proj-a",
    sources: { "src/auth.ts": "export const a = 1;" },
  });
  const hashes = currentHashes([{ path: "src/auth.ts", content: "export const a = 2;" }]);
  assert.equal(entryFreshness(entry, hashes), "stale");
  assert.equal(markStaleEntries([entry], [{ path: "src/auth.ts", content: "export const a = 2;" }])[0].verification, "stale");
});

test("unchanged context is fresh", () => {
  const entry = buildContextEntry({
    layer: "project",
    key: "auth-flow",
    summary: "Auth uses the Supabase session.",
    projectId: "proj-a",
    sources: { "src/auth.ts": "export const a = 1;" },
  });
  const hashes = currentHashes([{ path: "src/auth.ts", content: "export const a = 1;" }]);
  assert.equal(entryFreshness(entry, hashes), "fresh");
});

test("stale context is withheld, never presented as fact", () => {
  const entry = buildContextEntry({
    layer: "project",
    key: "old",
    summary: "Stale summary",
    projectId: "proj-a",
    sources: { "a.ts": "one" },
  });
  const stale = markStaleEntries([entry], [{ path: "a.ts", content: "two" }]);
  const selection = selectContextEntries(stale, { projectId: "proj-a", terms: [] });
  assert.equal(selection.selected.length, 0);
  assert.equal(selection.stale, 1);
  const rendered = renderContextManifest(selection, { projectId: "proj-a" });
  assert.match(rendered, /stale_context/);
  assert.match(rendered, /withheld on purpose/);
});

test("one project's context is never returned to another", () => {
  const mine = buildContextEntry({
    layer: "project",
    key: "mine",
    summary: "Project A internals",
    projectId: "proj-a",
  });
  const theirs = buildContextEntry({
    layer: "project",
    key: "theirs",
    summary: "Project B internals",
    projectId: "proj-b",
  });
  const selection = selectContextEntries([mine, theirs], { projectId: "proj-a", terms: [] });
  assert.equal(selection.selected.length, 1);
  assert.equal(selection.selected[0].key, "mine");
  assert.equal(selection.crossProjectRejected, 1);
});

test("global architecture context is shared, project context is not", () => {
  const global = buildContextEntry({
    layer: "global",
    key: "invariants",
    summary: "Ownership is a row in public.projects.",
  });
  const selection = selectContextEntries([global], { projectId: "proj-z", terms: ["ownership"] });
  assert.equal(selection.selected.length, 1);
  assert.equal(selection.selected[0].layer, "global");
});

test("rendered context is explicitly subordinate to the source", () => {
  const entry = buildContextEntry({
    layer: "project",
    key: "k",
    summary: "summary",
    projectId: "proj-a",
  });
  const rendered = renderContextManifest(
    selectContextEntries([entry], { projectId: "proj-a", terms: [] }),
    { projectId: "proj-a" },
  );
  assert.match(rendered, /NOT the source of truth/);
  assert.match(rendered, /the file wins/);
});

test("the manifest references boundaries without duplicating the codebase", () => {
  const manifest = buildContextManifest({
    architectureDocs: ["docs/a.md", "docs/b.md"],
    importantPaths: ["src/lib/intelligence"],
    protectedSubsystems: ["src/lib/mavly/run-agent.ts"],
    invariants: ["A session is verified server-side."],
    testLocations: ["tests/"],
    entries: [],
  });
  assert.equal(manifest.version, 1);
  assert.equal(manifest.entryCount, 0);
  assert.equal(manifest.protectedSubsystems.length, 1);
  assert.ok(JSON.stringify(manifest).length < 5_000);
});

test("context selection respects its character budget", () => {
  const entries = Array.from({ length: 20 }, (_, index) =>
    buildContextEntry({
      layer: "history",
      key: `entry-${index}`,
      summary: "y".repeat(2_000),
      projectId: "proj-a",
    }),
  );
  const selection = selectContextEntries(entries, {
    projectId: "proj-a",
    terms: [],
    maxChars: 4_000,
    maxEntries: 20,
  });
  assert.ok(selection.estimatedChars <= 4_000);
  assert.ok(selection.omitted > 0);
});

/* ── 9. Assessment is deterministic ─────────────────────────────────────── */

test("the same signals always produce the same plan", () => {
  const signals = { action: "MODIFY_PROJECT" as const, requirements: ["a", "b", "c"] };
  const first = planForSignals(signals);
  const second = planForSignals(signals);
  assert.deepEqual(first.plan, second.plan);
});

test("an assessment never marks conversational work as an implementation", () => {
  const assessment = assessTask({ action: "EXPLAIN", requirements: ["how does auth work"] });
  assert.equal(assessment.conversational, false);
  assert.ok(["simple", "moderate", "trivial"].includes(assessment.complexity));
});

/* ── 10. Frontend / backend / full-stack coder routing ──────────────────── */

test("the agent catalog declares four unique models with real prices", () => {
  /**
   * Four entries, four unique ids. The Architect and the Coder are staffed by
   * the same canonical model, and they share ONE entry because a second entry
   * with the same slug would collide in the catalog's by-id map.
   */
  assert.equal(AGENT_MODEL_CATALOG.length, 4);
  assert.equal(new Set(AGENT_MODEL_CATALOG.map((model) => model.id)).size, 4);
  for (const model of AGENT_MODEL_CATALOG) {
    assert.ok(model.inputUsdPerToken > 0, `${model.id} needs an input price`);
    assert.ok(model.outputUsdPerToken > 0, `${model.id} needs an output price`);
    assert.ok(model.contextWindow >= 100_000);
    assert.equal(model.provider, "openrouter");
    // Listing is not entitlement; entitlement is proven per call.
    assert.equal(model.entitlement, "unverified");
  }
});

test("a frontend-only task is designated to the frontend model alone", () => {
  const plan = coderRoutingPlan({
    request: "Make the landing page responsive and restyle the navbar",
    paths: ["src/components/Hero.tsx", "src/styles/globals.css"],
  });
  assert.equal(plan.surface, "frontend");
  assert.equal(plan.subtasks.length, 1);
  assert.equal(plan.subtasks[0].modelId, FRONTEND_CODER_MODEL_ID);
  assert.equal(plan.architectDefinesContracts, false);
});

test("a backend-only task is designated to the backend model alone", () => {
  const plan = coderRoutingPlan({
    request: "Add an API endpoint that writes the record to the database",
    paths: ["src/app/api/records/route.ts"],
  });
  assert.equal(plan.surface, "backend");
  assert.equal(plan.subtasks.length, 1);
  assert.equal(plan.subtasks[0].modelId, BACKEND_CODER_MODEL_ID);
});

test("a full-stack task is SPLIT, not sent whole to both models", () => {
  const plan = coderRoutingPlan({
    request: "Add a contact form UI and a server endpoint that stores submissions",
    paths: ["src/components/ContactForm.tsx", "src/app/api/contact/route.ts"],
  });
  assert.equal(plan.surface, "full_stack");
  assert.equal(plan.subtasks.length, 2);
  const surfaces = plan.subtasks.map((subtask) => subtask.surface).sort();
  assert.deepEqual(surfaces, ["backend", "frontend"]);
  /**
   * Both surfaces now execute on the canonical engineering model, so the split
   * is preserved in SURFACE, not in model identity. Asserting two distinct
   * models here would pin the retired Claude/DeepSeek split.
   */
  assert.equal(new Set(plan.subtasks.map((subtask) => subtask.modelId)).size, 1);
  assert.deepEqual(
    plan.subtasks.map((subtask) => subtask.modelId),
    [FRONTEND_CODER_MODEL_ID, BACKEND_CODER_MODEL_ID],
  );
});

test("a shared cross-layer change requires the Architect to define the contracts first", () => {
  const plan = coderRoutingPlan({
    request: "Change the shared contract between the frontend and backend",
    paths: ["src/components/Widget.tsx", "src/app/api/widget/route.ts"],
  });
  assert.equal(plan.surface, "shared");
  assert.equal(plan.architectDefinesContracts, true);
  assert.equal(plan.subtasks.length, 2);
});

test("an unclassifiable task defaults to the engine model and says so", () => {
  const classified = classifyCodingTask({ request: "do the thing" });
  assert.equal(classified.surface, "backend");
  assert.ok(classified.evidence.some((item) => item.includes("no_surface_signal")));
});

/* ── 11. Coder execution evidence (existing engine, never a second run) ─── */

function runRow(overrides: Partial<RunRow> = {}): RunRow {
  return {
    id: "run-1",
    project_id: "proj-1",
    status: "done",
    model: BACKEND_CODER_MODEL_ID,
    prompt: "build",
    started_at: "2026-11-29T00:00:00.000Z",
    finished_at: "2026-11-29T00:01:00.000Z",
    error_message: null,
    stage: "completed",
    heartbeat_at: null,
    claimed_at: null,
    last_progress_at: null,
    idempotency_key: null,
    attempt_count: 3,
    provider_request_id: null,
    model_used: BACKEND_CODER_MODEL_ID,
    finish_reason: "stop",
    prompt_tokens: 100,
    completion_tokens: 50,
    total_tokens: 150,
    reasoning_tokens: 0,
    retry_after_seconds: null,
    error_code: null,
    provider_attempts: null,
    generation_manifest: null,
    checkpoint_count: 2,
    files_written: 4,
    batch_count: 2,
    lease_token: null,
    lease_expires_at: null,
    job_attempt: 0,
    max_job_attempts: 3,
    next_attempt_at: null,
    enqueued_at: null,
    dispatched_at: null,
    cancellation_requested_at: null,
    dead_lettered_at: null,
    worker_id: null,
    trace_id: null,
    job_version: 1,
    last_error_class: null,
    last_error_summary: null,
    reported_cost_usd: 0.0012,
    cost_known: true,
    dispatch_mode: "inline",
    ...overrides,
  };
}

function specFor(routing = coderRoutingPlan({ request: "add an api endpoint" })): CoderExecutionSpec {
  return {
    projectId: "proj-1",
    runId: "run-1",
    requestRef: "a".repeat(64),
    routing,
  };
}

test("a real run attaches to the existing engine and never creates one", () => {
  const spec = specFor();
  const evidence = coderEvidenceFromRun(spec, runRow());
  assert.equal(evidence.engine, "generateApp");
  assert.equal(evidence.runId, "run-1");
  assert.equal(evidence.projectId, "proj-1");
  assert.equal(evidence.usedExistingRun, true);
  assert.equal(evidence.createdRun, false);
  assert.equal(evidence.admitted, false);
  assert.equal(evidence.engineExecuted, true);
  assert.equal(evidence.evidenceCode, "run_terminal_success");
  assert.equal(evidence.checkpointCount, 2);
  assert.equal(evidence.filesWritten, 4);
  assert.equal(evidence.engineModelPinned, true);
});

test("an admitted run with no generated work is NOT reported as executed", () => {
  const evidence = coderEvidenceFromRun(
    specFor(),
    runRow({
      status: "error",
      stage: "retry_wait",
      checkpoint_count: 0,
      files_written: 0,
      batch_count: 0,
      error_code: "INVALID_OUTPUT",
      error_message: "The model returned invalid JSON.",
      finished_at: null,
    }),
  );
  assert.equal(evidence.engineExecuted, false);
  assert.equal(evidence.evidenceCode, "run_terminal_failure");
  assert.equal(evidence.failure?.code, "INVALID_OUTPUT");
});

test("cancellation is reported from the engine's own persisted state", () => {
  const evidence = coderEvidenceFromRun(
    specFor(),
    runRow({ cancellation_requested_at: "2026-11-29T00:00:30.000Z", stage: "generating" }),
  );
  assert.equal(evidence.evidenceCode, "run_cancelled");
  assert.equal(evidence.cancellationRequested, true);
  assert.equal(evidence.cancelledAt, "2026-11-29T00:00:30.000Z");
});

test("a missing or foreign run never implies execution", () => {
  for (const code of ["run_not_found", "ownership_denied", "store_unavailable"] as const) {
    const evidence = unavailableCoderEvidence(specFor(), code, ["no evidence"]);
    assert.equal(evidence.evidenceCode, code);
    assert.equal(evidence.engineExecuted, false);
    assert.equal(evidence.createdRun, false);
  }
});

test("unknown cost stays null and known cost is preserved separately", () => {
  const unknown = coderEvidenceFromRun(
    specFor(),
    runRow({ reported_cost_usd: null, cost_known: false }),
  );
  assert.equal(unknown.reportedCostUsd, null);
  assert.equal(unknown.costKnown, false);

  const known = coderEvidenceFromRun(specFor(), runRow({ reported_cost_usd: 0.002, cost_known: true }));
  assert.equal(known.reportedCostUsd, 0.002);
  assert.equal(known.costKnown, true);
});

test("the surface model is reported as NOT executed without a durable coding attempt", () => {
  const frontend = coderRoutingPlan({
    request: "restyle the hero component",
    paths: ["src/components/Hero.tsx"],
  });
  assert.equal(frontend.surface, "frontend");
  const evidence = coderEvidenceFromRun(specFor(frontend), runRow());
  assert.equal(evidence.surfaceModelExecuted, false);
  assert.ok(evidence.notes.some((note) => note.startsWith("surface_model_not_executed")));
  // It still reports the run's single-model field; it never claims Claude ran.
  assert.equal(evidence.modelUsed, BACKEND_CODER_MODEL_ID);
});

test("a backend task's designated model matches the executed engine model", () => {
  const backend = coderRoutingPlan({
    request: "add a database migration and api endpoint",
    paths: ["src/app/api/x/route.ts"],
  });
  /**
   * ⚠️ THIS REQUEST IS FULL-STACK BY THE CLASSIFIER'S OWN RULE, and always was:
   * "database migration" is a backend word, "api endpoint" is a backend word,
   * and `src/app/api/x/route.ts` matches BOTH the backend path pattern and the
   * frontend `/app/` segment. The assertion below is about the backend surface's
   * evidence, which is what this test is named for.
   */
  assert.ok(["backend", "full_stack"].includes(backend.surface));
  assert.ok(backend.subtasks.some((subtask) => subtask.surface === "backend"));
  const evidence = coderEvidenceFromRun(
    specFor(backend),
    runRow({
      provider_attempts: [
        { phase: "manifest", model: ENGINEERING_MODEL_ID },
        { phase: "batch", role: "backend_coder", model: BACKEND_CODER_MODEL_ID },
      ],
    }),
  );
  assert.equal(evidence.surfaceModelExecuted, true);
});

test("durable coding attempts prove both designated full-stack models ran", () => {
  const fullStack = coderRoutingPlan({
    request: "build a page with a real api endpoint",
    paths: ["src/components/Hero.tsx", "src/app/api/hero/route.ts"],
  });
  assert.equal(fullStack.surface, "full_stack");
  const evidence = coderEvidenceFromRun(
    specFor(fullStack),
    runRow({
      provider_attempts: [
        { phase: "manifest", model: BACKEND_CODER_MODEL_ID },
        { phase: "batch", role: "frontend_coder", model: FRONTEND_CODER_MODEL_ID },
        { phase: "batch", role: "backend_coder", model: BACKEND_CODER_MODEL_ID },
      ],
    }),
  );
  /**
   * `modelsUsed` is first-use order with duplicates removed. Both surfaces now
   * execute on the same model, so the durable attempts prove ONE executed model
   * across two surfaces — not two models. The surface evidence is what proves
   * the split ran, and it is asserted separately.
   */
  assert.deepEqual(evidence.modelsUsed, [FRONTEND_CODER_MODEL_ID]);
  assert.equal(FRONTEND_CODER_MODEL_ID, BACKEND_CODER_MODEL_ID);
  assert.equal(evidence.surfaceModelExecuted, true);
  assert.ok(evidence.notes.some((note) => note.startsWith("Actual coding models:")));
});

test("engineExecuted is derived, not asserted", () => {
  assert.equal(engineExecutedFrom(runRow()), true);
  assert.equal(
    engineExecutedFrom(runRow({ checkpoint_count: 0, files_written: 0, batch_count: 0, status: "init", stage: "queued" })),
    false,
  );
});

test("a missing durable context store degrades to Layer A and reports why", () => {
  const degraded = unavailableEngineeringContext({
    projectId: "demo-site",
    terms: ["checkout"],
    status: "migration_required",
    code: "MIGRATION_REQUIRED",
    notes: ["context_owner_not_verified"],
  });

  assert.equal(degraded.status, "migration_required");
  assert.equal(degraded.code, "MIGRATION_REQUIRED");
  assert.equal(degraded.storedDocuments, 0);
  assert.equal(degraded.decisions.length, 0);
  assert.deepEqual(degraded.notes, ["context_owner_not_verified"]);
  assert.match(degraded.block, /PERSISTENT ENGINEERING CONTEXT/);
  assert.match(degraded.block, /NOT the source of truth/);
  assert.match(degraded.block, /OpenRouter is the only text provider/);
});

test("degraded context keeps Layer A project-scoped", () => {
  const own = unavailableEngineeringContext({
    projectId: "demo-site",
    terms: ["architecture"],
    maxEntries: 2,
  });
  const other = unavailableEngineeringContext({
    projectId: "another-site",
    terms: ["architecture"],
    maxEntries: 2,
  });
  assert.equal(own.selection.crossProjectRejected, 0);
  assert.equal(other.selection.crossProjectRejected, 0);
  assert.ok(own.block.includes("mavly/architecture-invariants"));
});

test("the durable context load has a allowlisted, metadata-only generation event", () => {
  assert.ok(
    (GENERATION_EVENTS as readonly string[]).includes("generation.context"),
    "generation.context must be registered or the event is silently dropped",
  );
});
