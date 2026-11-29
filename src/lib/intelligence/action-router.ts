/**
 * Conversation/action routing.
 *
 * The model supplies semantic classification; this module enforces a
 * deterministic safety floor. Greetings and ordinary conversation can never
 * be routed to generation by a model mistake.
 */

import {
  type ActionKind,
  type IntentResult,
  type LanguageUnderstanding,
  type UserIntent,
  clampConfidence,
  isActionKind,
  normalizeIntent,
} from "./contracts";
import { isSupportedLanguage, LOCALE_LANGUAGE_HINTS } from "./languages";

export interface RouteInput {
  message: string;
  projectId?: string | null;
  localeHint?: string | null;
  modelIntent?: unknown;
  previousRequirements?: readonly string[];
  preferredLanguage?: string | null;
  /**
   * The understanding model could not be resolved or reached.
   *
   * ⚠️ WITHOUT THIS FLAG the deterministic fallback classifies anything that is
   * not a greeting or an explicit clarification request as CREATE_PROJECT — so a
   * provider outage would admit a generation run for an ordinary chat message.
   * When the flag is set the fallback answers CHAT and never allows generation.
   */
  modelUnavailable?: boolean;
}

export interface RouteResult {
  intent: UserIntent;
  fallback: boolean;
  reason: string | null;
  generationAllowed: boolean;
}

const GREETING_PATTERNS = [
  /^\s*(hi|hello|hey|yo|namaste|namastey|nmaste|hallo|bonjour|hola|ciao|ol[aá]|merhaba|salam|salut|hej|hei|terve|labas|sveiki|こんにちは|你好|안녕하세요|مرحبا|नमस्ते|హలో|வணக்கம்|ഹലോ)\b[\s!.,?]*/iu,
  /^\s*(good\s+(morning|afternoon|evening)|how are you|what'?s up|sup)\b[\s!.,?]*/iu,
];

const CHAT_QUESTION_PATTERNS = [
  /^\s*(what is mavly|who are you|what can you do|tell me about yourself)\b/iu,
  /^\s*(thank(s| you)|thanks a lot|dhanyavaad|shukriya)\b/iu,
];

const CLARIFY_PATTERNS = [
  /^\s*i want (a|an|to build|to create)\b/iu,
  /^\s*(mujhe|mujhko|main|m[iī]\s*want).*\b(website|site|app|chahiye|chaahiye|banwan|banana)\b/iu,
];

const GENERATION_ACTIONS: readonly ActionKind[] = [
  "CREATE_PROJECT", "MODIFY_PROJECT", "DEBUG_PROJECT", "OTHER_SUPPORTED_ACTION",
];

function defaultLanguage(input: RouteInput): LanguageUnderstanding {
  const hint = (input.localeHint ?? "en").toLowerCase().split(/[-_]/)[0];
  const fromHint = LOCALE_LANGUAGE_HINTS[hint] ?? "en";
  const code = input.preferredLanguage && isSupportedLanguage(input.preferredLanguage)
    ? input.preferredLanguage.toLowerCase() : fromHint;
  return {
    detectedCode: code,
    confidence: 0.4,
    script: "Latn",
    transliterated: false,
    mixedLanguage: false,
    conversationCode: code,
    websiteCode: code,
  };
}

function deterministicIntent(input: RouteInput, language: LanguageUnderstanding, reason: string): UserIntent {
  const message = input.message.trim();
  const greeting = GREETING_PATTERNS.some((pattern) => pattern.test(message));
  const chatQuestion = CHAT_QUESTION_PATTERNS.some((pattern) => pattern.test(message));
  const clarify = CLARIFY_PATTERNS.some((pattern) => pattern.test(message));
  const action: ActionKind = greeting || chatQuestion ? "CHAT" : clarify ? "CLARIFY" : "CREATE_PROJECT";
  return {
    version: 1,
    originalMessage: message,
    action,
    actionConfidence: action === "CREATE_PROJECT" ? 0.5 : 0.9,
    language,
    goal: action === "CHAT" ? "Respond conversationally" : action === "CLARIFY" ? "Collect missing requirements" : "Create the requested application",
    requirements: [],
    constraints: [],
    missingInformation: action === "CLARIFY" ? ["online ordering, reservations, or menu-only", "payment method"] : [],
    needsClarification: action === "CLARIFY",
    clarificationQuestion: action === "CLARIFY" ? "What should visitors be able to do, and what content should the site include?" : null,
    projectId: input.projectId ?? null,
    proposedAction: action === "CHAT" ? "Reply in the conversation language" : action === "CLARIFY" ? "Ask one useful question" : "Use the existing generation pipeline",
  };
}

export function routeAction(input: RouteInput): RouteResult {
  const message = input.message.trim();
  const language = defaultLanguage(input);
  const normalized: IntentResult = input.modelIntent ? normalizeIntent(input.modelIntent, message) : { ok: false, reason: "no_model_intent" };
  const modelIntent = normalized.ok ? normalized.intent : null;

  if (modelIntent) {
    language.detectedCode = modelIntent.language.detectedCode || language.detectedCode;
    language.conversationCode = modelIntent.language.conversationCode || language.detectedCode;
    language.websiteCode = modelIntent.language.websiteCode || language.detectedCode;
    language.confidence = clampConfidence(modelIntent.language.confidence);
    language.script = modelIntent.language.script || language.script;
    language.transliterated = modelIntent.language.transliterated;
    language.mixedLanguage = modelIntent.language.mixedLanguage;

    const greeting = GREETING_PATTERNS.some((pattern) => pattern.test(message));
    const chatQuestion = CHAT_QUESTION_PATTERNS.some((pattern) => pattern.test(message));
    if ((greeting || chatQuestion) && modelIntent.action !== "CHAT" && modelIntent.action !== "CLARIFY") {
      const safe = deterministicIntent(input, language, "greeting_safety_floor");
      return { intent: safe, fallback: true, reason: "greeting_safety_floor", generationAllowed: false };
    }
    if (modelIntent.needsClarification && modelIntent.action === "CREATE_PROJECT" && !modelIntent.requirements.length) {
      const safe = { ...modelIntent, action: "CLARIFY" as const, needsClarification: true };
      return { intent: safe, fallback: false, reason: "clarification_required", generationAllowed: false };
    }
    const generationAllowed = GENERATION_ACTIONS.includes(modelIntent.action);
    return { intent: modelIntent, fallback: false, reason: normalized.reason, generationAllowed };
  }

  const intent = deterministicIntent(input, language, normalized.ok ? "fallback" : normalized.reason ?? "fallback");
  if (input.modelUnavailable) {
    /**
     * A provider outage is not a reason to start building. This is the safety
     * floor for the unavailable case: reply conversationally, never generate.
     */
    return {
      intent: {
        ...intent,
        action: "CHAT",
        actionConfidence: 0,
        goal: "Tell the user the assistant model is temporarily unavailable.",
        missingInformation: [],
        needsClarification: false,
        clarificationQuestion: null,
        proposedAction: "Ask the user to retry in a moment.",
      },
      fallback: true,
      reason: "model_unavailable",
      generationAllowed: false,
    };
  }
  return {
    intent,
    fallback: true,
    reason: normalized.ok ? "fallback" : normalized.reason ?? "fallback",
    generationAllowed: GENERATION_ACTIONS.includes(intent.action),
  };
}

export function isSupportedAction(value: unknown): value is ActionKind {
  return isActionKind(value);
}
