/**
 * Static contract checks for migration 97 (Runtime Console, observability only).
 * No database is contacted and nothing is executed.
 *
 * The migration is additive: it must extend the migration-80 journal and keep
 * migration 89's allocator untouched, while adding a NEW enriched, fenced,
 * service-role-only append RPC and a capability marker.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const sql = readFileSync("supabase/migrations/97_generation_runtime_console.sql", "utf8");

test("migration 97: wrapped in a transaction and additive only", () => {
  assert.match(sql, /^--/);
  assert.match(sql, /\nbegin;/);
  assert.match(sql, /\ncommit;\s*$/);
  assert.doesNotMatch(sql, /\bdrop table\b/i);
  assert.doesNotMatch(sql, /\bdrop column\b/i);
  assert.doesNotMatch(sql, /\btruncate\b/i);
  assert.doesNotMatch(sql, /\bdelete from\b/i);
  assert.doesNotMatch(sql, /alter column [a-z_.]+ set not null/i);
});

test("migration 97: extends the existing journal, not a second table", () => {
  assert.match(sql, /alter table public\.agent_activity_events/);
  for (const column of [
    "severity",
    "event_name",
    "request_id",
    "attempt_id",
    "agent",
    "provider",
    "model",
    "duration_ms",
    "error_code",
    "metadata",
  ]) {
    assert.match(sql, new RegExp(`add column if not exists ${column}\\b`));
  }
  assert.doesNotMatch(sql, /create table .*activity/i);
});

test("migration 97: bounded columns and closed severity vocabulary", () => {
  assert.match(sql, /severity in \('debug', 'info', 'warn', 'error'\)/);
  assert.match(sql, /duration_ms is null or duration_ms >= 0/);
  assert.match(sql, /jsonb_typeof\(metadata\) = 'object'/);
  assert.match(sql, /pg_column_size\(metadata\) <= 65536/);
  assert.match(sql, /event_name is null\s+or event_name ~ '/);
});

test("migration 97: inspection indexes", () => {
  assert.match(sql, /create index if not exists agent_activity_events_run_occurred_idx/);
  assert.match(sql, /create index if not exists agent_activity_events_run_severity_idx/);
  assert.match(sql, /create index if not exists agent_activity_events_request_idx/);
  assert.match(sql, /create index if not exists project_runs_project_started_idx/);
  assert.match(sql, /create index if not exists ai_usage_attempts_run_started_idx/);
});

test("migration 97: owner read grant stays column-scoped and RLS-driven", () => {
  assert.match(sql, /grant select \(\s*severity, event_name, request_id, attempt_id, agent, provider, model,\s*duration_ms, error_code, metadata\s*\) on public\.agent_activity_events to authenticated/);
  assert.doesNotMatch(sql, /grant (insert|update|delete)[^;]*agent_activity_events/i);
  assert.doesNotMatch(sql, /create policy[^\n]*for (insert|update|delete)/i);
});

test("migration 97: the enriched append RPC is service-role only", () => {
  assert.match(sql, /create or replace function public\.append_generation_runtime_event\(/);
  assert.match(sql, /security definer/);
  assert.match(sql, /if coalesce\(auth\.role\(\), ''\) <> 'service_role' then/);
  assert.match(sql, /revoke all on function public\.append_generation_runtime_event/);
  assert.match(sql, /grant execute on function public\.append_generation_runtime_event[\s\S]*to service_role/);
  // Migration 89's allocator must remain the legacy path during a rolling deploy.
  assert.doesNotMatch(sql, /create or replace function public\.append_agent_activity_event/);
  assert.doesNotMatch(sql, /drop function[^;]*append_agent_activity_event/i);
});

test("migration 97: the RPC keeps the real fencing invariants", () => {
  assert.match(sql, /for update/);
  assert.match(sql, /LEASE_LOST/);
  assert.match(sql, /RUN_SUPERSEDED/);
  assert.match(sql, /RUN_FINISHED/);
  assert.match(sql, /SEQUENCE_CONFLICT/);
  assert.match(sql, /SEQUENCE_STALE/);
  assert.match(sql, /'status', 'duplicate'/);
});

test("migration 97: capability marker is readable by an owner", () => {
  assert.match(sql, /create or replace function public\.runtime_console_schema_version\(\)/);
  assert.match(sql, /select 97;/);
  assert.match(sql, /grant execute on function public\.runtime_console_schema_version\(\)\s+to authenticated, service_role/);
});
