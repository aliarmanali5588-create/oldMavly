/**
 * Versioned, language-independent intent and action contracts.
 *
 * These are pure types and guards. The actual semantic classification is done
 * by the configured engineering model; nothing here routes on English keywords.
 */

export const INTELLIGENCE_CONTRACT_VERSION = 1;

export const ACTION_KINDS = [
  "CHAT",
  "CLARIFY",
  "CREATE_PROJECT",
  "MODIFY_PROJECT",
  "DEBUG_PROJECT",
  "EXPLAIN",
  "PROJECT_QUESTION",
  "OTHER_SUPPORTED_ACTION",
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/** Actions that must never admit a generation run or reserve generation credits. */
export const CONVERSATIONAL_ACTIONS: readonly ActionKind[] = ["CHAT", "CLARIFY"];

export function isActionKind(value: unknown): value is ActionKind {
  return typeof value === "string" && (ACTION_KINDS as readonly string[]).includes(value);
}

export function isConversationalAction(action: ActionKind): boolean {
  return CONVERSATIONAL_ACTIONS.includes(action);
}

export interface LanguageUnderstanding {
  /** BCP-47-like language code from the canonical catalogue. */
  detectedCode: string;
  /** Best-effort confidence in [0, 1]; low confidence must trigger clarification. */
  confidence: number;
  script: string;
  /** True when the user wrote a language in another script's Latin transliteration. */
  transliterated: boolean;
  mixedLanguage: boolean;
  /** Conversation reply language; independent of website content language. */
  conversationCode: string;
  /** Language requested for generated website content. */
  websiteCode: string;
}

export interface UserIntent {
  version: 1;
  /** Authoritative original input; never replaced by a translation. */
  originalMessage: string;
  action: ActionKind;
  actionConfidence: number;
  language: LanguageUnderstanding;
  goal: string;
  requirements: string[];
  constraints: string[];
  missingInformation: string[];
  needsClarification: boolean;
  clarificationQuestion: string | null;
  projectId: string | null;
  proposedAction: string;
}

export interface IntentDecision {
  ok: true;
  intent: UserIntent;
  /** True when the decision came from a deterministic fallback, not the model. */
  fallback: boolean;
  reason: string | null;
}

export interface IntentFailure {
  ok: false;
  reason: string;
}

export type IntentResult = IntentDecision | IntentFailure;

export function clampConfidence(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

export function normalizeIntent(value: unknown, originalMessage: string): IntentResult {
  if (!value || typeof value !== "object") return { ok: false, reason: "intent_not_object" };
  const candidate = value as Record<string, unknown>;
  const action = candidate.action;
  if (!isActionKind(action)) return { ok: false, reason: "invalid_action" };

  const rawLanguage = candidate.language && typeof candidate.language === "object"
    ? candidate.language as Record<string, unknown>
    : {};
  const detectedCode = typeof rawLanguage.detectedCode === "string" ? rawLanguage.detectedCode.toLowerCase() : "en";
  const conversationCode = typeof rawLanguage.conversationCode === "string" ? rawLanguage.conversationCode.toLowerCase() : detectedCode;
  const websiteCode = typeof rawLanguage.websiteCode === "string" ? rawLanguage.websiteCode.toLowerCase() : detectedCode;
  const stringList = (input: unknown): string[] =>
    Array.isArray(input) ? input.filter((item): item is string => typeof item === "string").slice(0, 20) : [];

  const intent: UserIntent = {
    version: 1,
    originalMessage,
    action,
    actionConfidence: clampConfidence(candidate.actionConfidence),
    language: {
      detectedCode,
      confidence: clampConfidence(rawLanguage.confidence),
      script: typeof rawLanguage.script === "string" ? rawLanguage.script : "Latn",
      transliterated: rawLanguage.transliterated === true,
      mixedLanguage: rawLanguage.mixedLanguage === true,
      conversationCode,
      websiteCode,
    },
    goal: typeof candidate.goal === "string" ? candidate.goal.slice(0, 2_000) : "",
    requirements: stringList(candidate.requirements),
    constraints: stringList(candidate.constraints),
    missingInformation: stringList(candidate.missingInformation),
    needsClarification: candidate.needsClarification === true || action === "CLARIFY",
    clarificationQuestion: typeof candidate.clarificationQuestion === "string"
      ? candidate.clarificationQuestion.slice(0, 1_000)
      : null,
    projectId: typeof candidate.projectId === "string" ? candidate.projectId : null,
    proposedAction: typeof candidate.proposedAction === "string" ? candidate.proposedAction.slice(0, 2_000) : "",
  };
  return { ok: true, intent, fallback: false, reason: null };
}
