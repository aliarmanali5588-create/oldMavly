/**
 * ═══ PHASE 1 — SIGNUP CREDITS ════════════════════════════════════════════════
 *
 * Two kinds of coverage, deliberately:
 *
 *   1. REAL BEHAVIOUR — `creditSnapshotForOwner()` is exercised against a fake
 *      Supabase client, so balance visibility, the disabled-enforcement rule and
 *      the "never fabricate a number" rule are tested by executing the production
 *      code path, not by grepping it.
 *   2. DATABASE CONTRACT — migration 85 cannot be executed here (no Postgres, and
 *      AGENTS.md forbids running the suite anyway). The migration is therefore
 *      read as text and its invariants are asserted precisely: one amount, one
 *      key, one trigger, the same ledger, the same lock, the same append-only
 *      rules, no client-callable grant, and a preserved signup notification.
 *
 * ⚠️ NOTHING HERE PROVES THE MIGRATION WAS APPLIED OR THAT A REAL SIGNUP GRANTED
 * CREDITS. That requires owner execution and a live signup, which is reported as
 * "awaiting runtime verification".
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import { creditsConfig } from "../src/lib/credits/config";
import { creditSnapshotForOwner } from "../src/lib/credits/service";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const SIGNUP_SQL = read("supabase/migrations/85_signup_credit_grant.sql");
const FOUNDATION_SQL = read("supabase/migrations/31_credit_foundation.sql");
const NOTIFICATIONS_SQL = read("supabase/migrations/52_admin_notifications_and_reporting.sql");
const PROFILES_SQL = read("supabase/migrations/01_create_user_profiles.sql");
const INDICATOR = read("src/components/workspace/CreditsIndicator.tsx");
const TOPUP = read("src/app/credit-topup/credit-topup-client.tsx");

/** The `$$ … $$` body of one `create or replace function` in a migration. */
function bodyOf(source: string, signature: string): string {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `missing function: ${signature}`);
  const opening = source.indexOf("$$", start);
  assert.notEqual(opening, -1, `missing opening delimiter: ${signature}`);
  const closing = source.indexOf("$$", opening + 2);
  assert.notEqual(closing, -1, `missing closing delimiter: ${signature}`);
  return source.slice(opening + 2, closing);
}

/** The declaration part of a function, from its signature to the body. */
function headerOf(source: string, signature: string): string {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `missing function: ${signature}`);
  return source.slice(start, source.indexOf("$$", start));
}

const GRANT_BODY = bodyOf(
  SIGNUP_SQL,
  "create or replace function public.grant_signup_credits(p_user_id uuid)",
);
const TRIGGER_BODY = bodyOf(SIGNUP_SQL, "create or replace function public.handle_new_user()");
const TRIGGER_52_BODY = bodyOf(NOTIFICATIONS_SQL, "create or replace function public.handle_new_user()");
const BACKFILL_BODY = bodyOf(
  SIGNUP_SQL,
  "create or replace function public.backfill_signup_credits(",
);
const STATUS_BODY = bodyOf(SIGNUP_SQL, "create or replace function public.signup_credit_status()");

function fakeClient(account: { balance?: number; reserved?: number } | null, error: unknown = null) {
  const calls: string[] = [];
  const client = {
    rpc: async (name: string) => {
      calls.push(name);
      if (name === "reconcile_owner_credits") {
        return { data: { settled: 0, released: 0, orphansReleased: 0, usageRows: 0 }, error: null };
      }
      if (name === "get_credit_account") {
        if (error) return { data: null, error };
        const balance = account?.balance ?? 0;
        const reserved = account?.reserved ?? 0;
        return {
          data: { exists: true, balance, reserved, available: balance - reserved },
          error: null,
        };
      }
      return { data: null, error: { message: `unexpected rpc ${name}` } };
    },
  };
  return { client: client as never, calls };
}

const DISABLED = creditsConfig({});
const READY = creditsConfig({
  MAVLY_CREDITS_ENABLED: "1",
  MAVLY_CREDITS_PROJECTS: "my-app",
  MAVLY_CREDITS_GENERATION_COST: "5",
});
const MISCONFIGURED = creditsConfig({ MAVLY_CREDITS_ENABLED: "1" });

// ── Balance visibility (brief items 16–20) ─────────────────────────────────

test("a new user's signup credits are visible while enforcement is disabled", async () => {
  const { client } = fakeClient({ balance: 10 });
  const snapshot = await creditSnapshotForOwner(client, DISABLED);

  assert.equal(snapshot.enabled, false, "enforcement stays off");
  assert.equal(snapshot.balance, 10);
  assert.equal(snapshot.reserved, 0);
  assert.equal(snapshot.available, 10);
  assert.equal(snapshot.generationCost, null, "no price is quoted when enforcement is off");
  assert.equal(snapshot.errorCode, null);
  assert.match(snapshot.problem ?? "", /disabled/i);
});

test("a zero balance is displayed as 0, never as unknown", async () => {
  const { client } = fakeClient({ balance: 0 });
  const snapshot = await creditSnapshotForOwner(client, DISABLED);

  assert.equal(snapshot.balance, 0);
  assert.equal(snapshot.available, 0);
  assert.equal(snapshot.errorCode, null);
});

test("misconfigured enforcement does not hide a valid balance", async () => {
  const { client } = fakeClient({ balance: 10 });
  const snapshot = await creditSnapshotForOwner(client, MISCONFIGURED);

  assert.equal(snapshot.enabled, false, "a half-configured cohort must not charge");
  assert.equal(snapshot.available, 10, "the account is still readable");
  assert.match(snapshot.problem ?? "", /cohort/i);
  assert.equal(snapshot.errorCode, null);
});

test("a failed balance read is unknown, never zero", async () => {
  const { client } = fakeClient(null, {
    message: "function public.get_credit_account() does not exist",
    code: "42883",
  });
  const snapshot = await creditSnapshotForOwner(client, DISABLED);

  assert.equal(snapshot.balance, null);
  assert.equal(snapshot.reserved, null);
  assert.equal(snapshot.available, null);
  assert.equal(snapshot.errorCode, "MIGRATION_REQUIRED");
});

test("an unexpected balance failure fails closed with no invented number", async () => {
  const { client } = fakeClient(null, { message: "connection reset", code: "08006" });
  const snapshot = await creditSnapshotForOwner(client, READY);

  assert.equal(snapshot.balance, null);
  assert.equal(snapshot.available, null);
  assert.equal(snapshot.errorCode, "UNKNOWN");
  assert.equal(snapshot.enabled, false);
});

test("enforcement enabled reports the real balance, holds and the price", async () => {
  const { client } = fakeClient({ balance: 10, reserved: 2 });
  const snapshot = await creditSnapshotForOwner(client, READY);

  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.ready, true);
  assert.equal(snapshot.balance, 10);
  assert.equal(snapshot.reserved, 2);
  assert.equal(snapshot.available, 8, "available = balance - holds");
  assert.equal(snapshot.generationCost, 5);
  assert.equal(snapshot.problem, null);
});

test("the balance read is never skipped just because enforcement is off", async () => {
  const { client, calls } = fakeClient({ balance: 10 });
  await creditSnapshotForOwner(client, DISABLED);

  assert.ok(calls.includes("get_credit_account"));
  assert.ok(calls.includes("reconcile_owner_credits"), "stale holds are repaired first");
});

// ── One amount, one key, one identity ──────────────────────────────────────

test("the signup allowance is exactly 10 and has a single definition", () => {
  assert.equal(
    (SIGNUP_SQL.match(/select 10::bigint/g) ?? []).length,
    1,
    "the amount must not be duplicated across functions",
  );
  assert.ok(GRANT_BODY.includes("public.signup_credit_amount()"));
  assert.ok(STATUS_BODY.includes("public.signup_credit_amount()"));
  assert.ok(BACKFILL_BODY.includes("public.signup_credit_amount()"));
});

test("the idempotency key is deterministic and user-scoped", () => {
  const keyBody = bodyOf(SIGNUP_SQL, "create or replace function public.signup_credit_key(p_user_id uuid)");
  assert.ok(keyBody.includes("'signup:' || p_user_id::text"));
  assert.ok(GRANT_BODY.includes("v_key := public.signup_credit_key(p_user_id);"));
  assert.ok(
    FOUNDATION_SQL.includes("credit_ledger_user_key_unique unique (user_id, idempotency_key)"),
    "the ledger's per-user key uniqueness is what makes the grant exactly-once",
  );
});

// ── The grant reuses the existing engine ──────────────────────────────────

test("the grant writes the existing account and ledger, not a second ledger", () => {
  assert.ok(GRANT_BODY.includes("insert into public.credit_ledger"));
  assert.ok(GRANT_BODY.includes("update public.credit_accounts"));
  assert.equal(
    GRANT_BODY.includes("insert into public.credit_accounts"),
    false,
    "account creation belongs to lock_credit_account()",
  );
  assert.ok(GRANT_BODY.includes("public.lock_credit_account(p_user_id)"));
  assert.equal(
    SIGNUP_SQL.includes("create table"),
    false,
    "this migration must not add a table",
  );
});

test("the grant serializes on the same per-user lock as grant_credits()", () => {
  const lock = "pg_advisory_xact_lock(hashtext('mavly:credit:' || p_user_id::text))";
  assert.ok(GRANT_BODY.includes(lock));
  assert.ok(
    bodyOf(FOUNDATION_SQL, "create or replace function public.grant_credits(").includes(lock),
    "a different lock would let a concurrent grant and signup grant interleave",
  );

  // Lock, then read, then lock the account row: that order is what makes the
  // duplicate check trustworthy.
  const lockAt = GRANT_BODY.indexOf(lock);
  const checkAt = GRANT_BODY.indexOf("select * into v_existing");
  const accountAt = GRANT_BODY.indexOf("public.lock_credit_account(p_user_id)");
  assert.ok(lockAt < checkAt && checkAt < accountAt);
});

test("a repeated allocation is a no-op and a conflicting one raises", () => {
  assert.ok(GRANT_BODY.includes("if found then"));
  assert.ok(GRANT_BODY.includes("'status', 'existing'"));
  assert.ok(GRANT_BODY.includes("v_existing.amount_credits <> v_amount"));
  assert.ok(GRANT_BODY.includes("SIGNUP_CREDIT_INTEGRITY_MISMATCH"));
});

test("no caller can choose the amount or the key", () => {
  assert.ok(SIGNUP_SQL.includes("public.grant_signup_credits(p_user_id uuid)"));
  assert.equal(SIGNUP_SQL.includes("p_amount_credits"), false);
  assert.equal(SIGNUP_SQL.includes("p_idempotency_key"), false);
});

// ── The signup trigger ────────────────────────────────────────────────────

test("the signup trigger is extended, not duplicated", () => {
  assert.ok(PROFILES_SQL.includes("create trigger on_auth_user_created"));
  assert.equal(
    SIGNUP_SQL.includes("create trigger on_auth_user_created"),
    false,
    "a second auth trigger would run the profile/notification work twice",
  );
  assert.equal(SIGNUP_SQL.includes("drop trigger"), false);
  assert.ok(SIGNUP_SQL.includes("revoke all on function public.handle_new_user()"));
});

test("profile and admin notification behaviour from migration 52 is preserved", () => {
  for (const fragment of [
    "insert into public.profiles (id, full_name, avatar_url)",
    "on conflict (id) do update",
    "public.record_admin_notification(",
    "'user_signup',",
    "format('user_signup:%s', new.id)",
    "new.raw_app_meta_data ->> 'provider'",
    "new.raw_user_meta_data ->> 'avatar_url'",
  ]) {
    assert.ok(TRIGGER_BODY.includes(fragment), `lost signup behaviour: ${fragment}`);
  }

  /**
   * ⚠️ BEHAVIOURAL PARITY, NOT JUST PRESENCE. Strip the comment block and the one
   * added statement from the new body and it must be character-for-character the
   * migration-52 body: nothing else was added, reordered or lost.
   */
  const withoutGrant = (body: string) =>
    body
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/perform public\.grant_signup_credits\(new\.id\);/g, "")
      .replace(/\s+/g, " ")
      .trim();
  assert.equal(withoutGrant(TRIGGER_BODY), withoutGrant(TRIGGER_52_BODY));

  const header = headerOf(SIGNUP_SQL, "create or replace function public.handle_new_user()");
  assert.ok(header.includes("security definer"));
  assert.ok(header.includes("set search_path = ''"));
  assert.ok(header.includes("language plpgsql"));
});

test("the grant runs in the signup transaction and cannot be swallowed", () => {
  const grantAt = TRIGGER_BODY.indexOf("perform public.grant_signup_credits(new.id);");
  assert.notEqual(grantAt, -1);
  assert.ok(TRIGGER_BODY.indexOf("insert into public.profiles") < grantAt);
  assert.ok(TRIGGER_BODY.indexOf("record_admin_notification") < grantAt);
  assert.equal(
    TRIGGER_BODY.includes("exception when"),
    false,
    "a swallowed failure would commit a user who appears fully initialized",
  );
  assert.equal(/commit\s*;/i.test(TRIGGER_BODY), false, "the signup transaction is owned by GoTrue");
});

test("the migration refuses to install without the credit foundation", () => {
  const preflight = SIGNUP_SQL.indexOf("to_regclass('public.credit_accounts')");
  assert.notEqual(preflight, -1);
  assert.ok(preflight < SIGNUP_SQL.indexOf("create or replace function public.grant_signup_credits"));
  assert.ok(SIGNUP_SQL.includes("MIGRATION_REQUIRED"));
  assert.ok(SIGNUP_SQL.includes("to_regprocedure('public.lock_credit_account(uuid)')"));
});

test("every provider converges on one unconditional allocation", () => {
  // The allocation is not inside any branch, so email/password, Google and GitHub
  // all take the same path: there is no per-provider grant logic to drift.
  assert.equal(TRIGGER_BODY.split("grant_signup_credits(").length - 1, 1);
  assert.equal(/\bif\b/i.test(TRIGGER_BODY), false, "the grant must not be conditional");

  // No trigger is created or replaced here; the allocation therefore hangs off the
  // auth.users INSERT only. A login, token refresh, email update or OAuth
  // reconnection cannot allocate.
  assert.equal(SIGNUP_SQL.includes("create trigger"), false);
  assert.equal(SIGNUP_SQL.includes("create or replace trigger"), false);
});

test("a failed allocation leaves no partial balance", () => {
  // No handler anywhere in the grant: the statement pair aborts with its
  // transaction, so account and ledger can never disagree.
  assert.equal(GRANT_BODY.includes("exception when"), false);
  assert.ok(GRANT_BODY.indexOf("update public.credit_accounts") < GRANT_BODY.indexOf("insert into public.credit_ledger"));
  assert.ok(GRANT_BODY.includes("'grant'"));
  assert.ok(GRANT_BODY.includes("jsonb_build_object('source', 'signup'"));
});

// ── Backfill and reporting ────────────────────────────────────────────────

test("backfill eligibility is the missing key, never the balance", () => {
  assert.ok(BACKFILL_BODY.includes("not exists ("));
  assert.ok(BACKFILL_BODY.includes("public.signup_credit_key(u.id)"));
  assert.equal(
    BACKFILL_BODY.includes("balance_credits"),
    false,
    "a positive balance (purchase or admin adjustment) must not make a user ineligible",
  );
  assert.equal(
    BACKFILL_BODY.includes("credit_accounts"),
    false,
    "a missing account row proves nothing; the ledger is the authority",
  );
});

test("backfill is bounded, repeatable and reports its own progress", () => {
  assert.ok(BACKFILL_BODY.includes("least(greatest(coalesce(p_limit, 200), 1), 1000)"));
  assert.ok(BACKFILL_BODY.includes("order by u.created_at asc, u.id asc"));
  assert.ok(BACKFILL_BODY.includes("'remaining', v_remaining"));
  assert.ok(BACKFILL_BODY.includes("'dryRun', p_dry_run"));
  assert.ok(BACKFILL_BODY.includes("'alreadyGranted', v_existing"));
});

test("one failed backfill grant cannot poison the batch or leave a partial grant", () => {
  assert.ok(BACKFILL_BODY.includes("exception when others"));
  assert.ok(BACKFILL_BODY.includes("v_failed := v_failed + 1"));
  assert.ok(BACKFILL_BODY.includes("'failures', v_failures"));
  assert.ok(
    BACKFILL_BODY.indexOf("v_result := public.grant_signup_credits(v_candidate);") <
      BACKFILL_BODY.indexOf("exception when others"),
    "the grant is what is guarded, so a subtransaction rollback undoes both writes",
  );
});

test("the reconciliation report counts without exposing identifiers", () => {
  for (const fragment of ["'totalUsers'", "'granted'", "'missing'", "'mismatched'"]) {
    assert.ok(STATUS_BODY.includes(fragment), `report lost ${fragment}`);
  }
  assert.equal(STATUS_BODY.includes("'userId'"), false);
  assert.equal(STATUS_BODY.includes("email"), false);
});

// ── Security (brief items 21–25) ──────────────────────────────────────────

test("no client role may allocate signup credits", () => {
  assert.ok(
    SIGNUP_SQL.includes(
      "revoke all on function public.grant_signup_credits(uuid) from public, anon, authenticated;",
    ),
  );
  assert.equal(
    SIGNUP_SQL.includes("grant execute on function public.grant_signup_credits"),
    false,
    "the trigger reaches it as the owner; no role needs an explicit grant",
  );
  for (const fn of ["signup_credit_status", "backfill_signup_credits"]) {
    assert.equal(
      new RegExp(`grant execute on function public\\.${fn}\\([^)]*\\) to authenticated`).test(SIGNUP_SQL),
      false,
    );
  }
  assert.ok(
    SIGNUP_SQL.includes(
      "grant execute on function public.backfill_signup_credits(integer, boolean) to service_role;",
    ),
  );
});

test("grant_credits() keeps its service-role-only boundary", () => {
  assert.equal(SIGNUP_SQL.includes("grant execute on function public.grant_credits"), false);
  assert.ok(
    bodyOf(FOUNDATION_SQL, "create or replace function public.grant_credits(").includes(
      "if auth.role() is distinct from 'service_role' then",
    ),
  );
});

test("the ledger stays append-only and the grant cannot rewrite history", () => {
  assert.equal(SIGNUP_SQL.includes("update public.credit_ledger"), false);
  assert.equal(SIGNUP_SQL.includes("delete from public.credit_ledger"), false);
  assert.ok(FOUNDATION_SQL.includes("credit_ledger_immutable"));
  assert.ok(FOUNDATION_SQL.includes("CREDIT_LEDGER_APPEND_ONLY"));
});

test("the migration does not touch pricing, admission or the refund path", () => {
  for (const untouched of [
    "credit_project_policies",
    "create_generation_job_with_credits",
    "settle_generation_reservation",
    "release_generation_reservation",
    "refund_generation_reservation",
    "grant_credits(uuid",
  ]) {
    assert.equal(
      SIGNUP_SQL.includes(`create or replace function public.${untouched}`),
      false,
      `must not redefine ${untouched}`,
    );
  }
  assert.equal(SIGNUP_SQL.includes("create policy"), false);
  assert.equal(SIGNUP_SQL.includes("drop policy"), false);
});

// ── The surfaces that displayed the balance ───────────────────────────────

test("the workspace indicator no longer hides a balance behind enforcement", () => {
  assert.equal(INDICATOR.includes("data?.enabled"), false);
  assert.ok(INDICATOR.includes('typeof available === "number"'));
});

test("the top-up page stops claiming credits the ledger has not confirmed", () => {
  assert.equal(TOPUP.includes("Complimentary starter credits active"), false);
  assert.ok(TOPUP.includes("vcaasApi"));
  assert.ok(TOPUP.includes(".credits()"));
  for (const state of ["loading", "unavailable", "known", "anonymous"]) {
    assert.ok(TOPUP.includes(`\"${state}\"`), `missing truthful state: ${state}`);
  }
});
