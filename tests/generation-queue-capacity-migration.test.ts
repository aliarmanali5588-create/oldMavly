import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  new URL("../supabase/migrations/63_generation_queue_capacity.sql", import.meta.url),
  "utf8",
);

/**
 * Static invariants for migration 63. These are text assertions, not a database
 * test: they catch an accidental reintroduction of the admission/execution limit
 * conflation without pretending the migration was applied.
 */

test("admission separates backlog limits from execution limits", () => {
  assert.match(sql, /c_user_backlog_limit constant integer := 10/);
  assert.match(sql, /c_global_backlog_limit constant integer := 2000/);
  assert.match(sql, /v_unfinished_user >= c_user_backlog_limit/);
  assert.match(sql, /v_unfinished_global >= c_global_backlog_limit/);
  assert.doesNotMatch(sql, /c_user_limit constant integer := 2/);
});

test("the admission signature and its callers are preserved", () => {
  assert.match(sql, /create or replace function public\.create_generation_job\(/);
  assert.match(sql, /p_dispatch_mode text default 'inline'/);
  assert.match(sql, /grant execute on function public\.create_generation_job\(text, text, text, text, text\) to authenticated/);
});

test("one unfinished run per project and idempotency are unchanged", () => {
  assert.match(sql, /return jsonb_build_object\('status', 'conflict', 'run', to_jsonb\(v_run\)\)/);
  assert.match(sql, /where r\.project_id = p_project_id and r\.idempotency_key = v_key/);
  assert.match(sql, /left\(btrim\(coalesce\(p_idempotency_key, ''\)\), 200\)/);
});

test("the resume trigger guards entry into the backlog, not every stage change", () => {
  assert.match(sql, /if tg_op = 'UPDATE' and old\.finished_at is null then/);
  assert.match(sql, /return new;/);
  assert.match(sql, /RATE_LIMITED_USER/);
  assert.match(sql, /RATE_LIMITED_GLOBAL/);
});

test("claim time is the only place execution concurrency is decided", () => {
  assert.match(sql, /c_user_execution_limit constant integer := 2/);
  assert.match(sql, /c_global_execution_limit constant integer := 8/);
  assert.match(sql, /v_executing_global >= c_global_execution_limit/);
  assert.match(sql, /< c_user_execution_limit/);
  assert.match(sql, /perform pg_advisory_xact_lock\(hashtext\('mavly:claim_generation_job'\)\)/);
});

test("the claim keeps FIFO ordering, skip-locked and its fence", () => {
  assert.match(sql, /order by coalesce\(r\.next_attempt_at, r\.enqueued_at\), r\.id/);
  assert.match(sql, /for update of r skip locked/);
  assert.match(sql, /lease_token = gen_random_uuid\(\)/);
  assert.match(sql, /grant execute on function public\.claim_generation_job\(text, integer, text\[\]\) to service_role/);
});

test("the migration is additive and reports a separate capability marker", () => {
  assert.equal(/drop table/i.test(sql), false);
  assert.equal(/delete from/i.test(sql), false);
  assert.equal(/truncate/i.test(sql), false);
  assert.match(sql, /create or replace function public\.generation_queue_schema_version\(\)/);
  assert.match(sql, /select 63;/);
});
