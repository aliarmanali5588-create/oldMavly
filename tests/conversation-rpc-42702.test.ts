import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import { classifyConversationError, conversationHttpStatus, publicConversationMessage } from "../src/lib/conversations/errors";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const migration82 = read("supabase/migrations/82_conversation_rpc_column_qualification.sql");
const migration79 = read("supabase/migrations/79_conversation_persistence.sql");
const CORR = "0123456789abcdef0123456789abcdef";

function functionBody(sql: string): string {
  const start = sql.indexOf("create or replace function public.create_conversation_with_first_message");
  assert.ok(start >= 0, "function definition missing");
  const end = sql.indexOf("\n$$;", start);
  assert.ok(end > start, "function terminator missing");
  return sql.slice(start, end);
}

const body82 = functionBody(migration82);
const body79 = functionBody(migration79);

test("42702 is classified as an internal ambiguous-column failure with a safe public message", () => {
  const failure = classifyConversationError(
    { code: "42702", message: 'column reference "created_at" is ambiguous' },
    CORR,
  );
  assert.equal(failure.code, "UNKNOWN");
  assert.equal(failure.reason, "ambiguous_column");
  assert.equal(failure.error, publicConversationMessage("UNKNOWN"));
  assert.equal(conversationHttpStatus(failure.code), 500);
  assert.doesNotMatch(failure.error, /column|created_at|ambiguous|42702/i);
});

test("ambiguous-column message is classified even without a SQLSTATE code", () => {
  const failure = classifyConversationError(
    { message: 'column reference "updated_at" is ambiguous' },
    CORR,
  );
  assert.equal(failure.reason, "ambiguous_column");
});

test("message RETURNING expressions are qualified in migration 82", () => {
  assert.match(body82, /insert into public\.conversation_messages as cm[\s\S]*?returning cm\.id, cm\.created_at into v_message_id, v_message_created/);
  assert.doesNotMatch(body82, /returning id, created_at into v_message_id/);
});

test("conversation RETURNING expression is qualified in migration 82", () => {
  assert.match(body82, /insert into public\.conversations as c[\s\S]*?returning c\.id into v_conversation_id/);
  assert.doesNotMatch(body82, /returning id into v_conversation_id/);
});

test("post-insert conversation SELECT fully qualifies title, preferred_language, created_at, updated_at and id", () => {
  assert.match(body82, /select c\.title, c\.preferred_language, c\.created_at, c\.updated_at[\s\S]*?from public\.conversations as c\s+where c\.id = v_conversation_id/);
  assert.doesNotMatch(body82, /select title, preferred_language, created_at, updated_at/);
});

test("idempotency SELECTs remain fully qualified", () => {
  const selects = body82.match(/select c\.id, c\.title, c\.preferred_language, c\.created_at, c\.updated_at,\s+m\.id, m\.created_at/g) ?? [];
  assert.equal(selects.length, 2);
  assert.match(body82, /from public\.conversation_messages m\s+join public\.conversations c on c\.id = m\.conversation_id/);
});

test("function signature and return contract are unchanged from migration 79", () => {
  const signature = (body: string) => body.slice(0, body.indexOf("language plpgsql"));
  assert.equal(signature(body82), signature(body79));
  assert.match(body82, /conversation_id uuid,\s+conversation_title text,\s+preferred_language text,\s+created_at timestamptz,\s+updated_at timestamptz,\s+message_id uuid,\s+message_created_at timestamptz,\s+reused boolean/);
});

test("security properties are unchanged", () => {
  assert.match(body82, /security definer/);
  assert.match(body82, /set search_path = ''/);
  assert.match(body82, /v_user uuid := \(select auth\.uid\(\)\)/);
  assert.match(body82, /if v_user is null then/);
  assert.doesNotMatch(body82, /#variable_conflict/);
});

test("atomicity, advisory lock, idempotency and validation logic are preserved", () => {
  for (const fragment of [
    "raise exception 'UNAUTHENTICATED'",
    "raise exception 'INVALID_TITLE'",
    "raise exception 'INVALID_MESSAGE'",
    "raise exception 'INVALID_LANGUAGE'",
    "raise exception 'PROJECT_FORBIDDEN'",
    "pg_catalog.pg_advisory_xact_lock",
    "m.client_message_id = p_client_request_id",
    "reused := true",
    "reused := false",
    "return next",
  ]) {
    assert.ok(body82.includes(fragment), fragment);
    assert.ok(body79.includes(fragment), fragment);
  }
});

test("migration 82 replaces only the affected function and repeats no grants or table DDL", () => {
  assert.equal(
    (migration82.match(/create or replace function public\./g) ?? []).length,
    1,
  );
  const outsideFunction = migration82.replace(body82, "");
  assert.doesNotMatch(outsideFunction, /^\s*(create|alter|drop|truncate|grant|revoke|delete|insert|update)\s+(table|index|policy|function|all|execute|on|from|into)/im);
});

test("en locale creation path and regional locale validation are preserved", () => {
  assert.match(body82, /p_preferred_language !~ '\^\[a-z\]\{2,8\}\(-\[A-Za-z0-9\]\{2,8\}\)\*\$'/);
  assert.match(body82, /detected_language, action,\s+ordinal, client_message_id/);
  assert.match(body82, /v_conversation_id, 'user', v_message, 'regular', p_preferred_language, null/);
});

test("migration 79 remains the only migration that grants RPC execution", () => {
  assert.match(migration79, /grant execute on function public\.create_conversation_with_first_message\(text, text, text, uuid, text\) to authenticated/);
  assert.doesNotMatch(migration82, /^\s*(grant|revoke)\s+(all|execute|select|insert|update|delete)/im);
});
