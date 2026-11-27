/**
 * Conversation-only persistence. All reads/writes use the caller's RLS-scoped
 * Supabase client; ownership is enforced by migration 78's policies. Migration
 * 79 adds atomic create/first-message, append+activity and association RPCs.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { emitGenerationEvent } from "@/lib/observability/events";

export interface ConversationRow {
  id: string;
  title: string;
  preferredLanguage: string | null;
  createdAt: string;
  updatedAt: string;
  projectId: string | null;
  lastMessagePreview: string | null;
  lastMessageAt: string | null;
}

export interface ConversationMessageRow {
  id: string;
  author: "user" | "agent";
  message: string;
  messageType: "regular" | "clarify" | "error";
  detectedLanguage: string | null;
  action: string | null;
  createdAt: string;
  ordinal: number | null;
}

export type ConversationStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code: "UNAVAILABLE" | "NOT_FOUND" | "MIGRATION_REQUIRED" | "UNKNOWN" };

const CONVERSATION_COLUMNS = "id,title,preferred_language,created_at,updated_at,project_id,last_message_preview,last_message_at";
const MESSAGE_COLUMNS = "id,author,message,message_type,detected_language,action,created_at,ordinal";

async function client(supabase?: SupabaseClient | null): Promise<SupabaseClient | null> {
  if (supabase) return supabase;
  return createSupabaseServerClient();
}

function mapConversation(row: Record<string, unknown>): ConversationRow {
  return {
    id: String(row.id),
    title: String(row.title),
    preferredLanguage: (row.preferred_language as string | null) ?? null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    projectId: (row.project_id as string | null) ?? null,
    lastMessagePreview: (row.last_message_preview as string | null) ?? null,
    lastMessageAt: (row.last_message_at as string | null) ?? null,
  };
}

function mapMessage(row: Record<string, unknown>): ConversationMessageRow {
  return {
    id: String(row.id),
    author: row.author as "user" | "agent",
    message: String(row.message),
    messageType: row.message_type as "regular" | "clarify" | "error",
    detectedLanguage: (row.detected_language as string | null) ?? null,
    action: (row.action as string | null) ?? null,
    createdAt: String(row.created_at),
    ordinal: typeof row.ordinal === "number" ? row.ordinal : null,
  };
}

/** A raw PostgREST error code, never sent to the browser. */
function rpcCode(error: { message?: string | null } | null): string {
  return error?.message ?? "";
}

export interface InitialConversation {
  conversation: ConversationRow;
  message: ConversationMessageRow;
  reused: boolean;
}

/**
 * Create a conversation and its first user message in one database transaction.
 * `clientRequestId` is generated server-side per logical submit and survives
 * retries, so a double click or a lost response cannot duplicate either row.
 */
export async function createConversationWithFirstMessage(input: {
  title: string;
  message: string;
  preferredLanguage: string | null;
  clientRequestId: string;
  projectId?: string | null;
}): Promise<ConversationStoreResult<InitialConversation>> {
  const db = await client();
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const started = Date.now();
  const { data, error } = await db.rpc("create_conversation_with_first_message", {
    p_title: input.title,
    p_message: input.message,
    p_preferred_language: input.preferredLanguage,
    p_client_request_id: input.clientRequestId,
    p_project_id: input.projectId ?? null,
  });
  const durationMs = Date.now() - started;
  if (error || !Array.isArray(data) || data.length === 0) {
    const message = rpcCode(error);
    emitGenerationEvent("conversation.created", {
      status: "failed",
      reason: /MIGRATION_REQUIRED|does not exist|schema cache/i.test(message) ? "migration_required" : "write_failed",
      durationMs,
    });
    return {
      ok: false,
      error: "Could not save the conversation. Please try again.",
      code: /does not exist|schema cache/i.test(message) ? "MIGRATION_REQUIRED" : "UNKNOWN",
    };
  }
  const row = data[0] as Record<string, unknown>;
  emitGenerationEvent("conversation.created", {
    conversationId: String(row.conversation_id),
    status: "saved",
    reused: row.reused === true,
    durationMs,
  });
  return { ok: true, data: {
    conversation: {
      id: String(row.conversation_id),
      title: String(row.conversation_title),
      preferredLanguage: (row.preferred_language as string | null) ?? null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      projectId: input.projectId ?? null,
      lastMessagePreview: input.message.slice(0, 240),
      lastMessageAt: String(row.message_created_at),
    },
    message: {
      id: String(row.message_id),
      author: "user",
      message: input.message,
      messageType: "regular",
      detectedLanguage: input.preferredLanguage,
      action: null,
      createdAt: String(row.message_created_at),
      ordinal: 1,
    },
    reused: row.reused === true,
  } };
}

export async function createConversation(
  title: string,
  preferredLanguage: string | null,
  ownerUserId: string,
  supabase?: SupabaseClient | null,
): Promise<ConversationStoreResult<ConversationRow>> {
  const db = await client(supabase);
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  /**
   * ⚠️ THE OWNER COMES FROM THE VERIFIED SERVER SESSION, NEVER THE BROWSER.
   * Migration 78 requires `user_id NOT NULL` and its INSERT policy checks
   * `auth.uid() = user_id`. Omitting it produced the reported RLS violation.
   */
  const { data, error } = await db.from("conversations")
    .insert({
      user_id: ownerUserId,
      title: title.slice(0, 200) || "New conversation",
      preferred_language: preferredLanguage,
    })
    .select(CONVERSATION_COLUMNS)
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Could not create conversation", code: "UNKNOWN" };
  return { ok: true, data: mapConversation(data as Record<string, unknown>) };
}

export async function getConversation(
  id: string,
  supabase?: SupabaseClient | null,
): Promise<ConversationStoreResult<ConversationRow>> {
  const db = await client(supabase);
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const { data, error } = await db.from("conversations")
    .select(CONVERSATION_COLUMNS)
    .eq("id", id)
    .maybeSingle();
  if (error) return { ok: false, error: error.message, code: "UNKNOWN" };
  if (!data) return { ok: false, error: "Conversation not found", code: "NOT_FOUND" };
  return { ok: true, data: mapConversation(data as Record<string, unknown>) };
}

export interface ConversationListQuery {
  limit?: number;
  cursor?: string | null;
  search?: string | null;
}

export interface ConversationList {
  conversations: ConversationRow[];
  nextCursor: string | null;
  total: number | null;
}

/** Bounded keyset listing. Never reads message bodies for the dashboard. */
export async function listConversations(
  query: ConversationListQuery = {},
  supabase?: SupabaseClient | null,
): Promise<ConversationStoreResult<ConversationList>> {
  const db = await client(supabase);
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const started = Date.now();
  const limit = Math.max(1, Math.min(50, Math.floor(query.limit ?? 20)));
  const search = (query.search ?? "").trim().slice(0, 120);
  let request = db.from("conversations")
    .select(CONVERSATION_COLUMNS)
    .order("updated_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit + 1);
  const filters: string[] = [];
  if (query.cursor) filters.push(`updated_at:lt:${query.cursor}`);
  if (search) {
    // Escape PostgREST's OR grammar and ILIKE wildcards before embedding text.
    const escaped = search.replace(/[,()\\%_*]/g, " ").trim();
    if (escaped) {
      filters.push(`title:ilike.%25${escaped}%25,last_message_preview:ilike.%25${escaped}%25`);
    }
  }
  if (filters.length > 0) request = request.or(filters.join(","));
  const { data, error } = await request;
  const durationMs = Date.now() - started;
  if (error) {
    emitGenerationEvent("conversation.listed", { status: "failed", reason: "read_failed", durationMs });
    return { ok: false, error: error.message, code: "UNKNOWN" };
  }
  const rows = (data ?? []) as Record<string, unknown>[];
  const page = rows.slice(0, limit);
  const nextCursor = rows.length > limit ? String(page[page.length - 1]?.updated_at ?? "") : null;
  emitGenerationEvent("conversation.listed", {
    status: "ok",
    resultCount: page.length,
    hasMore: nextCursor !== null,
    durationMs,
  });
  return { ok: true, data: {
    conversations: page.map(mapConversation),
    nextCursor: nextCursor || null,
    total: null,
  } };
}

export async function listConversationMessages(
  conversationId: string,
  supabase?: SupabaseClient | null,
): Promise<ConversationStoreResult<ConversationMessageRow[]>> {
  const db = await client(supabase);
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const { data, error } = await db.from("conversation_messages")
    .select(MESSAGE_COLUMNS)
    .eq("conversation_id", conversationId)
    .order("ordinal", { ascending: true, nullsFirst: true })
    .order("created_at", { ascending: true })
    .order("id", { ascending: true })
    .limit(500);
  if (error) return { ok: false, error: error.message, code: "UNKNOWN" };
  return { ok: true, data: (data ?? []).map((row) => mapMessage(row as Record<string, unknown>)) };
}

/**
 * Append one message and update activity atomically through migration 79.
 * A client message id makes a retry return the original row instead of writing
 * a second copy.
 */
export async function insertConversationMessage(
  conversationId: string,
  author: "user" | "agent",
  message: string,
  messageType: "regular" | "clarify" | "error",
  detectedLanguage: string | null,
  action: string | null,
  clientMessageId?: string | null,
  supabase?: SupabaseClient | null,
): Promise<ConversationStoreResult<ConversationMessageRow>> {
  const db = await client(supabase);
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const started = Date.now();
  const { data, error } = await db.rpc("append_conversation_message", {
    p_conversation_id: conversationId,
    p_message: message,
    p_author: author,
    p_message_type: messageType,
    p_detected_language: detectedLanguage,
    p_action: action,
    p_client_message_id: clientMessageId ?? null,
  });
  const durationMs = Date.now() - started;
  if (error || !Array.isArray(data) || data.length === 0) {
    const raw = rpcCode(error);
    emitGenerationEvent("conversation.message_saved", {
      conversationId,
      status: "failed",
      reason: /does not exist|schema cache/i.test(raw) ? "migration_required" : "write_failed",
      durationMs,
    });
    return {
      ok: false,
      error: "Could not save the message. Please try again.",
      code: /does not exist|schema cache/i.test(raw) ? "MIGRATION_REQUIRED" : "UNKNOWN",
    };
  }
  const row = data[0] as Record<string, unknown>;
  emitGenerationEvent("conversation.message_saved", {
    conversationId,
    status: "saved",
    reused: row.reused === true,
    durationMs,
  });
  return { ok: true, data: mapMessage(row) };
}

/** Associate an existing conversation with a project the caller already owns. */
export async function associateConversationProject(
  conversationId: string,
  projectId: string,
): Promise<ConversationStoreResult<true>> {
  const db = await client();
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const { error } = await db.rpc("associate_conversation_project", {
    p_conversation_id: conversationId,
    p_project_id: projectId,
  });
  if (error) {
    return { ok: false, error: "Could not associate this project.", code: "UNKNOWN" };
  }
  return { ok: true, data: true };
}
