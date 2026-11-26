import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  new URL("../supabase/migrations/78_conversation_sessions.sql", import.meta.url),
  "utf8",
);

test("conversation migration is additive and never rewrites project tables", () => {
  assert.match(migration, /create table if not exists public\.conversations/);
  assert.match(migration, /create table if not exists public\.conversation_messages/);
  assert.equal(/alter table public\.projects/i.test(migration), false);
  assert.equal(/alter table public\.project_messages/i.test(migration), false);
  assert.equal(/drop table/i.test(migration), false);
  assert.equal(/update public\.projects/i.test(migration), false);
});

test("conversation RLS is owner-scoped and authenticated-only", () => {
  for (const policy of [
    "conversations_select_own",
    "conversations_insert_own",
    "conversations_update_own",
    "conversations_delete_own",
    "conversation_messages_select_own",
    "conversation_messages_insert_own",
    "conversation_messages_delete_own",
  ]) {
    assert.match(migration, new RegExp(`create policy "${policy}"`));
  }
  assert.match(migration, /alter table public\.conversations enable row level security/);
  assert.match(migration, /alter table public\.conversation_messages enable row level security/);
  assert.equal(/to anon/i.test(migration), false);
  assert.match(migration, /\(select auth\.uid\(\)\) = user_id/);
});

test("conversation messages cannot masquerade as generation runs", () => {
  assert.match(migration, /check \(message_type in \('regular', 'clarify', 'error'\)\)/);
  assert.equal(/'starting'/.test(migration), false);
  assert.equal(/'building'/.test(migration), false);
  assert.equal(/insert into public\.project_runs/i.test(migration), false);
  assert.equal(/insert into public\.credits|update public\.credits/i.test(migration), false);
});
