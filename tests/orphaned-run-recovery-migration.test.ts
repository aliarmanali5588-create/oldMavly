import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  new URL("../supabase/migrations/70_orphaned_queued_run_recovery.sql", import.meta.url),
  "utf8",
);

/**
 * Static invariants for migration 70. These are text assertions, not a database
 * test: they catch an accidental removal of the guards that make orphan recovery
 * safe, without pretending the migration was applied.
 */

test("the recovery function exists with the expected signature", () => {
  assert.match(
    sql,
    /create or replace function public\.recover_orphaned_queued_runs\(\s*p_limit integer default 10,\s*p_stale_seconds integer default 900\s*\)/i,
  );
});

test("it is service-role only", () => {
  assert.match(sql, /security definer/i);
  assert.match(sql, /set search_path = public, pg_temp/i);
  assert.match(
    sql,
    /if auth\.role\(\) is distinct from 'service_role' then\s*raise exception 'FORBIDDEN' using errcode = '42501';/i,
  );
  for (const role of ["public", "anon", "authenticated"]) {
    assert.match(
      sql,
      new RegExp(`revoke all on function public\\.recover_orphaned_queued_runs\\(integer, integer\\) from ${role};`, "i"),
      `must revoke from ${role}`,
    );
  }
  assert.match(
    sql,
    /grant execute on function public\.recover_orphaned_queued_runs\(integer, integer\) to service_role;/i,
  );
});

test("it only ever considers unleased, unclaimed, queued worker runs", () => {
  assert.match(sql, /r\.stage = 'queued'/i);
  assert.match(sql, /r\.dispatch_mode = 'worker'/i);
  assert.match(sql, /r\.lease_token is null/i);
  assert.match(sql, /r\.lease_expires_at is null/i);
  assert.match(sql, /r\.claimed_at is null/i);
  assert.match(sql, /r\.finished_at is null/i);
});

test("it never touches a scheduled retry or a cancelled run", () => {
  assert.match(sql, /r\.next_attempt_at is null or r\.next_attempt_at <= now\(\)/i);
  assert.match(sql, /r\.cancellation_requested_at is null/i);
});

test("it re-checks ownership under the row lock before writing", () => {
  // The scan uses SKIP LOCKED; the guard below it is what makes a concurrent
  // claim impossible to mis-handle.
  assert.match(sql, /for update skip locked/i);
  assert.match(
    sql,
    /if v_run\.lease_token is not null\s*or v_run\.claimed_at is not null\s*or v_run\.stage is distinct from 'queued'\s*or v_run\.finished_at is not null then\s*continue;/i,
  );
});

test("it produces the terminal state the owner resume path accepts", () => {
  assert.match(sql, /stage = 'interrupted'/i);
  assert.match(sql, /status = 'error'/i);
  assert.match(sql, /finished_at = now\(\)/i);
  assert.match(sql, /error_code = 'RUN_NEVER_CLAIMED'/i);
});

test("it never deletes a run and never settles credits", () => {
  assert.equal(/delete from/i.test(sql), false, "must not delete rows");
  assert.equal(/truncate/i.test(sql), false, "must not truncate");
  assert.equal(/drop table/i.test(sql), false, "must not drop tables");
  // Credits are released by maintain_credit_reservations on its normal sweep.
  // Releasing here would double-release against that sweep.
  assert.equal(/credit_reservations/i.test(sql), false, "must not touch credit reservations");
  assert.equal(/credit_accounts/i.test(sql), false, "must not touch credit accounts");
});

test("the staleness bound is clamped so a healthy worker cannot be interrupted", () => {
  assert.match(sql, /greatest\(300, least\(coalesce\(p_stale_seconds, 900\), 86400\)\)/i);
});

test("it is additive and idempotent", () => {
  assert.match(sql, /^begin;/m);
  assert.match(sql, /^commit;/m);
  assert.match(sql, /create or replace function/i);
  assert.equal(/alter table/i.test(sql), false, "must not alter tables");
  assert.equal(/create table/i.test(sql), false, "must not create tables");
});
