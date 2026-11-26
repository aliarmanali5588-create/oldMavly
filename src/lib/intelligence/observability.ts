/**
 * Retrieval and routing metrics. Pure helpers that produce compact,
 * non-sensitive fields for the existing observability channel.
 */

import type { ContextPlan } from "./context-engine";
import { languageInfo } from "./languages";
import type { RouteResult } from "./action-router";

export interface RetrievalMetrics {
  retrievedFiles: number;
  retrievedBytes: number;
  omittedFiles: number;
  expansionIterations: number;
  contextChars: number;
  routingAction: string;
  routingFallback: boolean;
  detectedLanguage: string;
  responseLanguage: string;
  websiteLanguage: string;
}

export function retrievalMetrics(plan: ContextPlan, route: RouteResult): RetrievalMetrics {
  return {
    retrievedFiles: plan.retrievalMetrics.selectedFiles,
    retrievedBytes: plan.retrievalMetrics.selectedBytes,
    omittedFiles: plan.retrievalMetrics.omittedFiles,
    expansionIterations: plan.expansionIterations,
    contextChars: plan.estimatedChars,
    routingAction: route.intent.action,
    routingFallback: route.fallback,
    detectedLanguage: route.intent.language.detectedCode,
    responseLanguage: route.intent.language.conversationCode,
    websiteLanguage: route.intent.language.websiteCode,
  };
}

export function renderLanguageDirective(route: RouteResult): string {
  const language = route.intent.language;
  const direction = languageInfo(language.conversationCode)?.rtl ? " This language uses right-to-left script; preserve RTL where the UI supports it." : "";
  const transliteration = language.transliterated ? " The user used transliteration; keep a consistent, readable style in the same register." : "";
  return `RESPONSE LANGUAGE: ${language.conversationCode}. Reply naturally in this language for all conversational text, including greetings, questions, progress and errors. Keep code identifiers, file paths and API names unchanged.${direction}${transliteration}\nWEBSITE CONTENT LANGUAGE: ${language.websiteCode}. This is independent of the response language.`;
}
