/**
 * Conversation-only persistence. All reads/writes use the caller's RLS-scoped
 * Supabase client; ownership is enforced by migration 78's policies.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export interface ConversationRow {
  id: string;
  title: string;
  preferredLanguage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationMessageRow {
  id: string;
  author: "user" | "agent";
  message: string;
  messageType: "regular" | "clarify" | "error";
  detectedLanguage: string | null;
  action: string | null;
  createdAt: string;
}

export type ConversationStoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string; code: "UNAVAILABLE" | "NOT_FOUND" | "UNKNOWN" };

async function client(supabase?: SupabaseClient | null): Promise<SupabaseClient | null> {
  if (supabase) return supabase;
  return createSupabaseServerClient();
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
    .select("id,title,preferred_language,created_at,updated_at")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Could not create conversation", code: "UNKNOWN" };
  return { ok: true, data: {
    id: data.id,
    title: data.title,
    preferredLanguage: data.preferred_language ?? null,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
  } };
}

export async function getConversation(
  id: string,
  supabase?: SupabaseClient | null,
): Promise<ConversationStoreResult<ConversationRow>> {
  const db = await client(supabase);
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const { data, error } = await db.from("conversations")
    .select("id,title,preferred_language,created_at,updated_at")
    .eq("id", id)
    .maybeSingle();
  if (error) return { ok: false, error: error.message, code: "UNKNOWN" };
  if (!data) return { ok: false, error: "Conversation not found", code: "NOT_FOUND" };
  return { ok: true, data: {
    id: data.id,
    title: data.title,
    preferredLanguage: data.preferred_language ?? null,
    createdAt: data.created_at,
    updatedAt: data.updated_at,
  } };
}

export async function listConversations(
  supabase?: SupabaseClient | null,
): Promise<ConversationStoreResult<ConversationRow[]>> {
  const db = await client(supabase);
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const { data, error } = await db.from("conversations")
    .select("id,title,preferred_language,created_at,updated_at")
    .order("updated_at", { ascending: false })
    .limit(50);
  if (error) return { ok: false, error: error.message, code: "UNKNOWN" };
  return { ok: true, data: (data ?? []).map((row) => ({
    id: row.id,
    title: row.title,
    preferredLanguage: row.preferred_language ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })) };
}

export async function listConversationMessages(
  conversationId: string,
  supabase?: SupabaseClient | null,
): Promise<ConversationStoreResult<ConversationMessageRow[]>> {
  const db = await client(supabase);
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const { data, error } = await db.from("conversation_messages")
    .select("id,author,message,message_type,detected_language,action,created_at")
    .eq("conversation_id", conversationId)
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) return { ok: false, error: error.message, code: "UNKNOWN" };
  return { ok: true, data: (data ?? []).map((row) => ({
    id: row.id,
    author: row.author,
    message: row.message,
    messageType: row.message_type,
    detectedLanguage: row.detected_language ?? null,
    action: row.action ?? null,
    createdAt: row.created_at,
  })) };
}

export async function insertConversationMessage(
  conversationId: string,
  author: "user" | "agent",
  message: string,
  messageType: "regular" | "clarify" | "error",
  detectedLanguage: string | null,
  action: string | null,
  supabase?: SupabaseClient | null,
): Promise<ConversationStoreResult<ConversationMessageRow>> {
  const db = await client(supabase);
  if (!db) return { ok: false, error: "Supabase is not configured", code: "UNAVAILABLE" };
  const { data, error } = await db.from("conversation_messages")
    .insert({
      conversation_id: conversationId,
      author,
      message: message.slice(0, 32_000),
      message_type: messageType,
      detected_language: detectedLanguage,
      action,
    })
    .select("id,author,message,message_type,detected_language,action,created_at")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Could not save message", code: "UNKNOWN" };
  return { ok: true, data: {
    id: data.id,
    author: data.author,
    message: data.message,
    messageType: data.message_type,
    detectedLanguage: data.detected_language ?? null,
    action: data.action ?? null,
    createdAt: data.created_at,
  } };
}
