/**
 * Conversation-only persistence. All reads/writes use the caller's RLS-scoped
 * Supabase client; ownership is enforced by migration 78's policies. Migration
 * 79 adds atomic create/first-message, append+activity and association RPCs.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { emitGenerationEvent } from "@/lib/observability/events";
import { newTraceId } from "@/lib/observability/correlation";
import { classifyConversationError, publicConversationMessage, type ConversationErrorCode } from "./errors";

export interface ConversationRow {
  id: string;
  title: string;
  preferredLanguage: string | null;
  createdAt: string;
  updatedAt: string;
  projectId: string | null;
  lastMessagePreview: string | null;
  lastMessageAt: string | null;
  preferredProjectType?: "website" | "android";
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
  clientMessageId: string | null;
}

export type ConversationStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code: ConversationErrorCode };

const CONVERSATION_COLUMNS = "id,title,preferred_language,created_at,updated_at,project_id,last_message_preview,last_message_at";
const MESSAGE_COLUMNS = "id,author,message,message_type,detected_language,action,created_at,ordinal,client_message_id";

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
    clientMessageId: (row.client_message_id as string | null) ?? null,
  };
}

/** Server-side diagnostic log with a correlation id; raw DB text never reaches the browser. */
function logConversationFailure(
  operation: string,
  failure: { reason: string; correlationId: string; code: ConversationErrorCode },
  error: { code?: string | null; message?: string | null } | null | undefined,
): void {
  console.error(`[conversations] ${operation} failed`, JSON.stringify({
    correlationId: failure.correlationId,
    code: failure.code,
    reason: failure.reason,
    dbCode: error?.code ?? null,
    dbMessage: (error?.message ?? "").slice(0, 300),
  }));
}

export interface InitialConversation {
  conversation: ConversationRow;
  message: ConversationMessageRow;
  reused: boolean;
  clientRequestId: string;
  preferredProjectType: "website" | "android";
}

export interface AppendedConversationMessage extends ConversationMessageRow {
  clientMessageId: string | null;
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
  preferredProjectType?: "website" | "android";
}, supabase?: SupabaseClient | null): Promise<ConversationStoreResult<InitialConversation>> {
  const db = await client(supabase);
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
    // No error but no row means the RPC did not confirm the write; that is a
    // connectivity/uncertain-outcome case, never a bare UNKNOWN.
    const failure = classifyConversationError(error, newTraceId(), error ? "UNKNOWN" : "CONNECTIVITY");
    logConversationFailure("create_conversation_with_first_message", failure, error);
    emitGenerationEvent("conversation.created", {
      status: "failed",
      reason: failure.reason,
      durationMs,
    });
    return { ok: false, error: failure.error, code: failure.code };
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
      clientMessageId: input.clientRequestId,
    },
    reused: row.reused === true,
    clientRequestId: input.clientRequestId,
    preferredProjectType: input.preferredProjectType ?? "website",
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
  if (error || !data) {
    const failure = classifyConversationError(error, newTraceId());
    logConversationFailure("create_conversation", failure, error);
    return { ok: false, error: failure.error, code: failure.code };
  }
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
  if (error) {
    const failure = classifyConversationError(error, newTraceId());
    logConversationFailure("get_conversation", failure, error);
    return { ok: false, error: failure.error, code: failure.code };
  }
  if (!data) return { ok: false, error: "This conversation could not be found.", code: "NOT_FOUND" };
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
    const failure = classifyConversationError(error, newTraceId());
    logConversationFailure("list_conversations", failure, error);
    emitGenerationEvent("conversation.listed", { status: "failed", reason: failure.reason, durationMs });
    return { ok: false, error: failure.error, code: failure.code };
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
  if (error) {
    const failure = classifyConversationError(error, newTraceId());
    logConversationFailure("list_conversation_messages", failure, error);
    return { ok: false, error: failure.error, code: failure.code };
  }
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
): Promise<ConversationStoreResult<AppendedConversationMessage>> {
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
    const failure = classifyConversationError(error, newTraceId(), error ? "UNKNOWN" : "CONNECTIVITY");
    logConversationFailure("append_conversation_message", failure, error);
    emitGenerationEvent("conversation.message_saved", {
      conversationId,
      status: "failed",
      reason: failure.reason,
      durationMs,
    });
    return { ok: false, error: failure.error, code: failure.code };
  }
  const row = data[0] as Record<string, unknown>;
  emitGenerationEvent("conversation.message_saved", {
    conversationId,
    status: "saved",
    reused: row.reused === true,
    durationMs,
  });
  return { ok: true, data: {
    ...mapMessage(row),
    clientMessageId: (row.client_message_id as string | null) ?? clientMessageId ?? null,
    reused: row.reused === true,
  } };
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
    const failure = classifyConversationError(error, newTraceId());
    logConversationFailure("associate_conversation_project", failure, error);
    return { ok: false, error: failure.error, code: failure.code };
  }
  return { ok: true, data: true };
}
