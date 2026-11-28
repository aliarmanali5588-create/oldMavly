/**
 * ═══ LEGACY PERSISTED RULES CLEANUP ═══════════════════════════════════════════
 *
 * `.mavly/.agentrules.md` used to be seeded into every website project. Mavly now
 * supplies the policy internally, so the persisted entry is removed. This module
 * exists only for that exact, idempotent cleanup and for regression tests. It is
 * PURE: no Supabase, provider or Node-only import.
 */

/** The exact legacy path. Never used for prefix, suffix or fragment matching. */
export const LEGACY_AGENT_RULES_PATH = ".mavly/.agentrules.md";

/**
 * Return only exact matches of the legacy path. A differently-cased path, a
 * nested lookalike or a filename fragment is deliberately NOT included: cleanup
 * must never remove an unrelated user file.
 */
export function legacyAgentRulesDeletions(
  files: readonly { path: string }[],
): string[] {
  return [
    ...new Set(
      files
        .filter((file) => file && file.path === LEGACY_AGENT_RULES_PATH)
        .map((file) => file.path),
    ),
  ];
}
