/**
 * Phase 5A regression coverage for durable agent activity sequencing.
 *
 * The fake below is a database-shaped model of migration 89's RPC contract:
 * one journal per run, one run lock, a lease/attempt guard and truthful
 * inserted/duplicate outcomes. It deliberately does NOT model the old in-memory
 * Map, because that Map is the defect being removed. The SQL itself is also
 * checked statically below; no database, worker or provider is started here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import {
  activityEventId,
  interpretAllocationResult,
  nextSequenceFromHistory,
} from "../src/lib/agent-activity/allocation";
import {
  buildAgentActivityEvent,
  validateAgentActivityEvent,
  type AgentActivityEvent,
} from "../src/lib/agent-activity/contract";

const RUN_A = "11111111-1111-4111-8111-111111111111";
const RUN_B = "22222222-2222-4222-8222-222222222222";
const LEASE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const LEASE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CLAIMED_AT = "2026-01-01T00:00:00.000Z";

interface RunState {
  finishedAt: string | null;
  leaseToken: string | null;
  claimedAt: string | null;
  attemptCount: number;
}

interface RpcInput {
  event: AgentActivityEvent;
  leaseToken?: string | null;
  claimedAt?: string | null;
  jobAttempt?: number | null;
}

type RpcResult =
  | { status: "inserted"; inserted: true; sequence: number; id: string }
  | { status: "duplicate"; inserted: false; sequence: number; id: string }
  | { status: "error"; code: string; message: string };

/** A single-transaction model of `append_agent_activity_event`. */
class DurableActivityDatabase {
  private readonly runs = new Map<string, RunState>();
  private readonly journal = new Map<string, AgentActivityEvent[]>();

  constructor(runIds: string[]) {
    for (const id of runIds) {
      this.runs.set(id, {
        finishedAt: null,
        leaseToken: null,
        claimedAt: CLAIMED_AT,
        attemptCount: 1,
      });
      this.journal.set(id, []);
    }
  }

  state(runId: string): RunState {
    const state = this.runs.get(runId);
    if (!state) throw new Error(`unknown run ${runId}`);
    return state;
  }

  history(runId: string): AgentActivityEvent[] {
    return [...(this.journal.get(runId) ?? [])].sort((a, b) => a.sequence - b.sequence);
  }

  /** A worker restart creates a fresh caller with no in-memory counter. */
  async allocate(input: RpcInput): Promise<RpcResult> {
    // Await a microtask so concurrent callers interleave at the same boundary.
    await Promise.resolve();
    const state = this.state(input.event.runId);
    const history = this.journal.get(input.event.runId)!;

    if (input.leaseToken) {
      if (state.leaseToken !== input.leaseToken) {
        return { status: "error", code: "LEASE_LOST", message: "lease lost" };
      }
    } else if (input.claimedAt) {
      if (state.claimedAt !== input.claimedAt || state.leaseToken !== null) {
        return { status: "error", code: "RUN_SUPERSEDED", message: "superseded" };
      }
    }
    if (input.jobAttempt != null && state.attemptCount !== input.jobAttempt) {
      return { status: "error", code: "ATTEMPT_SUPERSEDED", message: "attempt changed" };
    }

    const existing = history.find((event) => event.id === input.event.id);
    if (existing) {
      const same =
        existing.type === input.event.type &&
        existing.status === input.event.status &&
        existing.messageKey === input.event.messageKey &&
        existing.occurredAt === input.event.occurredAt &&
        JSON.stringify(existing.messageParams ?? {}) === JSON.stringify(input.event.messageParams ?? {});
      return same
        ? { status: "duplicate", inserted: false, sequence: existing.sequence, id: existing.id }
        : { status: "error", code: "SEQUENCE_CONFLICT", message: "different event at sequence" };
    }

    const next = nextSequenceFromHistory(history);
    if (input.event.sequence !== next) {
      return { status: "error", code: "SEQUENCE_STALE", message: "stale sequence" };
    }
    if (state.finishedAt) {
      return { status: "error", code: "RUN_FINISHED", message: "finished" };
    }
    history.push(input.event);
    return { status: "inserted", inserted: true, sequence: next, id: input.event.id };
  }

  recoverLease(runId: string, nextAttempt: number): void {
    const state = this.state(runId);
    state.leaseToken = null;
    state.claimedAt = CLAIMED_AT;
    state.attemptCount = nextAttempt;
  }

  claim(runId: string, token: string, attempt: number): void {
    const state = this.state(runId);
    state.leaseToken = token;
    state.attemptCount = attempt;
  }
}

function event(sequence: number, overrides: Partial<AgentActivityEvent> = {}): AgentActivityEvent {
  return buildAgentActivityEvent({
    runId: RUN_A,
    conversationId: null,
    projectId: "proj_test",
    sequence,
    stepId: null,
    parentStepId: null,
    type: "plan_created",
    stage: "planning",
    status: "completed",
    locale: "en",
    target: "standard_web",
    messageKey: "plan_created",
    messageParams: { count: 3 },
    ...overrides,
  });
}

/** The emitter's proposal step: read durable history, then derive the next id. */
function propose(db: DurableActivityDatabase, runId = RUN_A): AgentActivityEvent {
  return event(nextSequenceFromHistory(db.history(runId)), { runId: runId as AgentActivityEvent["runId"] });
}

async function append(db: DurableActivityDatabase, input: RpcInput): Promise<RpcResult> {
  const result = await db.allocate(input);
  assert.equal(validateAgentActivityEvent(input.event).ok, true);
  return result;
}

test("allocation: first event receives sequence 1 and a matching deterministic id", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  const first = propose(db);
  assert.equal(first.sequence, 1);
  assert.equal(first.id, activityEventId(RUN_A, 1));
  const result = await append(db, { event: first });
  assert.deepEqual(result, { status: "inserted", inserted: true, sequence: 1, id: `${RUN_A}:1` });
});

test("allocation: a resumed run continues after the persisted highest sequence", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  await append(db, { event: propose(db) });
  await append(db, { event: propose(db) });
  const resumed = propose(db); // A fresh process: no in-memory counter exists.
  assert.equal(resumed.sequence, 3);
  assert.equal((await append(db, { event: resumed })).status, "inserted");
  assert.deepEqual(db.history(RUN_A).map((item) => item.sequence), [1, 2, 3]);
});

test("allocation: simulated worker restart never resets the sequence", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  db.claim(RUN_A, LEASE_A, 1);
  for (let i = 0; i < 4; i += 1) {
    const proposed = propose(db);
    const result = await append(db, { event: proposed, leaseToken: LEASE_A, jobAttempt: 1 });
    assert.equal(result.status, "inserted");
  }
  // New worker process, new lease after recovery, no carried counter.
  db.recoverLease(RUN_A, 2);
  db.claim(RUN_A, LEASE_B, 2);
  const afterRestart = propose(db);
  assert.equal(afterRestart.sequence, 5);
  assert.equal(
    (await append(db, { event: afterRestart, leaseToken: LEASE_B, jobAttempt: 2 })).status,
    "inserted",
  );
  assert.deepEqual(db.history(RUN_A).map((item) => item.sequence), [1, 2, 3, 4, 5]);
});

test("allocation: concurrent proposals cannot collide", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  db.claim(RUN_A, LEASE_A, 1);
  // Every caller proposes from the same durable snapshot, as two workers would.
  const proposals = Array.from({ length: 12 }, () => propose(db));
  assert.ok(proposals.every((candidate) => candidate.sequence === 1));
  const results = await Promise.all(
    proposals.map((candidate) => append(db, { event: candidate, leaseToken: LEASE_A, jobAttempt: 1 })),
  );
  assert.equal(results.filter((result) => result.status === "inserted").length, 1);
  assert.equal(
    results.filter((result) => "code" in result && result.code === "SEQUENCE_STALE").length,
    11,
  );
  assert.deepEqual(db.history(RUN_A).map((item) => item.sequence), [1]);
});

test("allocation: a stale proposal is retried at the committed sequence", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  db.claim(RUN_A, LEASE_A, 1);

  // Two producers read the same history; the first commits before the second.
  const first = propose(db);
  const stale = propose(db);
  assert.equal((await append(db, { event: first, leaseToken: LEASE_A, jobAttempt: 1 })).status, "inserted");
  const staleResult = await append(db, { event: stale, leaseToken: LEASE_A, jobAttempt: 1 });
  assert.equal("code" in staleResult && staleResult.code === "SEQUENCE_STALE", true);

  // The emitter rebuilds the same event from a fresh durable read.
  const retried = propose(db);
  assert.equal(retried.sequence, 2);
  assert.equal(retried.type, stale.type);
  assert.equal(retried.messageKey, stale.messageKey);
  assert.equal((await append(db, { event: retried, leaseToken: LEASE_A, jobAttempt: 1 })).status, "inserted");
  assert.deepEqual(db.history(RUN_A).map((item) => item.sequence), [1, 2]);
});

test("allocation: an exact duplicate delivery is acknowledged, not inserted", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  const first = propose(db);
  assert.equal((await append(db, { event: first })).status, "inserted");
  const replay = await append(db, { event: first });
  assert.deepEqual(replay, { status: "duplicate", inserted: false, sequence: 1, id: first.id });
  assert.equal(db.history(RUN_A).length, 1);
});

test("allocation: a conflicting payload at an existing sequence is rejected", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  const first = propose(db);
  await append(db, { event: first });
  const conflict = event(1, { type: "execution_completed", stage: "completion", messageKey: "execution_completed" });
  const result = await append(db, { event: conflict });
  assert.equal(result.status, "error");
  assert.equal("code" in result && result.code === "SEQUENCE_CONFLICT", true);
  assert.equal(db.history(RUN_A).length, 1);
});

test("allocation: failed persistence never reports a successful event", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  db.claim(RUN_A, LEASE_A, 1);
  const stale = event(1);
  const result = await append(db, { event: stale, leaseToken: LEASE_B, jobAttempt: 1 });
  assert.equal(result.status, "error");
  assert.equal("code" in result && result.code === "LEASE_LOST", true);
  assert.equal(db.history(RUN_A).length, 0);
  assert.deepEqual(interpretAllocationResult(result, 1), {
    status: "rejected",
    sequence: null,
    reason: "unexpected_allocation_result",
  });
});

test("allocation: a stale worker cannot publish a false terminal event", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  db.claim(RUN_A, LEASE_A, 1);
  await append(db, { event: propose(db), leaseToken: LEASE_A, jobAttempt: 1 });

  // Lease recovery reassigns the run; the old worker still holds LEASE_A.
  db.recoverLease(RUN_A, 2);
  db.claim(RUN_A, LEASE_B, 2);
  const staleTerminal = event(nextSequenceFromHistory(db.history(RUN_A)), {
    type: "execution_completed",
    stage: "completion",
    status: "completed",
    messageKey: "execution_completed",
  });
  const result = await append(db, { event: staleTerminal, leaseToken: LEASE_A, jobAttempt: 1 });
  assert.equal("code" in result && result.code === "LEASE_LOST", true);
  assert.equal(db.history(RUN_A).some((item) => item.type === "execution_completed"), false);

  // The current worker's terminal event is the one that lands.
  const currentTerminal = event(nextSequenceFromHistory(db.history(RUN_A)), {
    type: "execution_completed",
    stage: "completion",
    status: "completed",
    messageKey: "execution_completed",
  });
  assert.equal(
    (await append(db, { event: currentTerminal, leaseToken: LEASE_B, jobAttempt: 2 })).status,
    "inserted",
  );
});

test("allocation: attempt fencing blocks an older attempt after recovery", async () => {
  const db = new DurableActivityDatabase([RUN_A]);
  db.claim(RUN_A, LEASE_A, 1);
  const result = await append(db, { event: propose(db), leaseToken: LEASE_A, jobAttempt: 0 });
  assert.equal("code" in result && result.code === "ATTEMPT_SUPERSEDED", true);
  assert.equal(db.history(RUN_A).length, 0);
});

test("allocation: history remains ordered and readable after a restart", async () => {
  const db = new DurableActivityDatabase([RUN_A, RUN_B]);
  db.claim(RUN_A, LEASE_A, 1);
  await append(db, { event: propose(db), leaseToken: LEASE_A, jobAttempt: 1 });
  db.recoverLease(RUN_A, 2);
  db.claim(RUN_A, LEASE_B, 2);
  await append(db, { event: propose(db), leaseToken: LEASE_B, jobAttempt: 2 });
  await append(db, { event: propose(db), leaseToken: LEASE_B, jobAttempt: 2 });

  const history = db.history(RUN_A);
  assert.deepEqual(history.map((item) => item.sequence), [1, 2, 3]);
  assert.equal(new Set(history.map((item) => item.id)).size, 3);
  assert.ok(history.every((item) => validateAgentActivityEvent(item).ok));
  assert.deepEqual(db.history(RUN_B), []);
});

test("allocation: result interpretation never upgrades duplicate or malformed to inserted", () => {
  assert.deepEqual(
    interpretAllocationResult({ status: "inserted", inserted: true, sequence: 2 }, 2),
    { status: "inserted", sequence: 2 },
  );
  assert.deepEqual(
    interpretAllocationResult({ status: "duplicate", inserted: false, sequence: 2 }, 2),
    { status: "duplicate", sequence: 2 },
  );
  assert.equal(interpretAllocationResult({ status: "inserted", inserted: false, sequence: 2 }, 2).status, "rejected");
  assert.equal(interpretAllocationResult({ status: "inserted", inserted: true, sequence: 3 }, 2).status, "rejected");
  assert.equal(interpretAllocationResult(null, 2).status, "rejected");
});

test("contract: validation and redaction remain intact after the sequence change", () => {
  const valid = event(1);
  assert.equal(validateAgentActivityEvent(valid).ok, true);
  assert.equal(validateAgentActivityEvent({ ...valid, id: `${RUN_A}:9` }).ok, false);
  assert.equal(validateAgentActivityEvent({ ...valid, sequence: 0 }).ok, false);
  assert.equal(validateAgentActivityEvent({ ...valid, safeDetails: { api_key: "x" } }).ok, false);
  assert.equal(
    validateAgentActivityEvent({ ...valid, safeDetails: { note: "Bearer sk-abcdef123456" } }).ok,
    false,
  );
  assert.throws(() => buildAgentActivityEvent({
    runId: RUN_A,
    conversationId: null,
    projectId: "proj_test",
    sequence: 1,
    stepId: null,
    parentStepId: null,
    type: "plan_created",
    stage: "planning",
    status: "completed",
    locale: "en",
    target: "standard_web",
    messageKey: "plan_created",
    safeDetails: { password: "x" },
  }));
});

test("static: durable allocator replaces the in-memory sequence authority", () => {
  const emitter = readFileSync("src/lib/agent-activity/emitter.ts", "utf8");
  const store = readFileSync("src/lib/agent-activity/store.ts", "utf8");
  const runAgent = readFileSync("src/lib/mavly/run-agent.ts", "utf8");
  const sql = readFileSync("supabase/migrations/89_agent_activity_durable_sequence.sql", "utf8");
  const oldMigration = readFileSync("supabase/migrations/80_agent_activity_events.sql", "utf8");

  assert.equal(/new Map<string, number>|seedActivitySequence|nextActivitySequence|clearActivitySequence/.test(emitter), false);
  assert.match(emitter, /latestActivitySequence/);
  assert.match(emitter, /nextSequenceFromHistory/);
  assert.match(emitter, /SEQUENCE_STALE/);
  assert.match(store, /SEQUENCE_STALE/);
  assert.match(store, /client\.rpc\("append_agent_activity_event"/);
  assert.equal(/upsert\([\s\S]*ignoreDuplicates/.test(store), false);
  assert.match(store, /inserted: outcome\.status === "inserted"/);
  assert.match(store, /duplicate: outcome\.status === "duplicate"/);

  // Every producer context carries the run's fencing guard.
  assert.equal((runAgent.match(/guard: \{/g) ?? []).length >= 3, true);

  // SQL: atomic lock, durable MAX, lease/attempt fences, truthful outcomes,
  // service-role-only execution, and no rewrite of migration 80.
  assert.match(sql, /for update/);
  assert.match(sql, /coalesce\(max\(sequence\), 0\) \+ 1/);
  assert.match(sql, /'LEASE_LOST'/);
  assert.match(sql, /'ATTEMPT_SUPERSEDED'/);
  assert.match(sql, /'SEQUENCE_STALE'/);
  assert.match(sql, /'status', 'duplicate'/);
  assert.match(sql, /coalesce\(auth\.role\(\), ''\) <> 'service_role'/);
  assert.match(sql, /grant execute on function public\.append_agent_activity_event/);
  assert.match(sql, /to service_role/);
  assert.match(sql, /select 89/);
  assert.match(oldMigration, /unique \(run_id, sequence\)/);
  assert.match(oldMigration, /revoke all on public\.agent_activity_events from public, anon, authenticated/);
  assert.match(oldMigration, /alter publication supabase_realtime add table/);
});
