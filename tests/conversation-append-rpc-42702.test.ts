import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const migration79 = read("supabase/migrations/79_conversation_persistence.sql");
const migration82 = read("supabase/migrations/82_conversation_rpc_column_qualification.sql");
const migration83 = read("supabase/migrations/83_conversation_append_rpc_column_qualification.sql");
const store = read("src/lib/conversations/store.ts");
const errors = read("src/lib/conversations/errors.ts");

function functionBody(sql: string, name: string): string {
  const start = sql.indexOf(`create or replace function public.${name}`);
  assert.ok(start >= 0, `${name} definition missing`);
  const end = sql.indexOf("\n$$;", start);
  assert.ok(end > start, `${name} terminator missing`);
  return sql.slice(start, end);
}

const append79 = functionBody(migration79, "append_conversation_message");
const append83 = functionBody(migration83, "append_conversation_message");
const create82 = functionBody(migration82, "create_conversation_with_first_message");

test("production 42702 source is qualified: max(ordinal) and WHERE conversation_id", () => {
  assert.match(append79, /select coalesce\(max\(ordinal\), 0\) \+ 1[\s\S]*?where conversation_id = p_conversation_id/);
  assert.match(append83, /select coalesce\(max\(m\.ordinal\), 0\) \+ 1 into v_next_ordinal\s+from public\.conversation_messages as m\s+where m\.conversation_id = p_conversation_id/);
  assert.doesNotMatch(append83, /max\(ordinal\)/);
  assert.doesNotMatch(append83, /where conversation_id = p_conversation_id/);
});

test("ownership lookup uses a qualified alias for id and user_id", () => {
  assert.match(append83, /select c\.\* into v_conversation\s+from public\.conversations as c\s+where c\.id = p_conversation_id and c\.user_id = v_user/);
  assert.doesNotMatch(append83, /from public\.conversations\s+where id = p_conversation_id/);
});

test("idempotency lookups use a qualified alias for every table column", () => {
  const lookups = append83.match(/select m\.\* into v_existing\s+from public\.conversation_messages as m\s+where m\.conversation_id = p_conversation_id\s+and m\.client_message_id = p_client_message_id\s+and m\.author = v_author\s+limit 1/g) ?? [];
  assert.equal(lookups.length, 2);
  assert.doesNotMatch(append83, /from public\.conversation_messages m\s+where conversation_id = p_conversation_id/);
});

test("INSERT target and RETURNING are qualified", () => {
  assert.match(append83, /insert into public\.conversation_messages as cm[\s\S]*?returning cm\.\* into v_result/);
  assert.doesNotMatch(append83, /insert into public\.conversation_messages\s+\(conversation_id/);
});

test("conversation preview UPDATE is qualified and owner-scoped", () => {
  assert.match(append83, /update public\.conversations as c\s+set c\.updated_at = now\(\),\s+c\.last_message_preview = left\(v_message, 240\),\s+c\.last_message_at = v_result\.created_at\s+where c\.id = p_conversation_id and c\.user_id = v_user/);
  assert.doesNotMatch(append83, /update public\.conversations\s+set updated_at/);
});

test("no unqualified output-column references remain in SQL expressions", () => {
  // Only SQL clause lines matter: output-parameter assignments like
  // `message_id := v_result.id;` and the RETURNS TABLE declaration are correct
  // PL/pgSQL and are not ambiguous references.
  const sqlClause = /^\s*(select|from|where|and|or|insert|update|set|returning|max|coalesce|order by|group by|values|join|left join|inner join|limit)\b/i;
  const sqlLines = append83.split("\n").filter((line) => !line.trim().startsWith("--") && sqlClause.test(line));
  assert.ok(sqlLines.length >= 10, "expected SQL clause lines to be inspected");
  for (const name of ["message_id", "author", "message_type", "detected_language", "action", "created_at", "ordinal", "reused", "conversation_id", "id"]) {
    const qualified = new RegExp(`\\.(?:${name})\\b`, "i");
    const any = new RegExp(`\\b${name}\\b`, "i");
    const matches = sqlLines.filter((line) => any.test(line) && !qualified.test(line));
    assert.deepEqual(matches, [], `unqualified ${name}`);
  }
});

test("append function signature and return contract are unchanged", () => {
  const signature = (body: string) => body.slice(0, body.indexOf("language plpgsql"));
  assert.equal(signature(append83), signature(append79));
  assert.match(append83, /message_id uuid,\s+author text,\s+message text,\s+message_type text,\s+detected_language text,\s+action text,\s+created_at timestamptz,\s+ordinal bigint,\s+reused boolean/);
});

test("security and atomicity properties are unchanged", () => {
  assert.match(append83, /security definer/);
  assert.match(append83, /set search_path = ''/);
  assert.match(append83, /v_user uuid := \(select auth\.uid\(\)\)/);
  assert.match(append83, /if v_user is null then/);
  assert.match(append83, /raise exception 'CONVERSATION_FORBIDDEN'/);
  assert.match(append83, /pg_catalog\.pg_advisory_xact_lock\(hashtextextended\(p_conversation_id::text, 1\)\)/);
  assert.doesNotMatch(append83, /#variable_conflict/);
});

test("idempotency and ordinal semantics are preserved", () => {
  assert.equal((append83.match(/reused := true;/g) ?? []).length, 2);
  assert.equal((append83.match(/reused := false;/g) ?? []).length, 1);
  assert.equal((append83.match(/return next;/g) ?? []).length, 3);
  assert.match(append83, /coalesce\(max\(m\.ordinal\), 0\) \+ 1/);
  assert.match(append83, /v_next_ordinal, p_client_message_id/);
});

test("migration 83 replaces only the append function and repeats no grants or table DDL", () => {
  assert.equal((migration83.match(/create or replace function public\./g) ?? []).length, 1);
  const outsideFunction = migration83.replace(append83, "");
  assert.doesNotMatch(outsideFunction, /^\s*(create|alter|drop|truncate|grant|revoke|delete|insert|update)\s+(table|index|policy|function|all|execute|on|from|into)/im);
});

test("migration 79 remains the only migration granting append EXECUTE", () => {
  assert.match(migration79, /grant execute on function public\.append_conversation_message\(uuid, text, text, text, text, text, uuid\) to authenticated/);
  assert.doesNotMatch(migration83, /^\s*(grant|revoke)\s+(all|execute|select|insert|update|delete)/im);
});

test("initial-conversation RPC from migration 82 remains qualified", () => {
  assert.match(create82, /returning c\.id into v_conversation_id/);
  assert.match(create82, /returning cm\.id, cm\.created_at into v_message_id, v_message_created/);
  assert.match(create82, /select c\.title, c\.preferred_language, c\.created_at, c\.updated_at/);
});

test("42702 remains classified internally without exposing SQL details", () => {
  assert.match(errors, /code === "42702"/);
  assert.match(errors, /ambiguous_column/);
  assert.doesNotMatch(errors, /ambiguous_column:[\s\S]*?PUBLIC_MESSAGES/);
});

test("success event is emitted only after append RPC confirmation; failed append emits failed status", () => {
  const appendStart = store.indexOf("export async function insertConversationMessage(");
  const appendEnd = store.indexOf("export async function associateConversationProject(", appendStart);
  const appendStore = store.slice(appendStart, appendEnd);
  const failureIndex = appendStore.indexOf('status: "failed"');
  const successIndex = appendStore.indexOf('status: "saved"');
  const rpcIndex = appendStore.indexOf('const { data, error } = await db.rpc("append_conversation_message"');
  const failureCheck = appendStore.indexOf("if (error || !Array.isArray(data) || data.length === 0)", rpcIndex);
  assert.ok(rpcIndex >= 0);
  assert.ok(failureCheck > rpcIndex);
  assert.ok(failureIndex > failureCheck, "failed event must follow the failure check");
  assert.ok(successIndex > failureCheck, "saved event must follow the failure check");
  assert.match(store, /status: "failed",[\s\S]{0,120}reason: failure\.reason/);
  assert.match(store, /status: "saved",[\s\S]{0,160}reused: row\.reused === true/);
});

test("append route uses the shared conversation error classifier", () => {
  const route = read("src/app/api/conversations/[id]/messages/route.ts");
  assert.match(route, /conversationFailure\(savedUser\)/);
  assert.match(route, /conversationHttpStatus\(problem\.code\)/);
  assert.match(route, /conversationFailure\(savedAgent\)/);
});
