"use client";

import { useReducedMotion } from "framer-motion";

/**
 * ═══ ONE ANSWER TO "SHOULD THIS MOVE?" ══════════════════════════════════════
 *
 * Every animated surface in the generation UI asks this hook rather than reading a
 * media query itself, so the whole canvas settles together. `useReducedMotion` is
 * Framer's own subscription — it re-renders when the OS preference changes instead
 * of sampling once on mount.
 *
 * ⚠️ `null` IS NOT `false`. Framer returns `null` until it has read the query, and
 * treating "not yet known" as "motion is fine" would start an animation we then
 * have to cancel. Callers treat `true` as "still", everything else as "animate".
 */
export function useReducedMotionSafe(): boolean {
  return useReducedMotion() === true;
}
