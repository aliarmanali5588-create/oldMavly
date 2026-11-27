/** Static contract checks for migration 80. No database is contacted. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const sql = readFileSync("supabase/migrations/80_agent_activity_events.sql", "utf8");

test("migration 80: journal schema, idempotency and ordering", () => {
  assert.match(sql, /create table if not exists public\.agent_activity_events/);
  assert.match(sql, /id text primary key/);
  assert.match(sql, /constraint agent_activity_events_id_matches_run\s+check \(id = run_id::text \|\| ':' \|\| sequence::text\)/);
  assert.match(sql, /constraint agent_activity_events_run_sequence_key unique \(run_id, sequence\)/);
  assert.match(sql, /sequence integer not null check \(sequence > 0\)/);
  assert.match(sql, /create index if not exists agent_activity_events_run_sequence_idx/);
});

test("migration 80: bounded payloads and no client write path", () => {
  assert.match(sql, /pg_column_size\(message_params\) <= 2048/);
  assert.match(sql, /pg_column_size\(safe_details\) <= 4096/);
  assert.match(sql, /pg_column_size\(evidence\) <= 2048/);
  assert.match(sql, /alter table public\.agent_activity_events enable row level security/);
  assert.match(sql, /for select\s+to authenticated/);
  assert.match(sql, /revoke all on public\.agent_activity_events from public, anon, authenticated/);
  assert.match(sql, /grant all on public\.agent_activity_events to service_role/);
  assert.doesNotMatch(sql, /create policy[^\n]*for (insert|update|delete)/i);
});

test("migration 80: owner-derived RLS and Realtime publication", () => {
  assert.match(sql, /p\.user_id = \(select auth\.uid\(\)\)/);
  assert.match(sql, /c\.user_id = \(select auth\.uid\(\)\)/);
  assert.match(sql, /alter publication supabase_realtime add table public\.agent_activity_events/);
});

test("migration 80: immutable run locale captured from trusted context", () => {
  assert.match(sql, /create table if not exists public\.agent_activity_run_locales/);
  assert.match(sql, /run_id uuid primary key references public\.project_runs/);
  assert.match(sql, /source text not null check \(source in \('conversation', 'detected', 'default'\)\)/);
  assert.match(sql, /alter table public\.agent_activity_run_locales enable row level security/);
  assert.match(sql, /revoke all on public\.agent_activity_run_locales from public, anon, authenticated/);
  assert.match(sql, /grant all on public\.agent_activity_run_locales to service_role/);
});

test("migration 80: additive and non-destructive", () => {
  assert.doesNotMatch(sql, /\bdrop table\b/i);
  assert.doesNotMatch(sql, /\bdelete from\b/i);
  assert.doesNotMatch(sql, /\btruncate\b/i);
  assert.doesNotMatch(sql, /\balter table public\.project_runs\b/i);
});
