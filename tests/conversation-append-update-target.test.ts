import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import { classifyConversationError, conversationHttpStatus, publicConversationMessage } from "../src/lib/conversations/errors";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const migration79 = read("supabase/migrations/79_conversation_persistence.sql");
const migration83 = read("supabase/migrations/83_conversation_append_rpc_column_qualification.sql");
const migration84 = read("supabase/migrations/84_conversation_append_update_target_fix.sql");
const store = read("src/lib/conversations/store.ts");
const CORR = "fedcba9876543210fedcba9876543210";

function functionBody(sql: string): string {
  const start = sql.indexOf("create or replace function public.append_conversation_message");
  assert.ok(start >= 0, "function definition missing");
  const end = sql.indexOf("\n$$;", start);
  assert.ok(end > start, "function terminator missing");
  return sql.slice(start, end);
}

const body79 = functionBody(migration79);
const body83 = functionBody(migration83);
const body84 = functionBody(migration84);

function updateStatement(body: string): string {
  const start = body.indexOf("update public.conversations");
  const end = body.indexOf(";", start);
  return body.slice(start, end);
}

test("migration 83 contains the invalid alias-qualified SET targets", () => {
  const update = updateStatement(body83);
  assert.match(update, /set c\.updated_at = now\(\)/);
  assert.match(update, /c\.last_message_preview = left\(v_message, 240\)/);
  assert.match(update, /c\.last_message_at = v_result\.created_at/);
});

test("migration 84 removes every alias-qualified SET target", () => {
  const update = updateStatement(body84);
  assert.match(update, /update public\.conversations as c\s+set updated_at = now\(\),\s+last_message_preview = left\(v_message, 240\),\s+last_message_at = v_result\.created_at\s+where c\.id = p_conversation_id and c\.user_id = v_user/);
  assert.doesNotMatch(update, /set\s+c\./);
  assert.doesNotMatch(update, /,\s+c\.(updated_at|last_message_preview|last_message_at)/);
});

test("no other UPDATE statement in the append function has alias-qualified assignment targets", () => {
  const updates = body84.match(/update\s+public\.[\s\S]*?;/g) ?? [];
  assert.equal(updates.length, 1);
  for (const update of updates) {
    const setBlock = update.slice(update.indexOf("set "), update.indexOf("where"));
    assert.doesNotMatch(setBlock, /\b[a-z]+\./i);
  }
});

test("all three assignment values and owner-scoped WHERE are preserved", () => {
  const update = updateStatement(body84);
  for (const fragment of [
    "updated_at = now()",
    "last_message_preview = left(v_message, 240)",
    "last_message_at = v_result.created_at",
  ]) {
    assert.ok(update.includes(fragment), fragment);
    assert.ok(updateStatement(body79).includes(fragment), fragment);
  }
  assert.match(update, /where c\.id = p_conversation_id and c\.user_id = v_user/);
  assert.match(updateStatement(body79), /where id = p_conversation_id and user_id = v_user/);
});

test("signature, return contract and security properties remain unchanged", () => {
  const signature = (body: string) => body.slice(0, body.indexOf("language plpgsql"));
  assert.equal(signature(body84), signature(body79));
  assert.match(body84, /message_id uuid,\s+author text,\s+message text,\s+message_type text,\s+detected_language text,\s+action text,\s+created_at timestamptz,\s+ordinal bigint,\s+reused boolean/);
  assert.match(body84, /security definer/);
  assert.match(body84, /set search_path = ''/);
  assert.match(body84, /v_user uuid := \(select auth\.uid\(\)\)/);
  assert.match(body84, /raise exception 'CONVERSATION_FORBIDDEN'/);
});

test("ordinal allocation, advisory lock and idempotency are unchanged", () => {
  for (const fragment of [
    "select coalesce(max(m.ordinal), 0) + 1 into v_next_ordinal",
    "pg_catalog.pg_advisory_xact_lock(hashtextextended(p_conversation_id::text, 1))",
    "m.client_message_id = p_client_message_id",
    "reused := true",
    "reused := false",
  ]) {
    assert.ok(body84.includes(fragment), fragment);
    assert.ok(body83.includes(fragment), fragment);
  }
  assert.equal((body84.match(/reused := true;/g) ?? []).length, 2);
});

test("migration 84 replaces only the append function; no DDL, grants or RLS changes", () => {
  assert.equal((migration84.match(/create or replace function public\./g) ?? []).length, 1);
  const outside = migration84.replace(body84, "");
  assert.doesNotMatch(outside, /^\s*(create|alter|drop|truncate|grant|revoke|delete|insert|update)\s+(table|index|policy|function|all|execute|on|from|into)/im);
  assert.match(migration79, /grant execute on function public\.append_conversation_message\(uuid, text, text, text, text, text, uuid\) to authenticated/);
});

test("42703 invalid alias assignment is not classified as MIGRATION_REQUIRED", () => {
  const failure = classifyConversationError(
    { code: "42703", message: 'column "c" of relation "conversations" does not exist' },
    CORR,
  );
  assert.equal(failure.code, "UNKNOWN");
  assert.equal(failure.reason, "database_query_error");
  assert.equal(failure.error, publicConversationMessage("UNKNOWN"));
  assert.equal(conversationHttpStatus(failure.code), 500);
  assert.doesNotMatch(failure.error, /column|relation|42703|alias/i);
});

test("42703 genuine missing-column schema drift remains MIGRATION_REQUIRED", () => {
  const failure = classifyConversationError(
    { code: "42703", message: 'column "client_message_id" does not exist' },
    CORR,
  );
  assert.equal(failure.code, "MIGRATION_REQUIRED");
  assert.equal(failure.reason, "migration_required");
  assert.equal(conversationHttpStatus(failure.code), 503);
});

test("42703 without a message remains MIGRATION_REQUIRED", () => {
  assert.equal(classifyConversationError({ code: "42703" }, CORR).code, "MIGRATION_REQUIRED");
});

test("PGRST202/PGRST204 migration prerequisites still classify correctly", () => {
  for (const code of ["PGRST202", "PGRST204", "PGRST205", "42883", "42P01"]) {
    assert.equal(classifyConversationError({ code }, CORR).code, "MIGRATION_REQUIRED", code);
  }
});

test("other existing mappings are unchanged", () => {
  assert.equal(classifyConversationError({ code: "42501" }, CORR).code, "FORBIDDEN");
  assert.equal(classifyConversationError({ code: "42702" }, CORR).reason, "ambiguous_column");
  assert.equal(classifyConversationError({ code: "23505" }, CORR).code, "CONFLICT");
  assert.equal(classifyConversationError({ code: "08006" }, CORR).code, "CONNECTIVITY");
  assert.equal(classifyConversationError(null, CORR).code, "UNKNOWN");
});

test("failed append emits only failed telemetry; saved emits only after confirmation", () => {
  const start = store.indexOf("export async function insertConversationMessage(");
  const end = store.indexOf("export async function associateConversationProject(", start);
  const append = store.slice(start, end);
  const rpc = append.indexOf('db.rpc("append_conversation_message"');
  const failureCheck = append.indexOf("if (error || !Array.isArray(data) || data.length === 0)", rpc);
  const failedEvent = append.indexOf('status: "failed"');
  const savedEvent = append.indexOf('status: "saved"');
  assert.ok(rpc >= 0 && failureCheck > rpc);
  assert.ok(failedEvent > failureCheck);
  assert.ok(savedEvent > failureCheck);
  assert.ok(savedEvent < append.indexOf("return { ok: true"));
  assert.match(append, /status: "failed",[\s\S]{0,120}reason: failure\.reason/);
  assert.match(append, /status: "saved",[\s\S]{0,160}reused: row\.reused === true/);
  assert.doesNotMatch(append, /finally/);
});

test("full conversation journey persistence contract remains intact", () => {
  const create = read("supabase/migrations/82_conversation_rpc_column_qualification.sql");
  const route = read("src/app/api/conversations/[id]/messages/route.ts");
  assert.match(create, /returning cm\.id, cm\.created_at into v_message_id, v_message_created/);
  assert.match(body84, /returning cm\.\* into v_result/);
  assert.match(body84, /ordinal = 1|v_next_ordinal, p_client_message_id/);
  assert.match(route, /conversationFailure\(savedUser\)/);
  assert.match(route, /conversationFailure\(savedAgent\)/);
  assert.match(store, /clientMessageId: \(row\.client_message_id as string \| null\) \?\? clientMessageId \?\? null/);
});
