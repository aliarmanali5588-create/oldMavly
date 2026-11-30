/**
 * ═══ MIGRATION 98 CONTRACT ══════════════════════════════════════════════════
 *
 * Static invariants for `98_mcp_tool_confirmations.sql`. There is no database in
 * this environment, so these assert the properties that a review would otherwise
 * have to eyeball: that the gate is owner-scoped, that consume is atomic, that the
 * argument hash is what binds an approval, and that nothing here can be used to
 * widen an existing control.
 *
 * ⚠️ A PASSING TEST HERE DOES NOT MEAN THE MIGRATION WAS APPLIED. It means the SQL
 * says what it is supposed to say. The migration still has to be run against a real
 * database, and that is reported separately.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const SQL = readFileSync(
  new URL("../supabase/migrations/98_mcp_tool_confirmations.sql", import.meta.url),
  "utf8",
);

/** The SQL with `--` line comments removed, so assertions test code, not prose. */
const CODE = SQL.split("\n")
  .map((line) => {
    const idx = line.indexOf("--");
    return idx >= 0 ? line.slice(0, idx) : line;
  })
  .join("\n");

// ── Shape ───────────────────────────────────────────────────────────────────

test("the migration is wrapped in a transaction", () => {
  assert.match(CODE, /^\s*begin;/m);
  assert.match(CODE, /^\s*commit;/m);
});

test("the migration creates the confirmation table", () => {
  assert.match(CODE, /create table if not exists public\.mcp_tool_confirmations/i);
});

test("the table is bound to actor, project, tool, argument hash, scope and environment", () => {
  for (const column of [
    "user_id",
    "project_id",
    "tool_name",
    "arguments_hash",
    "scope",
    "environment",
  ]) {
    assert.match(
      CODE,
      new RegExp(`\\b${column}\\b`, "i"),
      `the confirmation must be bound to ${column}`,
    );
  }
});

test("the argument hash is constrained to sha256 hex", () => {
  assert.match(CODE, /arguments_hash text not null check \(arguments_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/);
});

test("the tool name is namespaced by constraint", () => {
  assert.match(CODE, /tool_name text not null check \(tool_name ~ '\^mavly_/);
});

test("the scope is constrained to the four permission levels", () => {
  assert.match(CODE, /scope in \('read', 'write', 'deploy', 'destructive'\)/);
});

test("the status set includes every terminal state", () => {
  for (const status of ["pending", "approved", "denied", "expired", "consumed"]) {
    assert.match(CODE, new RegExp(`'${status}'`), `status ${status} must be representable`);
  }
});

test("an expiry must be in the future", () => {
  assert.match(CODE, /expires_at > created_at/);
});

test("an approved or consumed row must record who decided and when", () => {
  assert.match(CODE, /decided_at is not null and decided_by is not null/);
});

test("a consumed row must record when", () => {
  assert.match(CODE, /status <> 'consumed' or consumed_at is not null/);
});

// ── Row-level security ──────────────────────────────────────────────────────

test("RLS is enabled on the table", () => {
  assert.match(CODE, /alter table public\.mcp_tool_confirmations enable row level security/i);
});

test("the owner can read only their own confirmations, scoped to their own project", () => {
  assert.match(CODE, /create policy "mcp_tool_confirmations_select_own"/i);
  assert.match(CODE, /user_id = \(select auth\.uid\(\)\)/);
  assert.match(CODE, /p\.user_id = \(select auth\.uid\(\)\)/);
});

test("the authenticated role gets SELECT and nothing else", () => {
  assert.match(
    CODE,
    /revoke all on public\.mcp_tool_confirmations from public, anon, authenticated/i,
  );
  assert.match(CODE, /grant select on public\.mcp_tool_confirmations to authenticated/i);
  // ⚠️ No INSERT/UPDATE/DELETE grant: every write must go through an RPC.
  assert.doesNotMatch(
    CODE,
    /grant (insert|update|delete)[^;]*on public\.mcp_tool_confirmations/i,
  );
});

// ── The RPCs ────────────────────────────────────────────────────────────────

test("all three RPCs are SECURITY DEFINER with a pinned search_path", () => {
  const definers = CODE.match(/security definer/g) ?? [];
  assert.ok(definers.length >= 3, "each RPC must be SECURITY DEFINER");
  const paths = CODE.match(/set search_path = public, pg_temp/g) ?? [];
  assert.ok(paths.length >= 3, "each RPC must pin search_path");
});

test("each RPC derives the actor from auth.uid(), never from a parameter", () => {
  const uid = CODE.match(/v_uid uuid := \(select auth\.uid\(\)\)/g) ?? [];
  assert.ok(uid.length >= 3, "each RPC must derive the actor from the session");
  // ⚠️ No RPC may accept a user id as an argument.
  assert.doesNotMatch(CODE, /p_user_id/i);
  assert.doesNotMatch(CODE, /p_actor/i);
});

test("request re-checks project ownership before inserting", () => {
  const request = CODE.slice(
    CODE.indexOf("create or replace function public.request_mcp_tool_confirmation"),
    CODE.indexOf("create or replace function public.decide_mcp_tool_confirmation"),
  );
  assert.match(request, /from public\.projects p/);
  assert.match(request, /p\.user_id = v_uid/);
  assert.match(request, /raise exception 'project not found'/);
});

test("request bounds the expiry to 24 hours", () => {
  assert.match(CODE, /p_expires_at > now\(\) \+ interval '24 hours'/);
});

test("decide locks the row before changing it", () => {
  const decide = CODE.slice(
    CODE.indexOf("create or replace function public.decide_mcp_tool_confirmation"),
    CODE.indexOf("create or replace function public.consume_mcp_tool_confirmation"),
  );
  assert.match(decide, /for update/);
  assert.match(decide, /c\.user_id = v_uid/);
});

test("decide refuses to flip an approved confirmation to denied", () => {
  assert.match(CODE, /already approved and cannot be denied/);
});

test("consume locks the row, which is what makes it atomic", () => {
  const consume = CODE.slice(
    CODE.indexOf("create or replace function public.consume_mcp_tool_confirmation"),
  );
  assert.match(consume, /for update/);
  assert.match(consume, /set status = 'consumed', consumed_at = v_consumed/);
});

test("consume refuses a project, tool or argument mismatch", () => {
  const consume = CODE.slice(
    CODE.indexOf("create or replace function public.consume_mcp_tool_confirmation"),
  );
  assert.match(consume, /v_row\.project_id is distinct from p_project_id/);
  assert.match(consume, /v_row\.tool_name is distinct from p_tool_name/);
  assert.match(consume, /v_row\.arguments_hash is distinct from p_arguments_hash/);
});

test("consume refuses a denied, consumed, unapproved or expired row", () => {
  const consume = CODE.slice(
    CODE.indexOf("create or replace function public.consume_mcp_tool_confirmation"),
  );
  assert.match(consume, /v_row\.status = 'denied'/);
  assert.match(consume, /v_row\.consumed_at is not null or v_row\.status = 'consumed'/);
  assert.match(consume, /v_row\.status <> 'approved'/);
  assert.match(consume, /v_row\.expires_at <= now\(\)/);
});

test("every RPC is revoked from public and anon", () => {
  // Three RPCs plus the capability marker.
  const revokes = CODE.match(/revoke all on function public\.\w+/g) ?? [];
  assert.equal(revokes.length, 4, "all three RPCs and the marker must be revoked from public");
  for (const name of [
    "request_mcp_tool_confirmation",
    "decide_mcp_tool_confirmation",
    "consume_mcp_tool_confirmation",
    "mcp_confirmation_schema_version",
  ]) {
    assert.match(
      CODE,
      new RegExp(`revoke all on function public\\.${name}`),
      `${name} must be revoked`,
    );
  }
  assert.match(CODE, /from public, anon;/);
});

// ── Non-interference with the existing deployment gate ──────────────────────

test("the migration does not touch deployment_proposals or its RPCs", () => {
  // ⚠️ Migration 29's gate binds a deployable artifact. Widening it to serve MCP
  // would weaken a live control, so this migration must not mention it at all.
  assert.doesNotMatch(CODE, /deployment_proposals/i);
  assert.doesNotMatch(CODE, /consume_deployment_approval/i);
  assert.doesNotMatch(CODE, /create_deployment_proposal/i);
});

test("the migration does not alter or drop any existing object", () => {
  assert.doesNotMatch(CODE, /drop table/i);
  assert.doesNotMatch(CODE, /drop column/i);
  assert.doesNotMatch(CODE, /truncate/i);
  assert.doesNotMatch(CODE, /delete from/i);
  // `drop policy if exists` is fine: it is idempotent re-creation of its own policy.
  const drops = CODE.match(/drop (?!policy if exists)/gi) ?? [];
  assert.equal(drops.length, 0, "no other DROP may appear");
});

test("the migration stores no argument values, only the hash", () => {
  // ⚠️ A write tool's arguments can carry file content or a secret.
  assert.doesNotMatch(CODE, /p_arguments jsonb/i);
  assert.doesNotMatch(CODE, /arguments jsonb/i);
  assert.match(CODE, /arguments_hash/);
});

test("a capability marker is provided", () => {
  assert.match(CODE, /create or replace function public\.mcp_confirmation_schema_version\(\)/);
  assert.match(CODE, /select 98;/);
});
