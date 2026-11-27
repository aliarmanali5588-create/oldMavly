/**
 * Deterministic localized activity messages.
 *
 * ⚠️ There is NO translation model call. The stable `messageKey` from the event
 * is resolved to a template for the conversation's language. Technical values
 * (file paths, package names, commands, counts) are interpolated verbatim and
 * are never translated.
 *
 * ⚠️ HONESTY: Mavly's 114-language catalogue drives AI conversation language,
 * but the UI dictionary in `src/i18n` is English-only. Providing fabricated
 * "translations" for 113 languages would be a lie. This module therefore has
 * real templates for the languages with established UI copy plus Hindi (the
 * existing activity-label precedent), and an explicit, visible fallback for
 * every other supported language. `activityMessage()` reports whether the
 * template was genuinely localized so the UI can be honest about it.
 */

import { languageInfo } from "@/lib/intelligence/languages";

export const ACTIVITY_MESSAGE_KEYS = [
  "request_received",
  "intent_resolved",
  "scope_resolved",
  "plan_created",
  "execution_started",
  "context_retrieval_started",
  "context_retrieval_completed",
  "file_write_started",
  "file_write_completed",
  "file_deleted",
  "provider_request_started",
  "provider_response_received",
  "generation_batch_started",
  "generation_batch_completed",
  "generation_checkpoint_saved",
  "issue_detected",
  "repair_started",
  "repair_completed",
  "repair_failed",
  "retry_started",
  "validation_started",
  "validation_completed",
  "validation_failed",
  "execution_completed",
  "execution_failed",
  "execution_blocked",
] as const;

export type ActivityMessageKey = (typeof ACTIVITY_MESSAGE_KEYS)[number];

type Templates = Record<ActivityMessageKey, string>;

const en: Templates = {
  request_received: "Request received.",
  intent_resolved: "Identified this as a {target} request.",
  scope_resolved: "Scope resolved: {count} relevant files.",
  plan_created: "Implementation plan ready with {count} steps.",
  execution_started: "Starting execution.",
  context_retrieval_started: "Retrieving relevant project context.",
  context_retrieval_completed: "Retrieved {count} relevant files.",
  file_write_started: "Updating {path}.",
  file_write_completed: "Updated {path}.",
  file_deleted: "Removed {path}.",
  provider_request_started: "Sending generation request {attempt}.",
  provider_response_received: "Received generation response {attempt}.",
  generation_batch_started: "Generating batch {batch} of {total}.",
  generation_batch_completed: "Completed batch {batch} of {total}.",
  generation_checkpoint_saved: "Saved a checkpoint after {count} files.",
  issue_detected: "Issue detected: {reason}.",
  repair_started: "Starting a repair attempt.",
  repair_completed: "Repair completed.",
  repair_failed: "Repair did not succeed.",
  retry_started: "Retrying attempt {attempt}.",
  validation_started: "Running validation.",
  validation_completed: "Validation passed.",
  validation_failed: "Validation failed: {reason}.",
  execution_completed: "Task completed.",
  execution_failed: "Task failed: {reason}.",
  execution_blocked: "Execution blocked: {reason}.",
};

/** Hindi templates follow the existing `src/lib/workspace/activity.ts` precedent. */
const hi: Templates = {
  request_received: "Aapki request mil gayi.",
  intent_resolved: "Yeh {target} request hai.",
  scope_resolved: "Scope tay ho gaya: {count} relevant files.",
  plan_created: "Implementation plan tayyar hai: {count} steps.",
  execution_started: "Kaam shuru kar raha hoon.",
  context_retrieval_started: "Zaroori project context le raha hoon.",
  context_retrieval_completed: "{count} relevant files mil gaye.",
  file_write_started: "{path} update kar raha hoon.",
  file_write_completed: "{path} update ho gaya.",
  file_deleted: "{path} hata diya.",
  provider_request_started: "Generation request {attempt} bhej raha hoon.",
  provider_response_received: "Generation response {attempt} mil gaya.",
  generation_batch_started: "Batch {batch} of {total} generate kar raha hoon.",
  generation_batch_completed: "Batch {batch} of {total} pura hua.",
  generation_checkpoint_saved: "{count} files ke baad checkpoint save kiya.",
  issue_detected: "Samasya mili: {reason}.",
  repair_started: "Repair attempt shuru kar raha hoon.",
  repair_completed: "Repair pura hua.",
  repair_failed: "Repair safal nahi hua.",
  retry_started: "Attempt {attempt} dobara kar raha hoon.",
  validation_started: "Validation chala raha hoon.",
  validation_completed: "Validation passed.",
  validation_failed: "Validation fail hua: {reason}.",
  execution_completed: "Kaam pura hua.",
  execution_failed: "Kaam fail hua: {reason}.",
  execution_blocked: "Kaam ruk gaya: {reason}.",
};

const es: Templates = {
  request_received: "Solicitud recibida.",
  intent_resolved: "Identificada como una solicitud de {target}.",
  scope_resolved: "Alcance definido: {count} archivos relevantes.",
  plan_created: "Plan de implementación listo con {count} pasos.",
  execution_started: "Iniciando la ejecución.",
  context_retrieval_started: "Recuperando el contexto relevante del proyecto.",
  context_retrieval_completed: "Se recuperaron {count} archivos relevantes.",
  file_write_started: "Actualizando {path}.",
  file_write_completed: "{path} actualizado.",
  file_deleted: "{path} eliminado.",
  provider_request_started: "Enviando la solicitud de generación {attempt}.",
  provider_response_received: "Respuesta de generación {attempt} recibida.",
  generation_batch_started: "Generando el lote {batch} de {total}.",
  generation_batch_completed: "Lote {batch} de {total} completado.",
  generation_checkpoint_saved: "Punto de control guardado tras {count} archivos.",
  issue_detected: "Problema detectado: {reason}.",
  repair_started: "Iniciando un intento de reparación.",
  repair_completed: "Reparación completada.",
  repair_failed: "La reparación no tuvo éxito.",
  retry_started: "Reintentando el intento {attempt}.",
  validation_started: "Ejecutando la validación.",
  validation_completed: "Validación superada.",
  validation_failed: "Validación fallida: {reason}.",
  execution_completed: "Tarea completada.",
  execution_failed: "Tarea fallida: {reason}.",
  execution_blocked: "Ejecución bloqueada: {reason}.",
};

const TEMPLATES: Record<string, Templates> = { en, hi, es };

export interface ActivityMessage {
  text: string;
  /** True only when a real template exists for the selected language. */
  localized: boolean;
  /** The language actually used for the template. */
  usedLanguage: string;
}

/** Resolve a message key into the conversation language. */
export function activityMessage(
  key: ActivityMessageKey,
  language: string | null | undefined,
  params: Record<string, string | number> = {},
): ActivityMessage {
  const code = (language ?? "en").toLowerCase().split(/[-_]/)[0] || "en";
  const templateSet = TEMPLATES[code];
  const usedLanguage = templateSet ? code : "en";
  const template = (templateSet ?? en)[key] ?? en[key];
  let text = template;
  for (const [name, value] of Object.entries(params)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return {
    text,
    localized: Boolean(templateSet),
    usedLanguage,
  };
}

/** Whether a genuine template exists, used by the completeness test. */
export function hasActivityTemplates(code: string): boolean {
  return Boolean(TEMPLATES[code.toLowerCase().split(/[-_]/)[0]]);
}

/** RTL comes from the existing 114-language catalogue, never from a guess. */
export function activityDirection(language: string | null | undefined): "ltr" | "rtl" {
  const code = (language ?? "en").toLowerCase().split(/[-_]/)[0] || "en";
  return languageInfo(code)?.rtl ? "rtl" : "ltr";
}

/** All keys have an English template; this is the completeness invariant. */
export function missingActivityKeys(): ActivityMessageKey[] {
  return ACTIVITY_MESSAGE_KEYS.filter((key) => typeof en[key] !== "string" || en[key].length === 0);
}
