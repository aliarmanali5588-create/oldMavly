/**
 * ═══ NORMAL-GENERATION ADAPTIVE AGENTS — PURE ATTACHMENT CONTRACT TESTS ════════
 *
 * These are static/pure tests only. They do NOT apply migration 94, make a
 * provider call, start a worker, enter a lease or prove that a review produced
 * correct findings. Their status in the roadmap report is NOT RUN.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { buildHandoff } from "../src/lib/intelligence/handoff";
import {
  parseNormalGenerationAgentsConfig,
} from "../src/lib/intelligence/normal-generation-config";
import {
  excludedFromReviewEvidence,
  normalGenerationReuseDecision,
  normalGenerationSignals,
  normalGenerationSubmissionKey,
  normalGenerationTaskSignals,
  normalGenerationWorkerEligible,
  reviewEvidence,
  reworkCompletedPaths,
} from "../src/lib/intelligence/normal-generation-orchestration";
import { planForSignals, workflowAgentRoles } from "../src/lib/intelligence/task-assessment";
import type { RunRow } from "../src/lib/mavly/store";

const migration = readFileSync(
  new URL("../supabase/migrations/94_normal_generation_multi_agent.sql", import.meta.url),
  "utf8",
);

function runRow(overrides: Partial<RunRow> = {}): RunRow {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    project_id: "project-1",
    status: "init",
    model: "deepseek/deepseek-v4.1-flash",
    prompt: "Build a landing page",
    started_at: "2026-01-01T00:00:00.000Z",
    finished_at: null,
    error_message: null,
    stage: "generating",
    heartbeat_at: null,
    claimed_at: "2026-01-01T00:00:01.000Z",
    last_progress_at: null,
    idempotency_key: "request-1",
    attempt_count: 1,
    provider_request_id: null,
    model_used: null,
    finish_reason: null,
    prompt_tokens: 0,
    completion_tokens: 0,
    total_tokens: 0,
    reasoning_tokens: 0,
    retry_after_seconds: null,
    error_code: null,
    provider_attempts: [],
    generation_manifest: null,
    checkpoint_count: 0,
    files_written: 0,
    batch_count: 0,
    lease_token: "22222222-2222-4222-8222-222222222222",
    lease_expires_at: "2099-01-01T00:00:00.000Z",
    job_attempt: 1,
    max_job_attempts: 4,
    next_attempt_at: null,
    enqueued_at: null,
    dispatched_at: null,
    cancellation_requested_at: null,
    dead_lettered_at: null,
    worker_id: "railway-generation-worker",
    trace_id: null,
    job_version: 1,
    last_error_class: null,
    last_error_summary: null,
    reported_cost_usd: null,
    cost_known: false,
    dispatch_mode: "worker",
    ...overrides,
  };
}

/* ── 1. Explicit opt-in ──────────────────────────────────────────────────── */

test("extra normal-generation agents require a flag and explicit project ids", () => {
  const enabled = parseNormalGenerationAgentsConfig({
    MAVLY_NORMAL_GENERATION_AGENTS_ENABLED: "true",
    MAVLY_NORMAL_GENERATION_AGENTS_PROJECTS: "project-1",
  });
  assert.equal(enabled.enabled, true);
  assert.deepEqual(enabled.problems, []);

  const wildcard = parseNormalGenerationAgentsConfig({
    MAVLY_NORMAL_GENERATION_AGENTS_ENABLED: "true",
    MAVLY_NORMAL_GENERATION_AGENTS_PROJECTS: "*",
  });
  assert.equal(wildcard.enabled, false);
  assert.ok(wildcard.problems.includes("explicit_cohort_required"));

  const mixedWildcard = parseNormalGenerationAgentsConfig({
    MAVLY_NORMAL_GENERATION_AGENTS_ENABLED: "true",
    MAVLY_NORMAL_GENERATION_AGENTS_PROJECTS: "*,project-1",
  });
  assert.equal(mixedWildcard.enabled, false);
  assert.ok(mixedWildcard.problems.includes("explicit_cohort_required"));

  const emptyEntry = parseNormalGenerationAgentsConfig({
    MAVLY_NORMAL_GENERATION_AGENTS_ENABLED: "true",
    MAVLY_NORMAL_GENERATION_AGENTS_PROJECTS: "project-1,",
  });
  assert.equal(emptyEntry.enabled, false);
  assert.ok(emptyEntry.problems.includes("explicit_cohort_required"));

  const noCohort = parseNormalGenerationAgentsConfig({
    MAVLY_NORMAL_GENERATION_AGENTS_ENABLED: "true",
    MAVLY_NORMAL_GENERATION_AGENTS_PROJECTS: " , ",
  });
  assert.equal(noCohort.enabled, false);

  const invalidBounds = parseNormalGenerationAgentsConfig({
    MAVLY_NORMAL_GENERATION_AGENTS_ENABLED: "1",
    MAVLY_NORMAL_GENERATION_AGENTS_PROJECTS: "project-1",
    MAVLY_NORMAL_GENERATION_AGENTS_MAX_INVOCATIONS: "99",
    MAVLY_NORMAL_GENERATION_AGENTS_MAX_REWORK_CYCLES: "9",
  });
  assert.equal(invalidBounds.enabled, false);
  assert.deepEqual(invalidBounds.problems, [
    "invalid_max_invocations",
    "invalid_max_rework_cycles",
  ]);
});

/* ── 2. Worker-only attachment ──────────────────────────────────────────── */

test("only the exact live Railway generation lease is review-eligible", () => {
  const lease = runRow().lease_token ?? "";
  assert.equal(normalGenerationWorkerEligible({ run: runRow(), leaseToken: lease }), true);
  assert.equal(normalGenerationWorkerEligible({ run: runRow(), leaseToken: null }), false);
  assert.equal(
    normalGenerationWorkerEligible({
      run: runRow({ dispatch_mode: "inline" }),
      leaseToken: lease,
    }),
    false,
  );
  assert.equal(
    normalGenerationWorkerEligible({
      run: runRow({ worker_id: "some-other-worker" }),
      leaseToken: lease,
    }),
    false,
  );
  assert.equal(
    normalGenerationWorkerEligible({
      run: runRow({ lease_token: "33333333-3333-4333-8333-333333333333" }),
      leaseToken: lease,
    }),
    false,
  );
  assert.equal(
    normalGenerationWorkerEligible({
      run: runRow({ lease_expires_at: "2020-01-01T00:00:00.000Z" }),
      leaseToken: lease,
    }),
    false,
  );
  assert.equal(
    normalGenerationWorkerEligible({
      run: runRow({ cancellation_requested_at: "2026-01-01T00:00:02.000Z" }),
      leaseToken: lease,
    }),
    false,
  );
  assert.equal(
    normalGenerationWorkerEligible({
      run: runRow({ finished_at: "2026-01-01T00:00:02.000Z" }),
      leaseToken: lease,
    }),
    false,
  );
});

/* ── 3. Adaptive selection uses the existing authority ──────────────────── */

test("a trivial low-risk generation plans no extra review agents", () => {
  const signals = normalGenerationSignals("Make the heading blue", [
    { path: "app/page.tsx", content: "export default function Page() { return <h1>Hi</h1>; }" },
    { path: "app/globals.css", content: "h1 { color: blue; }" },
  ]);
  const plan = planForSignals({
    action: "MODIFY_PROJECT",
    ...normalGenerationTaskSignals(signals, 2),
  });
  assert.equal(plan.plan.requiresIndependentReview, false);
  assert.deepEqual(workflowAgentRoles(plan.plan), ["planner", "coder"]);
});

test("security-sensitive work plans the independent reviewers, not a fixed chain", () => {
  const signals = normalGenerationSignals("Add login permissions with RLS", [
    { path: "app/login/page.tsx", content: "form" },
    { path: "app/api/auth/route.ts", content: "session" },
    { path: "lib/auth.ts", content: "role" },
    { path: "lib/session.ts", content: "cookie" },
  ]);
  const plan = planForSignals({
    action: "MODIFY_PROJECT",
    ...normalGenerationTaskSignals(signals, 4),
  });
  assert.equal(plan.plan.requiresIndependentReview, true);
  assert.equal(plan.plan.requiresArchitectBeforeCoding, true);
  const roles = workflowAgentRoles(plan.plan);
  assert.ok(roles.includes("reviewer"));
  assert.ok(roles.includes("tester"));
  assert.equal(plan.plan.stages.find((stage) => stage.id === "verify")?.gate, "reviewer_blocking");
});

test("Tester evidence never promotes proposed tests into executed or passed", () => {
  const handoff = buildHandoff({
    taskId: "task-tester",
    agent: "tester",
    objective: "Validate",
    analysis: "Only source-level test names were visible.",
    testEvidence: {
      proposed: ["checkout retry", "refund sync"],
      added: ["checkout retry"],
      executed: [],
      passed: [],
      notes: ["Mavly did not run tests."],
    },
  });
  assert.deepEqual(handoff.testEvidence?.proposed, ["checkout retry", "refund sync"]);
  assert.deepEqual(handoff.testEvidence?.added, ["checkout retry"]);
  assert.deepEqual(handoff.testEvidence?.executed, []);
  assert.deepEqual(handoff.testEvidence?.passed, []);
  assert.equal(handoff.testEvidence?.executionStatus, "not_executed");
  assert.equal(handoff.testEvidence?.passStatus, "not_passed");

  const unsupportedPass = buildHandoff({
    taskId: "task-tester-pass-claim",
    agent: "tester",
    objective: "Validate",
    analysis: "The model claimed a pass without execution evidence.",
    testEvidence: {
      executed: [],
      passed: ["checkout retry"],
    },
  });
  assert.deepEqual(unsupportedPass.testEvidence?.passed, []);
  assert.equal(unsupportedPass.testEvidence?.passStatus, "not_passed");

  const unsupportedExecution = buildHandoff({
    taskId: "task-tester-execution-claim",
    agent: "tester",
    objective: "Validate",
    analysis: "The model claimed an execution without an added test in source.",
    testEvidence: {
      added: [],
      executed: ["checkout retry"],
      passed: ["checkout retry"],
    },
  });
  assert.deepEqual(unsupportedExecution.testEvidence?.executed, []);
  assert.deepEqual(unsupportedExecution.testEvidence?.passed, []);
  assert.equal(unsupportedExecution.testEvidence?.executionStatus, "not_executed");
  assert.equal(unsupportedExecution.testEvidence?.passStatus, "not_passed");
});

/* ── 4. Durable binding and bounded evidence ────────────────────────────── */

test("a review submission is server-derived and source/sequence bound", () => {
  const input = {
    projectId: "project-1",
    runId: "run-1",
    conversationId: "conversation-1",
    idempotencyKey: "client-request-1",
    sourceHash: "a".repeat(64),
    reviewSequence: 0,
  };
  const key = normalGenerationSubmissionKey(input);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(key, normalGenerationSubmissionKey(input));
  assert.notEqual(
    key,
    normalGenerationSubmissionKey({ ...input, idempotencyKey: "client-request-2" }),
  );
  assert.notEqual(
    key,
    normalGenerationSubmissionKey({ ...input, sourceHash: "b".repeat(64) }),
  );
  assert.notEqual(
    key,
    normalGenerationSubmissionKey({ ...input, reviewSequence: 1 }),
  );
});

test("review evidence excludes secrets, control files and lockfiles", () => {
  for (const path of [
    ".mavly/.agentwork.md",
    ".env.local",
    "src/.env.production",
    "package-lock.json",
    "app/keystore.jks",
  ]) {
    assert.equal(excludedFromReviewEvidence(path), true, path);
  }
  const evidence = reviewEvidence([
    { path: "app/page.tsx", content: "page" },
    { path: ".env.local", content: "secret" },
  ]);
  assert.deepEqual(evidence, [{ path: "app/page.tsx", content: "page" }]);
});

/* ── 5. Migration 94 static contract ────────────────────────────────────── */

test("migration 94 is additive and does not rewrite earlier migrations", () => {
  assert.match(migration, /add column if not exists run_id uuid/);
  assert.match(migration, /add column if not exists conversation_id text/);
  assert.match(migration, /add column if not exists idempotency_key text/);
  assert.match(migration, /add column if not exists test_evidence jsonb/);
  assert.match(migration, /add column if not exists normal_generation_key text/);
  assert.match(migration, /create unique index if not exists agent_review_handoffs_worker_key/);
  assert.match(migration, /create table if not exists public\.agent_review_run_usage/);
  assert.match(migration, /select 94;/);
  assert.doesNotMatch(migration, /drop table|truncate table|alter column/i);
  for (const forbidden of ["credit_ledger", "credit_accounts", "credit_reservations"]) {
    assert.equal(migration.includes(forbidden), false, forbidden);
  }
});

test("migration 94 review usage is real, review-only and unknown-cost safe", () => {
  assert.match(migration, /stage text not null default 'review' check \(stage = 'review'\)/);
  assert.match(
    migration,
    /agent text not null check \(agent in \('architect', 'reviewer', 'tester'\)\)/,
  );
  assert.match(migration, /actual_cost_usd numeric\(20, 9\)/);
  assert.match(
    migration,
    /cost_known and actual_cost_usd is not null and actual_cost_usd >= 0/,
  );
  assert.match(migration, /on conflict \(attempt_id\) do nothing/);
});

test("migration 94 RPCs require the Railway proof and exact live lease", () => {
  assert.match(migration, /mavly_private\.assert_generation_worker_claim/);
  assert.match(migration, /worker_id is distinct from 'railway-generation-worker'/);
  assert.match(migration, /v_run\.lease_token <> p_lease_token/);
  assert.match(migration, /v_run\.lease_expires_at <= now\(\)/);
  assert.match(migration, /v_run\.cancellation_requested_at is not null/);
  assert.match(migration, /submission_key/);
  assert.match(
    migration,
    /unique index if not exists agent_review_tasks_run_submission_key/,
  );
  /** A partial unique index is not a named ON CONFLICT constraint target. */
  assert.match(
    migration,
    /on conflict \(project_id, run_id, submission_key\)\s+where submission_key is not null\s+do nothing/,
  );
  assert.doesNotMatch(migration, /on conflict on constraint agent_review_tasks_run_submission_key/);
  assert.doesNotMatch(
    migration,
    /grant execute on function public\.begin_normal_generation_review[^;]*\)\s+to\s+authenticated\s*;/i,
  );
});

test("migration 94 admits exactly one duplicate delivery to a paid review", () => {
  assert.match(migration, /add column if not exists review_started_at timestamptz/);
  assert.match(migration, /create or replace function public\.claim_normal_generation_review_start/);
  assert.match(migration, /and t\.review_started_at is null/);
  assert.match(migration, /'handoff_count', v_handoff_count/);
  assert.match(migration, /'created', v_created/);
  assert.match(migration, /'verdict', v_verdict/);
  assert.match(migration, /'started', v_started/);
  assert.match(migration, /md5\(p_task_id::text \|\| ':' \|\| p_agent \|\| ':' \|\| p_cycle::text\)/);
  assert.doesNotMatch(migration, /unique index[^;]*agent_review_handoffs_task_agent_cycle/);
  assert.match(migration, /create or replace function public\.get_normal_generation_review_for_run/);
  assert.match(migration, /'submission_key', v_task\.submission_key/);
  assert.match(migration, /'idempotency_key', v_task\.idempotency_key/);
  assert.match(migration, /and b\.source_hash = p_source_hash/);
  assert.match(migration, /where t\.id = p_task_id and t\.status = 'running'\s+and t\.review_started_at is not null/);
  assert.doesNotMatch(
    migration,
    /grant execute on function public\.claim_normal_generation_review_start[^;]*\)\s+to\s+authenticated\s*;/i,
  );
});

/* ── 6. Reuse, cancellation and rework state ─────────────────────────────── */

test("a reused review task only permits completion after a completed verdict", () => {
  const base = {
    taskId: "task-1",
    created: false,
    status: "completed" as const,
    verdict: "completed" as const,
    started: true,
    handoffCount: 2,
  };
  assert.deepEqual(normalGenerationReuseDecision(base), { kind: "skip_completed" });
  assert.deepEqual(normalGenerationReuseDecision({ ...base, created: true }), { kind: "proceed" });
  assert.deepEqual(
    normalGenerationReuseDecision({ ...base, handoffCount: 0 }),
    { kind: "block", reason: "review_already_in_flight" },
  );
  assert.deepEqual(
    normalGenerationReuseDecision({ ...base, started: false }),
    { kind: "block", reason: "review_already_in_flight" },
  );
  assert.deepEqual(
    normalGenerationReuseDecision({ ...base, status: "running", verdict: null }),
    { kind: "block", reason: "review_already_in_flight" },
  );
  assert.deepEqual(
    normalGenerationReuseDecision({ ...base, verdict: "rework_required" }),
    { kind: "block", reason: "review_previously_completed_rework_required" },
  );
  assert.deepEqual(
    normalGenerationReuseDecision({ ...base, status: "failed", verdict: "failed" }),
    { kind: "block", reason: "review_previously_failed_failed" },
  );
});

test("rework targets only manifest files named by finding evidence", () => {
  const paths = ["app/page.tsx", "app/api/route.ts", "app/globals.css"];
  const targeted = reworkCompletedPaths(paths, [
    {
      severity: "high",
      category: "security",
      claim: "Missing authorization",
      requiredCorrection: "Check the session",
      agent: "reviewer",
      evidence: [{ path: "app/api/route.ts" }],
    },
  ]);
  assert.deepEqual(targeted, ["app/page.tsx", "app/globals.css"]);
  assert.deepEqual(reworkCompletedPaths(paths, []), []);
  assert.deepEqual(
    reworkCompletedPaths(paths, [
      {
        severity: "low",
        category: "other",
        claim: "No path",
        requiredCorrection: "Review generally",
        agent: "tester",
        evidence: [],
      },
    ]),
    [],
  );
});
