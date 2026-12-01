import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * ═══ MIGRATION 99 — DISPATCH-STATE PERSISTENCE ══════════════════════════════
 *
 * Static invariants only. There is no database in this suite, so nothing here
 * executes SQL, applies a migration or touches a row. These tests pin the
 * contract the migration must satisfy and the defect it must not reintroduce.
 */

const MIGRATION = readFileSync(
  new URL("../supabase/migrations/99_provider_dispatch_state_persistence.sql", import.meta.url),
  "utf8",
);

const MIGRATION_86 = readFileSync(
  new URL(
    "../supabase/migrations/86_canonical_engineering_model_request_usage.sql",
    import.meta.url,
  ),
  "utf8",
);

const MIGRATION_32 = readFileSync(
  new URL("../supabase/migrations/32_credit_reliability_hardening.sql", import.meta.url),
  "utf8",
);

const CALLER = readFileSync(
  new URL("../src/lib/mavly/provider-usage.ts", import.meta.url),
  "utf8",
);

/** The function body between `create or replace` and its closing `$$;`. */
function functionBody(source: string): string {
  const start = source.indexOf(
    "create or replace function public.record_openrouter_request_usage(",
  );
  assert.notEqual(start, -1, "the RPC must be defined");
  const end = source.indexOf("\n$$;\n", start);
  assert.notEqual(end, -1, "the RPC body must be dollar-quoted");
  return source.slice(start, end);
}

const BODY = functionBody(MIGRATION);

/** The executable SQL, with `--` comments removed, so assertions test code. */
function withoutComments(sql: string): string {
  return sql
    .split("\n")
    .map((line) => {
      const at = line.indexOf("--");
      return at === -1 ? line : line.slice(0, at);
    })
    .join("\n");
}

const CODE = withoutComments(BODY);

test("migration 99 stores the caller's dispatch state, never the literal", () => {
  /**
   * ⚠️ THE DEFECT. Migration 86 wrote `'dispatchState', 'completed'` in both the
   * insert and the update path. `completed` is migration 32's LIFECYCLE value,
   * not a dispatch state.
   */
  assert.doesNotMatch(CODE, /'dispatchState',\s*'completed'/);
  assert.doesNotMatch(CODE, /'dispatchState',\s*'dispatched'/);
  assert.match(CODE, /'dispatchState', v_dispatch_state,/);
});

test("the insert path and the update path agree", () => {
  /** One literal in either path is enough to corrupt the contract. */
  const insert = BODY.slice(BODY.indexOf("jsonb_build_object("), BODY.indexOf("on conflict"));
  const update = BODY.slice(BODY.indexOf("on conflict"));
  assert.match(insert, /'dispatchState', v_dispatch_state,/);
  assert.match(insert, /'usageState', v_usage_state,/);
  assert.match(
    update,
    /'dispatchState', coalesce\(to_jsonb\(v_dispatch_state\), a\.metadata -> 'dispatchState'\)/,
  );
  assert.match(
    update,
    /'usageState', coalesce\(to_jsonb\(v_usage_state\), a\.metadata -> 'usageState'\)/,
  );
});

test("an omitted state never clears what the row already recorded", () => {
  /**
   * A repeat callback that omits the state must keep the stored evidence. The
   * update path coalesces onto the existing metadata key rather than writing
   * NULL, and the return reports the persisted value rather than the request.
   */
  assert.match(BODY, /coalesce\(to_jsonb\(v_dispatch_state\), a\.metadata -> 'dispatchState'\)/);
  assert.match(
    BODY,
    /'dispatchState', coalesce\(v_dispatch_state, v_existing\.metadata ->> 'dispatchState'\)/,
  );
});

test("dispatch state and usage state stay separate keys", () => {
  /**
   * ⚠️ THEY ARE DIFFERENT FACTS. `dispatched` + `usage_unknown` is a real,
   * common combination: the request was sent and nothing came back. Collapsing
   * them is the class of error this migration exists to end.
   */
  assert.match(BODY, /'dispatchState', v_dispatch_state,/);
  assert.match(BODY, /'usageState', v_usage_state,/);
  assert.notEqual(
    BODY.indexOf("'dispatchState', v_dispatch_state,"),
    BODY.indexOf("'usageState', v_usage_state,"),
  );
});

test("the dispatch vocabulary is validated, not coerced", () => {
  assert.match(
    BODY,
    /v_dispatch_state not in \('dispatched', 'not_dispatched', 'unknown'\)/,
  );
  assert.match(BODY, /raise exception 'INVALID_DISPATCH_STATE' using errcode = '22023'/);
  /** No default, no inference from a status or a token count. */
  assert.doesNotMatch(BODY, /coalesce\(p_dispatch_state[^)]*'dispatched'/);
  assert.doesNotMatch(BODY, /coalesce\(p_dispatch_state[^)]*'completed'/);
});

test("the usage vocabulary is validated and dropped rather than raised", () => {
  /** Advisory telemetry must never cost the usage row. */
  assert.match(BODY, /'not_dispatched', 'usage_reported', 'usage_unknown', 'failed_without_usage'/);
  assert.match(BODY, /v_usage_state := null;/);
  assert.doesNotMatch(BODY, /raise exception 'INVALID_USAGE_STATE'/);
});

test("both new parameters are optional and appended last", () => {
  /**
   * ⚠️ APPENDED, NOT INSERTED. Every existing positional argument keeps its
   * position, so a caller that does not send the new ones behaves as before.
   */
  const signature = BODY.slice(0, BODY.indexOf(")\nreturns"));
  const params = signature
    .slice(signature.indexOf("(") + 1)
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  assert.equal(params.length, 34);
  assert.equal(params[32], "p_dispatch_state text default null");
  assert.equal(params[33], "p_usage_state text default null");
  /** The original 32 keep their exact order. */
  assert.equal(params[0], "p_attempt_id uuid");
  assert.equal(params[31], "p_uncertain boolean");
});

test("security properties and grants are preserved", () => {
  assert.match(BODY, /security definer/);
  assert.match(BODY, /set search_path = public, pg_temp/);
  /** The service-role gate is unchanged. */
  assert.match(BODY, /if auth\.role\(\) is distinct from 'service_role' then/);
  assert.match(BODY, /raise exception 'FORBIDDEN' using errcode = '42501'/);
  /** Ownership is still re-checked in the body, not trusted from the caller. */
  assert.match(BODY, /from public\.projects p/);
  assert.match(BODY, /from public\.project_runs r/);
  /** Grants: service_role only. */
  assert.match(MIGRATION, /\) from public, anon, authenticated;/);
  assert.match(MIGRATION, /\) to service_role;/);
  assert.doesNotMatch(MIGRATION, /grant execute[^;]*to (anon|authenticated)/);
});

test("the migration retires the superseded 32-argument signature", () => {
  /**
   * Postgres cannot add a parameter through CREATE OR REPLACE (42P13), so the old
   * signature is dropped first. Both signatures must be spelled identically or
   * the drop silently matches nothing.
   */
  const drop = MIGRATION.slice(
    MIGRATION.indexOf("drop function if exists public.record_openrouter_request_usage("),
    MIGRATION.indexOf("-- ── 2."),
  );
  assert.match(drop, /drop function if exists public\.record_openrouter_request_usage\(/);
  const types = drop.slice(drop.indexOf("(") + 1, drop.indexOf(")"));
  const list = types.split(",").map((entry) => entry.trim()).filter(Boolean);
  assert.equal(list.length, 32, "the retired signature has 32 parameters");
  assert.equal(list[list.length - 1], "boolean");
  assert.equal(list[0], "uuid");
});

test("the migration is narrow: one function, no table or data change", () => {
  assert.equal(
    (MIGRATION.match(/create or replace function/g) ?? []).length,
    1,
    "exactly one function is replaced",
  );
  assert.equal((MIGRATION.match(/drop function if exists/g) ?? []).length, 1);
  /** No destructive or rewriting operation. */
  assert.doesNotMatch(MIGRATION, /^\s*(alter table|create table|drop table|truncate)\b/im);
  assert.doesNotMatch(MIGRATION, /^\s*delete from\b/im);
  assert.doesNotMatch(MIGRATION, /^\s*update public\.ai_usage_attempts\b/im);
  /** No backfill: a historical 'completed' cannot be told from a lifecycle one. */
  assert.doesNotMatch(MIGRATION, /set\s+metadata\s*=/i);
});

test("migration 86 is left untouched", () => {
  /** It is applied and immutable; the function is superseded, not rewritten. */
  assert.match(MIGRATION_86, /'dispatchState', 'completed',/);
  assert.doesNotMatch(MIGRATION_86, /p_dispatch_state/);
  assert.doesNotMatch(MIGRATION_86, /Migration 99/);
});

test("the migration restores migration 32's idempotency guard rather than changing it", () => {
  /**
   * ⚠️ THE CONSEQUENCE NOBODY NOTICED. `complete_ai_provider_attempt` refuses to
   * write unless the row is still `dispatching`. Migration 86's literal
   * 'completed' satisfied that check as "not dispatching", so every complete call
   * returned `existing` and dropped its reported cost and tokens.
   */
  assert.match(
    MIGRATION_32,
    /if v_row\.metadata ->> 'dispatchState' is distinct from 'dispatching' then/,
  );
  assert.match(MIGRATION_32, /return jsonb_build_object\('status', 'existing'\)/);
  assert.match(MIGRATION_32, /'dispatchState', 'result_received',/);
  /**
   * Migration 99 must not touch either function. The header names them in prose,
   * so the assertion is scoped to the function body — that is what is executed.
   */
  assert.doesNotMatch(CODE, /complete_ai_provider_attempt/);
  assert.doesNotMatch(CODE, /begin_ai_provider_attempt/);
});

test("usage accounting is untouched by the migration", () => {
  /** Reported usage is still never overwritten by an estimate. */
  assert.match(BODY, /prompt_tokens = coalesce\(excluded\.prompt_tokens, a\.prompt_tokens\)/);
  assert.match(BODY, /actual_cost_usd = coalesce\(excluded\.actual_cost_usd, a\.actual_cost_usd\)/);
  assert.match(BODY, /when excluded\.actual_cost_usd is not null then false/);
  /** The upsert key is unchanged, so no duplicate row can be created. */
  assert.match(BODY, /on conflict \(attempt_key\) do update/);
  assert.match(BODY, /v_key text := 'provider:' \|\| p_attempt_id::text;/);
});

test("the caller sends the same vocabulary the database stores", () => {
  /**
   * ⚠️ NO SPELLING DRIFT. The TypeScript union and the SQL allowlist must be the
   * same three words, or a valid state is refused at the boundary.
   */
  assert.match(CALLER, /p_dispatch_state: providerRequestDispatchState\(attempt\)/);
  assert.match(CALLER, /p_usage_state: providerRequestUsageState\(attempt\)/);

  const agent = readFileSync(new URL("../src/lib/ai/agent.ts", import.meta.url), "utf8");
  const union = agent.slice(
    agent.indexOf("export type ProviderRequestDispatchState ="),
    agent.indexOf(";", agent.indexOf("export type ProviderRequestDispatchState =")),
  );
  for (const state of ["dispatched", "not_dispatched", "unknown"]) {
    assert.match(union, new RegExp(`"${state}"`), state);
    assert.match(BODY, new RegExp(`'${state}'`), state);
  }

  const usageUnion = CALLER.slice(
    CALLER.indexOf("export type ProviderUsageState ="),
    CALLER.indexOf(";", CALLER.indexOf("export type ProviderUsageState =")),
  );
  for (const state of [
    "not_dispatched",
    "usage_reported",
    "usage_unknown",
    "failed_without_usage",
  ]) {
    assert.match(usageUnion, new RegExp(`"${state}"`), state);
    assert.match(BODY, new RegExp(`'${state}'`), state);
  }
});

test("a refused attempt is still never written by the caller", () => {
  /**
   * The application deliberately skips the RPC for `not_dispatched`. The database
   * can store that state for completeness, but the caller must not create a usage
   * row for a request that never happened.
   */
  const guard = CALLER.indexOf('providerRequestDispatchState(attempt) === "not_dispatched"');
  const rpc = CALLER.indexOf('client.rpc("record_openrouter_request_usage"');
  assert.notEqual(guard, -1);
  assert.notEqual(rpc, -1);
  assert.ok(guard < rpc, "the refusal guard must precede the write");
});

/**
 * ═══ DATABASE-SHAPED MODEL OF THE UPSERT ════════════════════════════════════
 *
 * The fake below mirrors migration 99's `record_openrouter_request_usage`
 * semantics: one row per `attempt_key`, a metadata merge that never clears a key
 * the caller omitted, `coalesce` on every reported value, and the same
 * uncertainty rule. It deliberately does NOT model the migration-86 behaviour,
 * because that literal is the defect being removed. The SQL itself is pinned
 * statically above; no database, worker or provider is started here.
 */

type DispatchState = "dispatched" | "not_dispatched" | "unknown";
type UsageState = "not_dispatched" | "usage_reported" | "usage_unknown" | "failed_without_usage";

interface RpcInput {
  attemptId: string;
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  actualCostUsd?: number | null;
  status?: number | null;
  errorCode?: string | null;
  uncertain?: boolean | null;
  dispatchState?: DispatchState | null;
  usageState?: UsageState | null;
}

interface UsageRow {
  attemptKey: string;
  promptTokens: number | null;
  completionTokens: number | null;
  totalTokens: number | null;
  actualCostUsd: number | null;
  uncertain: boolean;
  metadata: Record<string, unknown>;
}

const DISPATCH_VOCABULARY: readonly string[] = ["dispatched", "not_dispatched", "unknown"];
const USAGE_VOCABULARY: readonly string[] = [
  "not_dispatched",
  "usage_reported",
  "usage_unknown",
  "failed_without_usage",
];

/** Mirrors the two validation blocks at the top of the function body. */
function validate(input: RpcInput): { dispatch: string | null; usage: string | null } {
  const dispatch = (input.dispatchState ?? "").trim() || null;
  if (dispatch !== null && !DISPATCH_VOCABULARY.includes(dispatch)) {
    throw new Error("INVALID_DISPATCH_STATE");
  }
  const raw = (input.usageState ?? "").trim() || null;
  const usage = raw !== null && USAGE_VOCABULARY.includes(raw) ? raw : null;
  return { dispatch, usage };
}

class FakeUsageTable {
  readonly rows = new Map<string, UsageRow>();

  call(input: RpcInput): Record<string, unknown> {
    const { dispatch, usage } = validate(input);
    const key = `provider:${input.attemptId}`;
    const existing = this.rows.get(key) ?? null;

    const prompt = input.promptTokens ?? null;
    const completion = input.completionTokens ?? null;
    const total = input.totalTokens ?? null;
    const cost = input.actualCostUsd ?? null;
    const uncertain = Boolean(input.uncertain);

    if (existing === null) {
      /** Insert path: the caller's evidence, never a literal. */
      const metadata: Record<string, unknown> = {
        providerAttemptId: input.attemptId,
        dispatchState: dispatch,
        usageState: usage,
        status: input.status ?? null,
        errorCode: input.errorCode ?? null,
      };
      this.rows.set(key, {
        attemptKey: key,
        promptTokens: prompt,
        completionTokens: completion,
        totalTokens: total,
        actualCostUsd: cost,
        uncertain,
        metadata,
      });
      return {
        status: "recorded",
        attemptId: input.attemptId,
        costKnown: cost !== null,
        dispatchState: dispatch,
        usageState: usage,
      };
    }

    /** Update path: merge, never replace; absent means "keep what is stored". */
    existing.promptTokens = prompt ?? existing.promptTokens;
    existing.completionTokens = completion ?? existing.completionTokens;
    existing.totalTokens = total ?? existing.totalTokens;
    existing.actualCostUsd = cost ?? existing.actualCostUsd;
    existing.uncertain = cost !== null ? false : existing.uncertain || uncertain;
    existing.metadata = {
      ...existing.metadata,
      providerAttemptId: input.attemptId,
      dispatchState: dispatch ?? existing.metadata.dispatchState,
      usageState: usage ?? existing.metadata.usageState,
      status: input.status ?? existing.metadata.status,
      errorCode: input.errorCode ?? existing.metadata.errorCode,
    };
    return {
      status: "updated",
      attemptId: input.attemptId,
      costKnown: existing.actualCostUsd !== null,
      dispatchState: dispatch ?? (existing.metadata.dispatchState as string | null),
      usageState: usage ?? (existing.metadata.usageState as string | null),
    };
  }

  row(attemptId: string): UsageRow | undefined {
    return this.rows.get(`provider:${attemptId}`);
  }
}

test("insert: every dispatch state is stored as supplied", () => {
  for (const state of ["dispatched", "not_dispatched", "unknown"] as const) {
    const table = new FakeUsageTable();
    const result = table.call({ attemptId: `a-${state}`, dispatchState: state });
    assert.equal(result.status, "recorded");
    assert.equal(table.row(`a-${state}`)?.metadata.dispatchState, state);
    assert.notEqual(table.row(`a-${state}`)?.metadata.dispatchState, "completed");
  }
});

test("insert: an absent dispatch state is stored as absent, never as dispatched", () => {
  /**
   * ⚠️ THE SAFEST BACKWARD-COMPATIBLE BEHAVIOUR IS NULL. A caller that does not
   * send the field has not proven the request was sent, so the row must not
   * claim it was.
   */
  const table = new FakeUsageTable();
  const result = table.call({ attemptId: "a-absent", promptTokens: 10, completionTokens: 5 });
  assert.equal(result.status, "recorded");
  assert.equal(table.row("a-absent")?.metadata.dispatchState, null);
  assert.notEqual(table.row("a-absent")?.metadata.dispatchState, "dispatched");
  assert.notEqual(table.row("a-absent")?.metadata.dispatchState, "completed");
});

test("update: a dispatched attempt keeps its state when usage arrives", () => {
  const table = new FakeUsageTable();
  table.call({ attemptId: "a1", dispatchState: "dispatched", usageState: "usage_unknown" });
  const result = table.call({
    attemptId: "a1",
    dispatchState: "dispatched",
    usageState: "usage_reported",
    promptTokens: 1_200,
    completionTokens: 800,
    totalTokens: 2_000,
    actualCostUsd: 0.0042,
    status: 200,
  });
  assert.equal(result.status, "updated");
  assert.equal(table.row("a1")?.metadata.dispatchState, "dispatched");
  assert.equal(table.row("a1")?.metadata.usageState, "usage_reported");
  assert.equal(table.row("a1")?.promptTokens, 1_200);
  assert.equal(table.row("a1")?.actualCostUsd, 0.0042);
});

test("update: a dispatched attempt that timed out is not stored as completed", () => {
  /**
   * ⚠️ THE ORIGINAL DEFECT, EXACTLY. The request left Mavly and nothing came
   * back. Migration 86 wrote 'completed' here, which is why a timeout looked
   * like a finished call.
   */
  const table = new FakeUsageTable();
  table.call({ attemptId: "a2", dispatchState: "dispatched", usageState: "usage_unknown" });
  table.call({
    attemptId: "a2",
    dispatchState: "dispatched",
    usageState: "failed_without_usage",
    status: null,
    errorCode: "TIMEOUT",
    uncertain: true,
  });
  const row = table.row("a2");
  assert.equal(row?.metadata.dispatchState, "dispatched");
  assert.equal(row?.metadata.usageState, "failed_without_usage");
  assert.notEqual(row?.metadata.dispatchState, "completed");
  /** Unknown usage stays unknown: no tokens, no cost, and still uncertain. */
  assert.equal(row?.promptTokens, null);
  assert.equal(row?.actualCostUsd, null);
  assert.equal(row?.uncertain, true);
});

test("update: unrelated metadata survives a partial callback", () => {
  const table = new FakeUsageTable();
  table.call({
    attemptId: "a3",
    dispatchState: "dispatched",
    usageState: "usage_reported",
    promptTokens: 100,
    completionTokens: 50,
    actualCostUsd: 0.001,
  });
  const before = { ...(table.row("a3")?.metadata ?? {}) };
  table.call({ attemptId: "a3", errorCode: "RATE_LIMIT", status: 429 });
  const after = table.row("a3")?.metadata;
  /** Keys the second call did not carry are untouched. */
  assert.equal(after?.dispatchState, before.dispatchState);
  assert.equal(after?.usageState, before.usageState);
  assert.equal(after?.providerAttemptId, before.providerAttemptId);
  /** Reported usage is not erased by a callback that omitted it. */
  assert.equal(table.row("a3")?.promptTokens, 100);
  assert.equal(table.row("a3")?.actualCostUsd, 0.001);
  /** The new evidence lands. */
  assert.equal(after?.errorCode, "RATE_LIMIT");
});

test("update: an omitted dispatch state never clears the stored one", () => {
  const table = new FakeUsageTable();
  table.call({ attemptId: "a4", dispatchState: "unknown", usageState: "usage_unknown" });
  const result = table.call({ attemptId: "a4", promptTokens: 7 });
  assert.equal(table.row("a4")?.metadata.dispatchState, "unknown");
  /** The return reports the persisted truth, not the request. */
  assert.equal(result.dispatchState, "unknown");
});

test("repeat callbacks are idempotent and never duplicate a row", () => {
  const table = new FakeUsageTable();
  const first = table.call({ attemptId: "a5", dispatchState: "dispatched", promptTokens: 10 });
  const second = table.call({ attemptId: "a5", dispatchState: "dispatched", promptTokens: 10 });
  const third = table.call({ attemptId: "a5", dispatchState: "dispatched", promptTokens: 10 });
  assert.equal(first.status, "recorded");
  assert.equal(second.status, "updated");
  assert.equal(third.status, "updated");
  assert.equal(table.rows.size, 1, "one attempt id is one row");
  assert.equal(table.row("a5")?.promptTokens, 10);
});

test("a known cost is never downgraded to unknown by a later silent callback", () => {
  const table = new FakeUsageTable();
  table.call({ attemptId: "a6", dispatchState: "dispatched", actualCostUsd: 0.02 });
  const result = table.call({ attemptId: "a6", dispatchState: "dispatched" });
  assert.equal(table.row("a6")?.actualCostUsd, 0.02);
  assert.equal(result.costKnown, true);
});

test("dispatch state and usage state combine independently", () => {
  /** ⚠️ These are different facts. Each pairing must survive a round trip. */
  const pairs: ReadonlyArray<readonly [DispatchState, UsageState]> = [
    ["dispatched", "usage_reported"],
    ["dispatched", "usage_unknown"],
    ["dispatched", "failed_without_usage"],
    ["not_dispatched", "not_dispatched"],
    ["unknown", "usage_unknown"],
  ];
  for (const [dispatchState, usageState] of pairs) {
    const table = new FakeUsageTable();
    table.call({ attemptId: `p-${dispatchState}-${usageState}`, dispatchState, usageState });
    const row = table.row(`p-${dispatchState}-${usageState}`);
    assert.equal(row?.metadata.dispatchState, dispatchState);
    assert.equal(row?.metadata.usageState, usageState);
  }
});

test("an unrecognised dispatch state is refused; an unrecognised usage state is dropped", () => {
  const table = new FakeUsageTable();
  assert.throws(
    () =>
      table.call({
        attemptId: "a7",
        dispatchState: "completed" as unknown as DispatchState,
      }),
    /INVALID_DISPATCH_STATE/,
  );
  assert.equal(table.rows.size, 0, "a refused call writes nothing");
  /** Advisory telemetry never costs the row. */
  const result = table.call({
    attemptId: "a8",
    dispatchState: "dispatched",
    usageState: "bogus" as unknown as UsageState,
  });
  assert.equal(result.status, "recorded");
  assert.equal(table.row("a8")?.metadata.usageState, null);
  assert.equal(table.row("a8")?.metadata.dispatchState, "dispatched");
});
