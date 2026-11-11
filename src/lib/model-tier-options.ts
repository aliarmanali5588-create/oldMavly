/**
 * ═══ WHICH MODEL TIERS A PICKER MAY OFFER ═══════════════════════════════════
 *
 * Client-safe on purpose: the composer must render only choices the server can
 * honour. The authoritative decision lives in `src/lib/ai/model-tiers.ts`; this
 * module is the browser's copy of that capability list, and a unit test asserts
 * the two never drift.
 *
 * ⚠️ A TIER IS ONLY LISTED WHEN A VERIFIED CATALOG ENTRY EXISTS FOR IT. Today
 * the catalog has one verified app-generation model, so `normal` and
 * `expensive` are deliberately absent instead of being shown and then refused
 * (or, worse, silently routed to a different model). Adding a verified
 * specialist generation model is a two-line change here plus the server map.
 *
 * Legacy `opus` / `sonnet` were never catalog entries — they were inherited
 * labels that no server code has ever read — so no legacy model choice is
 * offered either.
 */

export const MODEL_TIER_IDS = ["auto", "cheap", "normal", "expensive"] as const;

/** Tiers backed by a verified, task-eligible generation model. */
export const SUPPORTED_MODEL_TIERS = ["auto", "cheap"] as const;

export type SelectableModelTier = (typeof SUPPORTED_MODEL_TIERS)[number];

/** Legacy model labels that are real catalog-backed choices (none today). */
export const LEGACY_MODEL_CHOICES: readonly ("sonnet" | "opus")[] = [];

export function isSupportedModelTier(value: unknown): value is SelectableModelTier {
  return (
    typeof value === "string" &&
    (SUPPORTED_MODEL_TIERS as readonly string[]).includes(value)
  );
}
