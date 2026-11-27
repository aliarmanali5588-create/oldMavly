/**
 * ═══ INITIAL MESSAGE ROUTING (CLIENT-SAFE) ══════════════════════════════════
 *
 * The dashboard composer is the single entry point. Every prompt opens the same
 * `/conversation/{id}` workspace; only the server-side intent router decides
 * whether that conversation is later promoted to a project. This classifier
 * reports a language hint and the shape of the first message, never permission
 * to generate.
 */

import { isSupportedLanguage } from "@/lib/intelligence/languages";

const GREETING = /^\s*(?:hii|hi|hello|hey|yo|namaste|namastey|nmaste|hallo|bonjour|hola|ciao|ol[aá]|merhaba|salam|salut|hej|hei|terve|labas|sveiki|こんにちは|你好|안녕하세요|مرحبا|नमस्ते|హలో|வணக்கம்|ഹലോ)(?![\p{L}\p{N}])[\s!.,?、。！？]*/iu;
const SOCIAL = /^\s*(?:good\s+(?:morning|afternoon|evening)|how are you|what'?s up|sup|thank(?:s| you)|dhanyavaad|shukriya|kya chal raha|kaise ho|kya haal)(?![\p{L}\p{N}])[\s!.,?、。！？]*/iu;
const ABOUT_MAVLY = /^\s*(?:what is mavly|who are you|what can you do|tell me about yourself)(?![\p{L}\p{N}])/iu;

export interface InitialRouteDecision {
  /** Every dashboard prompt opens the same conversation workspace. */
  kind: "conversation";
  language: string | null;
  reason: "greeting" | "social" | "about_mavly" | "prompt";
}

export function routeInitialMessage(message: string, localeHint?: string | null): InitialRouteDecision {
  const text = message.trim();
  const hint = (localeHint ?? "en").toLowerCase().split(/[-_]/)[0] ?? "en";
  const language = isSupportedLanguage(hint) ? hint : "en";
  if (GREETING.test(text)) return { kind: "conversation", language, reason: "greeting" };
  if (SOCIAL.test(text)) return { kind: "conversation", language, reason: "social" };
  if (ABOUT_MAVLY.test(text)) return { kind: "conversation", language, reason: "about_mavly" };
  return { kind: "conversation", language, reason: "prompt" };
}
