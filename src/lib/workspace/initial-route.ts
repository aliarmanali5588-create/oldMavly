/**
 * ═══ INITIAL MESSAGE ROUTING (CLIENT-SAFE) ══════════════════════════════════
 *
 * The dashboard composer is the single entry point. This pure classifier
 * decides whether the first message opens a conversation-only workspace or a
 * real project. It mirrors the deterministic safety floor in
 * `src/lib/intelligence/action-router.ts` without importing server code or
 * making a billable model call before the workspace exists.
 *
 * The authoritative semantic routing still happens server-side on every
 * message. This first-pass only decides which workspace state to open; a
 * greeting must never create a project or reserve credits.
 */

import { isSupportedLanguage } from "@/lib/intelligence/languages";

const GREETING = /^\s*(?:hii|hi|hello|hey|yo|namaste|namastey|nmaste|hallo|bonjour|hola|ciao|ol[aá]|merhaba|salam|salut|hej|hei|terve|labas|sveiki|こんにちは|你好|안녕하세요|مرحبا|नमस्ते|హలో|வணக்கம்|ഹലോ)(?![\p{L}\p{N}])[\s!.,?、。！？]*/iu;
const SOCIAL = /^\s*(?:good\s+(?:morning|afternoon|evening)|how are you|what'?s up|sup|thank(?:s| you)|dhanyavaad|shukriya|kya chal raha|kaise ho|kya haal)(?![\p{L}\p{N}])[\s!.,?、。！？]*/iu;
const ABOUT_MAVLY = /^\s*(?:what is mavly|who are you|what can you do|tell me about yourself)(?![\p{L}\p{N}])/iu;

export interface InitialRouteDecision {
  kind: "conversation" | "project";
  language: string | null;
  reason: "greeting" | "social" | "about_mavly" | "build_request";
}

export function routeInitialMessage(message: string, localeHint?: string | null): InitialRouteDecision {
  const text = message.trim();
  const hint = (localeHint ?? "en").toLowerCase().split(/[-_]/)[0] ?? "en";
  const language = isSupportedLanguage(hint) ? hint : "en";
  if (GREETING.test(text)) return { kind: "conversation", language, reason: "greeting" };
  if (SOCIAL.test(text)) return { kind: "conversation", language, reason: "social" };
  if (ABOUT_MAVLY.test(text)) return { kind: "conversation", language, reason: "about_mavly" };
  return { kind: "project", language, reason: "build_request" };
}
