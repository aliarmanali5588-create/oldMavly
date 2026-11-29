import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  new URL("../supabase/migrations/93_run_recovery_candidates.sql", import.meta.url),
  "utf8",
);

/**
 * ═══ STATIC INVARIANTS FOR MIGRATION 93 ══════════════════════════════════════
 *
 * Text assertions, not a database. They prove the migration is READ-ONLY,
 * service-role only and bounded — the three properties that make it safe to add
 * beside the existing recovery sweeps. They do NOT prove it was applied, and
 * they do not prove it runs.
 */

test("the recovery read is service-role only", () => {
  assert.match(sql, /security definer/);
  assert.match(sql, /if coalesce\(auth\.role\(\), ''\) <> 'service_role' then/);
  assert.match(sql, /raise exception 'FORBIDDEN'/);
  assert.match(sql, /revoke all on function public\.read_recovery_candidates\(integer\) from authenticated/);
  assert.match(sql, /revoke all on function public\.read_recovery_candidates\(integer\) from anon/);
  assert.match(sql, /grant execute on function public\.read_recovery_candidates\(integer\) to service_role/);
});

test("the recovery read performs no state transition", () => {
  // No write statement of any kind may appear in the function body.
  assert.doesNotMatch(sql, /\bupdate\s+public\./i);
  assert.doesNotMatch(sql, /\binsert\s+into\s+public\./i);
  assert.doesNotMatch(sql, /\bdelete\s+from\s+public\./i);
  assert.doesNotMatch(sql, /\btruncate\b/i);
  assert.doesNotMatch(sql, /\balter\s+table\b/i);
  assert.doesNotMatch(sql, /\bdrop\s+/i);
});

test("the recovery read is bounded and terminal-safe", () => {
  assert.match(sql, /greatest\(1, least\(coalesce\(p_limit, 50\), 50\)\)/);
  assert.match(sql, /where r\.finished_at is null/);
  assert.match(sql, /limit v_limit/);
  // The bound is applied to the subquery that feeds the aggregate.
  assert.match(sql, /from public\.project_runs r[\s\S]*limit v_limit/);
});

test("the recovery read returns no prompt, file body or credential", () => {
  for (const forbidden of ["r.prompt", "r.error_message", "generation_manifest", "provider_attempts"]) {
    assert.equal(sql.includes(forbidden), false, forbidden);
  }
  // The lease token is returned as an ownership FACT for classification only.
  assert.match(sql, /r\.lease_token/);
});

test("the migration is additive and creates exactly one function", () => {
  const creates = sql.match(/create or replace function/gi) ?? [];
  assert.equal(creates.length, 1);
  assert.match(sql, /create or replace function public\.read_recovery_candidates/);
  assert.match(sql, /^begin;/m);
  assert.match(sql, /^commit;/m);
});
