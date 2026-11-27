import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  conversationTitle,
  conversationPreview,
  searchConversations,
  sortConversations,
} from "../src/lib/conversations/projection";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

const migration = read("supabase/migrations/79_conversation_persistence.sql");
const store = read("src/lib/conversations/store.ts");
const conversationsApi = read("src/app/api/conversations/route.ts");
const conversationApi = read("src/app/api/conversations/[id]/route.ts");
const messagesApi = read("src/app/api/conversations/[id]/messages/route.ts");
const dashboard = read("src/components/builder/BuilderDashboard.tsx");
const workspace = read("src/app/conversation/[conversationId]/page.tsx");

test("migration 79 is additive and preserves historical conversation data", () => {
  assert.match(migration, /alter table public\.conversations\s+add column if not exists/);
  assert.match(migration, /create unique index if not exists conversation_messages_idempotency_idx/);
  assert.match(migration, /create or replace function public\.create_conversation_with_first_message/);
  assert.match(migration, /create or replace function public\.append_conversation_message/);
  assert.match(migration, /create or replace function public\.associate_conversation_project/);
  assert.match(migration, /create unique index if not exists projects_project_id_user_id_key\s+on public\.projects \(project_id, user_id\)/);
  assert.doesNotMatch(migration, /drop table/i);
  assert.doesNotMatch(migration, /truncate/i);
  assert.doesNotMatch(migration, /delete from public\.conversation/i);
  assert.doesNotMatch(migration, /alter table public\.project_messages/i);
  assert.doesNotMatch(migration, /insert into public\.project_runs/i);
});

test("migration 79 RPCs verify auth.uid and never accept a browser owner id", () => {
  const rpcBodies = migration.split(/create or replace function public\./).slice(1);
  assert.equal(rpcBodies.length, 3);
  for (const body of rpcBodies) {
    assert.match(body, /v_user uuid := \(select auth\.uid\(\)\)/);
    assert.match(body, /if v_user is null then/);
    assert.match(body, /security definer/);
  }
  assert.doesNotMatch(migration, /p_user_id|p_owner_id/);
  assert.match(migration, /revoke all on function public\.create_conversation_with_first_message[\s\S]*?from public, anon/);
  assert.match(migration, /grant execute on function public\.create_conversation_with_first_message[\s\S]*?to authenticated/);
});

test("project association is owner-checked and cannot cross accounts", () => {
  assert.match(migration, /where project_id = p_project_id and user_id = v_user/);
  assert.match(migration, /where id = p_conversation_id and user_id = v_user/);
  assert.match(conversationApi, /associateConversationProject\(id, projectId\)/);
  assert.match(conversationApi, /return refusal\(403, "FORBIDDEN"/);
});

test("atomic first-message write happens before navigation", () => {
  assert.match(conversationsApi, /createConversationWithFirstMessage\(\{/);
  assert.match(conversationsApi, /clientRequestId/);
  assert.match(dashboard, /message: prompt/);
  assert.match(dashboard, /clientRequestId/);
  assert.match(dashboard, /body\?\.data\?\.message\?\.id/);
  assert.match(dashboard, /router\.push\(`\/conversation\/\$\{conversationId\}`\)/);
  assert.doesNotMatch(dashboard, /mavly:pendingConversationMessage:\$\{conversationId\}/);
  assert.match(store, /create_conversation_with_first_message/);
});

test("every message uses the durable append RPC with a stable client id", () => {
  assert.match(store, /append_conversation_message/);
  assert.match(store, /p_client_message_id: clientMessageId/);
  assert.match(messagesApi, /clientMessageId/);
  assert.match(messagesApi, /savedUser\.ok/);
  assert.match(messagesApi, /savedAgent\.ok/);
  assert.match(workspace, /clientMessageId/);
  assert.doesNotMatch(workspace, /local-\$\{Date\.now\(\)\}/);
});

test("dashboard lists conversations independently from websites", () => {
  assert.match(dashboard, /dashboard-conversations-heading/);
  assert.match(dashboard, /\/api\/conversations\?/);
  assert.match(dashboard, /Search conversations/);
  assert.match(dashboard, /Load older conversations/);
  assert.match(dashboard, /No conversations yet/);
  assert.match(dashboard, /href=\{`\/conversation\/\$\{conversation\.id\}`\}/);
  assert.doesNotMatch(dashboard, /href="\/chat"/);
});

test("listing is bounded and never fetches message bodies", () => {
  assert.match(store, /\.limit\(limit \+ 1\)/);
  assert.match(store, /nextCursor/);
  assert.match(store, /CONVERSATION_COLUMNS = "id,title,preferred_language,created_at,updated_at,project_id,last_message_preview,last_message_at"/);
  assert.doesNotMatch(store.split("export async function listConversations")[1].split("export async function listConversationMessages")[0], /conversation_messages/);
});

test("conversation titles preserve Unicode and use the first user message", () => {
  assert.equal(conversationTitle("  Hello   Mavly  "), "Hello Mavly");
  assert.equal(conversationTitle("Hola, ¿cómo estás?"), "Hola, ¿cómo estás?");
  assert.equal(conversationTitle("こんにちは、元気ですか？"), "こんにちは、元気ですか？");
  assert.equal(conversationTitle("   "), "New conversation");
  assert.equal(conversationTitle("x".repeat(200)).length, 80);
  assert.equal(conversationPreview("a\n b   c"), "a b c");
});

test("conversation ordering is stable and search is bounded to summaries", () => {
  const items = [
    { title: "Old", lastMessagePreview: "pizza", lastMessageAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z" },
    { title: "New", lastMessagePreview: "javascript", lastMessageAt: "2026-02-01T00:00:00Z", updatedAt: "2026-02-01T00:00:00Z", createdAt: "2026-01-15T00:00:00Z" },
    { title: "Tie B", lastMessagePreview: "none", lastMessageAt: null, updatedAt: "2026-03-01T00:00:00Z", createdAt: "2026-03-01T00:00:00Z" },
    { title: "Tie A", lastMessagePreview: "none", lastMessageAt: null, updatedAt: "2026-03-01T00:00:00Z", createdAt: "2026-03-01T00:00:00Z" },
  ];
  assert.deepEqual(sortConversations(items).map((i) => i.title), ["Tie A", "Tie B", "New", "Old"]);
  assert.deepEqual(searchConversations(items, "PIZZA").map((i) => i.title), ["Old"]);
  assert.deepEqual(searchConversations(items, "javascript").map((i) => i.title), ["New"]);
  assert.equal(searchConversations(items, "").length, 4);
});

test("normal conversation replies never dispatch generation or reserve credits", () => {
  assert.match(messagesApi, /generationDispatched: false/);
  assert.match(messagesApi, /creditsReserved: false/);
  assert.doesNotMatch(messagesApi, /startAgentResponse|reserveCredits|create_generation_job/);
});
