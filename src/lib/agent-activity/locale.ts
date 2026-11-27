/**
 * Trusted run-locale resolution.
 *
 * ⚠️ The locale is captured ONCE, at run start, from the persisted conversation
 * record identified by the server-side idempotency key. A client-supplied
 * locale is never accepted here. Once written, the row is immutable: retries,
 * worker restarts, refresh and reconnect all read the same value.
 *
 * Migration 80 is required. If it is absent, the resolver degrades honestly to
 * the conversation's own stored value at emit time and never invents a locale.
 */

import { createSupabaseWorkerClient } from "@/lib/supabase/worker";
import { SUPPORTED_LANGUAGES, isSupportedLanguage } from "@/lib/intelligence/languages";

export type RunLocaleSource = "conversation" | "detected" | "default";

export interface RunLocale {
  locale: string;
  conversationId: string | null;
  source: RunLocaleSource;
}

export type RunLocaleResult =
  | { ok: true; data: RunLocale }
  | { ok: false; error: string; code: "MIGRATION_REQUIRED" | "UNAVAILABLE" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Normalize a stored locale to one of Mavly's 114 supported codes. */
export function normalizeRunLocale(value: string | null | undefined): string {
  const code = (value ?? "").toLowerCase().split(/[-_]/)[0] ?? "";
  if (isSupportedLanguage(code)) return code;
  return "en";
}

/**
 * Capture the immutable locale for a run. Called by the trusted launch handler
 * after the run row exists. `conversationId` is resolved from the client
 * request id, which is the persisted first-message idempotency key — not a
 * value the browser can choose freely.
 */
export async function captureRunLocale(input: {
  runId: string;
  conversationId: string | null;
  locale: string | null | undefined;
}): Promise<RunLocaleResult> {
  const client = createSupabaseWorkerClient();
  if (!client) return { ok: false, error: "trusted execution client unavailable", code: "UNAVAILABLE" };

  const locale = normalizeRunLocale(input.locale);
  const source: RunLocaleSource = input.conversationId ? "conversation" : locale === "en" ? "default" : "detected";
  const { error } = await client.from("agent_activity_run_locales").upsert(
    {
      run_id: input.runId,
      locale,
      conversation_id: input.conversationId,
      source,
    },
    { onConflict: "run_id", ignoreDuplicates: true },
  );
  if (error) {
    const code = error.code === "42P01" || error.code === "42703" ? "MIGRATION_REQUIRED" : "UNAVAILABLE";
    return { ok: false, error: error.message, code };
  }
  return { ok: true, data: { locale, conversationId: input.conversationId, source } };
}

/** Read the immutable locale. Never falls back to a client value. */
export async function readRunLocale(runId: string): Promise<RunLocaleResult> {
  const client = createSupabaseWorkerClient();
  if (!client) return { ok: false, error: "trusted execution client unavailable", code: "UNAVAILABLE" };
  const { data, error } = await client
    .from("agent_activity_run_locales")
    .select("locale,conversation_id,source")
    .eq("run_id", runId)
    .maybeSingle();
  if (error) {
    const code = error.code === "42P01" || error.code === "42703" ? "MIGRATION_REQUIRED" : "UNAVAILABLE";
    return { ok: false, error: error.message, code };
  }
  if (!data) return { ok: false, error: "no captured locale for this run", code: "UNAVAILABLE" };
  return {
    ok: true,
    data: {
      locale: normalizeRunLocale(data.locale as string),
      conversationId: typeof data.conversation_id === "string" ? data.conversation_id : null,
      source: (data.source as RunLocaleSource) ?? "default",
    },
  };
}

/** Resolve the conversation id from a persisted first-message idempotency key. */
export async function findConversationByClientMessageId(
  clientMessageId: string | null | undefined,
): Promise<string | null> {
  if (!clientMessageId || !UUID.test(clientMessageId)) return null;
  const client = createSupabaseWorkerClient();
  if (!client) return null;
  const { data, error } = await client
    .from("conversation_messages")
    .select("conversation_id")
    .eq("client_message_id", clientMessageId)
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  return typeof data.conversation_id === "string" ? data.conversation_id : null;
}

/** Exposed for tests and completeness checks. */
export const SUPPORTED_LOCALE_CODES = SUPPORTED_LANGUAGES.map((language) => language.code);
