import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  VERIFICATION_STARVATION_BOUND_MS,
  planWorkerTurn,
} from "../src/lib/generation/scheduling";
import {
  VERIFICATION_MIN_CLAIM_BUDGET_MS,
  mayDestroySandboxOnFinalize,
  shouldClaimVerification,
} from "../src/lib/sandbox/state";

/**
 * ═══ BOUNDED-FAIR WORKER SCHEDULING ════════════════════════════════════════
 *
 * The policy tests below exercise the real planner. The SQL/source assertions
 * after them are STATIC INVARIANTS only: they prove the guarantees this change
 * must not weaken are still present in the committed SQL and worker code. No
 * database, queue, provider or worker process is started here.
 */

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

const worker = read("../src/lib/generation/worker.ts");
const scheduling = read("../src/lib/generation/scheduling.ts");
const verificationStore = read("../src/lib/sandbox/store.ts");
const tick = read("../src/lib/sandbox/verification.ts");
const api = read("../src/lib/mavly/api.ts");

const m19 = read("../supabase/migrations/19_runtime_verification.sql");
const m63 = read("../supabase/migrations/63_generation_queue_capacity.sql");
const m71 = read("../supabase/migrations/71_railway_worker_identity_and_aws_retirement.sql");

// ── 1. Verification progresses while generation stays queued ───────────────

test("a verification head that waited past the bound gets the tick even with generation work", () => {
  const decision = planWorkerTurn({
    verificationEnabled: true,
    verificationLookupOk: true,
    verificationWaitMs: VERIFICATION_STARVATION_BOUND_MS,
  });
  assert.deepEqual(decision, { turn: "verification", reason: "verification_starvation" });

  const older = planWorkerTurn({
    verificationEnabled: true,
    verificationLookupOk: true,
    verificationWaitMs: VERIFICATION_STARVATION_BOUND_MS * 10,
  });
  assert.equal(older.turn, "verification");
});

test("the bound is exactly the boundary, and one millisecond under it yields", () => {
  assert.equal(VERIFICATION_STARVATION_BOUND_MS, 120_000);
  const atBoundary = planWorkerTurn({
    verificationEnabled: true,
    verificationLookupOk: true,
    verificationWaitMs: VERIFICATION_STARVATION_BOUND_MS,
  });
  const justUnder = planWorkerTurn({
    verificationEnabled: true,
    verificationLookupOk: true,
    verificationWaitMs: VERIFICATION_STARVATION_BOUND_MS - 1,
  });
  assert.equal(atBoundary.turn, "verification");
  assert.equal(justUnder.turn, "generation");
});

// ── 2. Generation keeps its intended share ─────────────────────────────────

test("recently progressing verification never preempts generation", () => {
  for (const wait of [0, 1_000, 30_000, VERIFICATION_STARVATION_BOUND_MS - 1]) {
    assert.deepEqual(
      planWorkerTurn({
        verificationEnabled: true,
        verificationLookupOk: true,
        verificationWaitMs: wait,
      }),
      { turn: "generation", reason: "verification_recent" },
      String(wait),
    );
  }
});

test("an empty, unreadable or disabled verification queue also yields to generation", () => {
  assert.deepEqual(
    planWorkerTurn({ verificationEnabled: true, verificationLookupOk: true, verificationWaitMs: null }),
    { turn: "generation", reason: "no_verification_work" },
  );
  assert.deepEqual(
    planWorkerTurn({ verificationEnabled: true, verificationLookupOk: false, verificationWaitMs: 999_999 }),
    { turn: "generation", reason: "verification_queue_unavailable" },
  );
  assert.deepEqual(
    planWorkerTurn({ verificationEnabled: false, verificationLookupOk: true, verificationWaitMs: 999_999 }),
    { turn: "generation", reason: "verification_disabled" },
  );
});

test("a malformed wait is treated as no evidence, never as starvation", () => {
  for (const wait of [Number.NaN, Number.POSITIVE_INFINITY, -1] as number[]) {
    assert.deepEqual(
      planWorkerTurn({ verificationEnabled: true, verificationLookupOk: true, verificationWaitMs: wait }),
      { turn: "generation", reason: "no_verification_work" },
      String(wait),
    );
  }
});

// ── 3. Fairness is durable, not in-memory ──────────────────────────────────

test("the same durable timestamps always produce the same decision after a restart", () => {
  const input = {
    verificationEnabled: true,
    verificationLookupOk: true,
    verificationWaitMs: 150_000,
  };
  const first = planWorkerTurn(input);
  for (let index = 0; index < 50; index += 1) {
    assert.deepEqual(planWorkerTurn({ ...input }), first);
  }
  // The planner reads no clock, environment, randomness or module state.
  assert.equal(/\bDate\.now\b|new Date\(|Math\.random|process\.env/.test(scheduling), false);
  assert.equal(/new (?:Map|Set|WeakMap)\(/.test(scheduling), false);
});

test("the durable signal is the row's last progress, not its enqueue time", () => {
  /**
   * `updated_at` moves on claim/renew/release/stage-note, so a multi-tick
   * verification yields between turns. `enqueued_at` would stay ancient and
   * would starve generation instead.
   */
  assert.match(verificationStore, /\.order\("updated_at", \{ ascending: true \}\)/);
  assert.match(verificationStore, /select\("project_id,updated_at"\)/);
  assert.match(verificationStore, /\.is\("finished_at", null\)/);
  assert.match(m19, /stage_started_at = now\(\),\s*updated_at = now\(\)/);
});

test("the worker reads the durable head before deciding and logs the decision", () => {
  assert.match(worker, /readVerificationQueueWait\(client, verificationConfig\.cohort\)/);
  assert.match(worker, /const turn = planWorkerTurn\(\{/);
  assert.match(worker, /emitGenerationEvent\("generation\.scheduler\.turn", \{/);
  const decisionAt = worker.indexOf("planWorkerTurn({");
  const claimAt = worker.indexOf("claimWorkerJob(client, {");
  assert.equal(decisionAt > 0 && claimAt > decisionAt, true);
});

// ── 4. One job per tick; no double claim ───────────────────────────────────

test("a working verification turn returns before the generation claim", () => {
  const block = worker.slice(
    worker.indexOf('if (turn.turn === "verification") {'),
    worker.indexOf("const claimStartedAt = Date.now();"),
  );
  assert.match(block, /await runVerificationSafely\(client, config\.workerId\)/);
  assert.match(block, /status: "empty"/);
  assert.match(block, /verification: verificationFirst/);
  assert.match(block, /return \{/);
  // Only real progress keeps generation out of the tick; an empty turn, an
  // unavailable config or a tick error falls through to the generation claim.
  assert.match(block, /verificationFirst\.status === "advanced"/);
  assert.match(block, /verificationFirst\.status === "completed"/);
  assert.match(block, /verificationFirst\.status === "cleanup"/);
  assert.equal(block.includes('verificationFirst.status === "error"'), false);
  assert.equal(block.includes("claimWorkerJob"), false);
});

test("a fall-through generation claim is only allowed when the verification turn was cheap", () => {
  assert.match(worker, /export const VERIFICATION_TURN_FALLTHROUGH_LIMIT_MS = 30_000;/);
  assert.match(
    worker,
    /Date\.now\(\) - verificationTurnStartedAt > VERIFICATION_TURN_FALLTHROUGH_LIMIT_MS/,
  );
  const match = /VERIFICATION_TURN_FALLTHROUGH_LIMIT_MS = ([\d_]+);/.exec(worker);
  assert.notEqual(match, null);
  const limit = Number(match![1].replace(/_/g, ""));
  // Route maxDuration is 300 s and the generation pipeline budgets 240 s.
  assert.equal(limit + 240_000 <= 300_000, true);
});

test("the empty-generation side queue is not asked twice in the same tick", () => {
  assert.match(worker, /\{ skipVerification: turn\.turn === "verification" \}/);
  assert.match(
    worker,
    /const verification = options\.skipVerification\s*\n\s*\? null\s*\n\s*: await runVerificationSafely\(client, workerId\);/,
  );
});

test("both queue claims still use an atomic SKIP LOCKED pick", () => {
  assert.match(m63, /create or replace function public\.claim_generation_job\(/);
  assert.match(m63, /order by coalesce\(r\.next_attempt_at, r\.enqueued_at\), r\.id\s+for update of r skip locked\s+limit 1/);
  assert.match(m19, /create or replace function public\.claim_verification\(/);
  assert.match(m19, /for update skip locked\s+limit 1/);
});

// ── 5. Capacity limits are unchanged and atomic ────────────────────────────

test("execution caps and backlog bounds are untouched", () => {
  assert.match(m63, /c_global_execution_limit constant integer := 8;/);
  assert.match(m63, /c_user_execution_limit constant integer := 2;/);
  assert.match(m63, /c_user_backlog_limit constant integer := 10;/);
  assert.match(m63, /c_global_backlog_limit constant integer := 2000;/);
  // The count-and-claim decision is serialized, so two workers cannot both
  // observe a free slot and overshoot the cap.
  assert.match(m63, /pg_advisory_xact_lock\(hashtext\('mavly:claim_generation_job'\)\)/);
});

test("verification admission and claim caps are unchanged", () => {
  assert.match(m19, /c_project_limit constant integer := 1;/);
  assert.match(m19, /c_user_limit constant integer := 2;/);
  assert.match(m19, /c_global_limit constant integer := 8;/);
  assert.match(m19, /v\.status = 'queued' and v\.attempt < v\.max_attempts/);
});

test("one tenant cannot monopolize execution capacity", () => {
  assert.match(
    m63,
    /busy\.finished_at is null\s+and busy\.stage in \('validating', 'generating', 'retrying'\)\s+\) < c_user_execution_limit/,
  );
  assert.match(m63, /where bp\.user_id = p\.user_id/);
  assert.match(m19, /where v\.user_id = v_user and v\.finished_at is null/);
});

test("the Railway claim boundary is still proof-gated", () => {
  assert.match(m71, /create or replace function public\.claim_generation_job_railway\(/);
  assert.match(m71, /perform mavly_private\.assert_generation_worker_claim\(p_claim_secret, p_worker_id\)/);
  assert.match(m71, /return public\.claim_generation_job\(p_worker_id, p_lease_seconds, p_project_ids\);/);
  assert.match(m71, /revoke all on function public\.claim_generation_job\(text, integer, text\[\]\)/);
});

// ── 6. Recovery, retry exhaustion and cancellation ─────────────────────────

test("expired leases on both queues are recovered, not duplicated", () => {
  assert.match(worker, /recoverExpiredGenerationLeases\(client, 5\)/);
  assert.match(m19, /create or replace function public\.recover_expired_verification_leases\(/);
  assert.match(m19, /v_outcome := 'released'/);
  assert.match(m19, /v_outcome := 'requeued'/);
  // A live build/runtime sandbox is handed to the next tick, never restarted.
  assert.match(m19, /v\.status in \(\s*'preparing', 'installing', 'building',\s*'runtime_starting', 'health_checking'\s*\)\s*and v\.sandbox_id is not null/);
});

test("retry exhaustion reaches a terminal dead letter on both queues", () => {
  assert.match(m63, /JOB_ATTEMPTS_EXHAUSTED/);
  assert.match(m63, /dead_lettered_at = now\(\)/);
  assert.match(m63, /return jsonb_build_object\('status', 'dead_letter', 'reason', 'attempts_exhausted'\)/);
  assert.match(m19, /status = 'infrastructure_error'/);
  assert.match(m19, /status = 'timed_out'/);
});

test("a stale worker cannot complete, repair or clear a newer attempt", () => {
  assert.match(m19, /v_row\.lease_token is null or v_row\.lease_token <> p_lease_token/); // complete_verification
  assert.match(m19, /and v\.lease_token = p_lease_token\s+and v\.finished_at is null/); // note/clear
  assert.match(m19, /where r\.verification_id = p_verification_id\s+and r\.attempt = p_attempt\s+and r\.status = 'requested'/);
  assert.match(api, /status: "cancelled",[\s\S]{0,200}stage: "cancelled"/);
  assert.match(m19, /create or replace function public\.cancel_verification\(/);
});

test("the lost-lease cleanup guard still forbids provider mutation", () => {
  assert.equal(
    mayDestroySandboxOnFinalize({ leaseLost: true, persistedSandboxId: "mavly-verify-abc" }),
    false,
  );
  assert.equal(
    mayDestroySandboxOnFinalize({ leaseLost: false, persistedSandboxId: "mavly-verify-abc" }),
    true,
  );
  assert.match(tick, /mayDestroySandboxOnFinalize\(\{/);
});

// ── 7. The existing verification claim budget is preserved ────────────────

test("the verification minimum claim budget is unchanged and still enforced", () => {
  assert.equal(VERIFICATION_MIN_CLAIM_BUDGET_MS, 90_000);
  assert.equal(shouldClaimVerification(89_999), false);
  assert.equal(shouldClaimVerification(90_000), true);
  assert.match(tick, /if \(!shouldClaimVerification\(remaining\(\)\)\)/);
});
