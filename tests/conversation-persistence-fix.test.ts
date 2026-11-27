import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import {
  classifyConversationError,
  conversationFailure,
  conversationHttpStatus,
  publicConversationMessage,
  type ConversationErrorCode,
} from "../src/lib/conversations/errors";
import {
  createConversationWithFirstMessage,
  insertConversationMessage,
  type ConversationStoreResult,
} from "../src/lib/conversations/store";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const CORR = "0123456789abcdef0123456789abcdef";
const CID = "11111111-1111-4111-8111-111111111111";
const MID = "22222222-2222-4222-8222-222222222222";

function fakeClient(rpcImpl: (name: string, args: Record<string, unknown>) => { data: unknown; error: unknown }) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const client = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return rpcImpl(name, args);
    },
  };
  return { client: client as never, calls };
}

function rpcRow(overrides: Record<string, unknown> = {}) {
  return [{
    conversation_id: CID,
    conversation_title: "hello",
    preferred_language: "en",
    created_at: "2026-11-27T10:00:00.000Z",
    updated_at: "2026-11-27T10:00:00.000Z",
    message_id: MID,
    message_created_at: "2026-11-27T10:00:00.000Z",
    reused: false,
    ...overrides,
  }];
}

function baseInput(overrides: Record<string, unknown> = {}) {
  return {
    title: "hello",
    message: "hello",
    preferredLanguage: "en",
    clientRequestId: MID,
    ...overrides,
  };
}

// ── Error classification ────────────────────────────────────────────────────

test("missing migration 79 function is classified as MIGRATION_REQUIRED, never UNKNOWN", () => {
  const failure = classifyConversationError(
    { code: "PGRST202", message: "Could not find the function public.create_conversation_with_first_message in the schema cache" },
    CORR,
  );
  assert.equal(failure.code, "MIGRATION_REQUIRED");
  assert.equal(failure.reason, "migration_required");
  assert.equal(failure.correlationId, CORR);
  assert.doesNotMatch(failure.error, /function|schema|public|create_conversation/i);
});

test("Postgres undefined-function and undefined-table codes are migration prerequisites", () => {
  for (const code of ["42883", "42P01", "42703", "PGRST204", "PGRST205"]) {
    assert.equal(classifyConversationError({ code }, CORR).code, "MIGRATION_REQUIRED", code);
  }
});

test("RLS and permission failures are classified as FORBIDDEN", () => {
  const failure = classifyConversationError({ code: "42501", message: "permission denied for table conversations" }, CORR);
  assert.equal(failure.code, "FORBIDDEN");
  assert.equal(failure.reason, "authorization_failed");
});

test("unique-constraint idempotency conflicts are classified as CONFLICT", () => {
  const failure = classifyConversationError({ code: "23505", message: "duplicate key value violates unique constraint" }, CORR);
  assert.equal(failure.code, "CONFLICT");
});

test("check and foreign-key violations are classified as VALIDATION", () => {
  assert.equal(classifyConversationError({ code: "23514" }, CORR).code, "VALIDATION");
  assert.equal(classifyConversationError({ code: "23503" }, CORR).code, "VALIDATION");
});

test("connectivity failures are classified as CONNECTIVITY", () => {
  assert.equal(classifyConversationError({ code: "08006" }, CORR).code, "CONNECTIVITY");
  assert.equal(classifyConversationError({ code: "PGRST000", message: "fetch failed" }, CORR).code, "CONNECTIVITY");
});

test("an unrecognized error stays UNKNOWN but never leaks raw text to the browser", () => {
  const failure = classifyConversationError({ code: "XX000", message: "internal relation public.conversations detail" }, CORR);
  assert.equal(failure.code, "UNKNOWN");
  assert.equal(failure.error, publicConversationMessage("UNKNOWN"));
  assert.doesNotMatch(failure.error, /public|conversations|XX000/i);
});

// ── HTTP status mapping ─────────────────────────────────────────────────────

test("every classified code maps to a meaningful HTTP status", () => {
  const expected: Record<ConversationErrorCode, number> = {
    UNAVAILABLE: 503,
    NOT_FOUND: 404,
    MIGRATION_REQUIRED: 503,
    AUTHENTICATION: 401,
    FORBIDDEN: 403,
    VALIDATION: 400,
    CONFLICT: 409,
    CONNECTIVITY: 503,
    UNKNOWN: 500,
  };
  for (const [code, status] of Object.entries(expected)) {
    assert.equal(conversationHttpStatus(code as ConversationErrorCode), status, code);
  }
});

test("conversationFailure never emits UNKNOWN for a typed store failure", () => {
  const result: ConversationStoreResult<never> = { ok: false, error: "safe", code: "MIGRATION_REQUIRED" };
  assert.deepEqual(conversationFailure(result), { error: "safe", code: "MIGRATION_REQUIRED" });
});

// ── Store write path with injected failures ─────────────────────────────────

test("createConversationWithFirstMessage calls the atomic RPC with owner-safe args", async () => {
  const { client, calls } = fakeClient(() => ({ data: rpcRow(), error: null }));
  const result = await createConversationWithFirstMessage(baseInput(), client);
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "create_conversation_with_first_message");
  assert.equal(calls[0].args.p_client_request_id, MID);
  assert.equal(calls[0].args.p_project_id, null);
  assert.equal(calls[0].args.p_message, "hello");
  if (result.ok) {
    assert.equal(result.data.conversation.id, CID);
    assert.equal(result.data.message.id, MID);
    assert.equal(result.data.message.clientMessageId, MID);
    assert.equal(result.data.reused, false);
  }
});

test("a repeated request ID returns the original committed rows without a second write", async () => {
  const { client, calls } = fakeClient(() => ({
    data: rpcRow({ reused: true, conversation_title: "hello", message_id: MID }),
    error: null,
  }));
  const first = await createConversationWithFirstMessage(baseInput(), client);
  const retry = await createConversationWithFirstMessage(baseInput(), client);
  assert.equal(first.ok, true);
  assert.equal(retry.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.p_client_request_id, calls[1].args.p_client_request_id);
  if (retry.ok) assert.equal(retry.data.reused, true);
});

test("missing migration 79 surfaces MIGRATION_REQUIRED from the store", async () => {
  const { client } = fakeClient(() => ({
    data: null,
    error: { code: "PGRST202", message: "Could not find the function public.create_conversation_with_first_message in the schema cache" },
  }));
  const result = await createConversationWithFirstMessage(baseInput(), client);
  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.code, "MIGRATION_REQUIRED");
    assert.doesNotMatch(result.error, /public|function|schema/i);
  }
});

test("an empty RPC result with no error is not reported as bare UNKNOWN", async () => {
  const { client } = fakeClient(() => ({ data: [], error: null }));
  const result = await createConversationWithFirstMessage(baseInput(), client);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "CONNECTIVITY");
});

test("RLS denial on the atomic RPC surfaces FORBIDDEN", async () => {
  const { client } = fakeClient(() => ({ data: null, error: { code: "42501", message: "permission denied" } }));
  const result = await createConversationWithFirstMessage(baseInput(), client);
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, "FORBIDDEN");
});

test("append RPC preserves the client message id for idempotent retries", async () => {
  const { client, calls } = fakeClient(() => ({
    data: [{
      id: MID,
      author: "user",
      message: "hello",
      message_type: "regular",
      detected_language: "en",
      action: null,
      created_at: "2026-11-27T10:00:00.000Z",
      ordinal: 1,
      client_message_id: MID,
      reused: true,
    }],
    error: null,
  }));
  const result = await insertConversationMessage(CID, "user", "hello", "regular", "en", null, MID, client);
  assert.equal(result.ok, true);
  assert.equal(calls[0].name, "append_conversation_message");
  assert.equal(calls[0].args.p_client_message_id, MID);
  if (result.ok) {
    assert.equal(result.data.reused, true);
    assert.equal(result.data.clientMessageId, MID);
  }
});

// ── Route source contracts ──────────────────────────────────────────────────

test("all conversation routes use the shared status mapper", () => {
  const routes = [
    "src/app/api/conversations/route.ts",
    "src/app/api/conversations/[id]/route.ts",
    "src/app/api/conversations/[id]/messages/route.ts",
  ];
  for (const path of routes) {
    const source = read(path);
    assert.match(source, /conversationHttpStatus\(/, path);
    assert.doesNotMatch(source, /as keyof typeof publicConversationMessage/, path);
  }
});

test("the dashboard still persists before navigation and keeps the prompt on failure", () => {
  const dashboard = read("src/components/builder/BuilderDashboard.tsx");
  assert.match(dashboard, /message: prompt/);
  assert.match(dashboard, /clientRequestId/);
  assert.match(dashboard, /body\?\.data\?\.message\?\.id/);
  assert.match(dashboard, /router\.push\(`\/conversation\/\$\{conversationId\}/);
  assert.match(dashboard, /Your prompt is still here; you can correct it and retry/);
});

test("migration 79 remains the single atomic persistence contract", () => {
  const migration = read("supabase/migrations/79_conversation_persistence.sql");
  assert.match(migration, /create or replace function public\.create_conversation_with_first_message/);
  assert.match(migration, /security definer/);
  assert.match(migration, /v_user uuid := \(select auth\.uid\(\)\)/);
  assert.match(migration, /grant execute on function public\.create_conversation_with_first_message[\s\S]*?to authenticated/);
  assert.doesNotMatch(migration, /p_user_id|p_owner_id/);
});
