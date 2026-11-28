/**
 * ═══ SHARED MULTILINGUAL TEXT MATCHING ══════════════════════════════════════
 *
 * One deterministic, dependency-free normalization/tokenization policy used by
 * BOTH the generation intent classifier and the authoritative project scope
 * guard. It is deliberately tiny: the two modules must agree on what a "word"
 * is, but each keeps its own vocabulary and its own decisions.
 *
 * ⚠️ INDIC MARKS ARE PART OF A WORD. Devanagari vowel signs and viramas are
 * Unicode marks (Mn/Mc), not letters. Tokenizing on letters+numbers alone would
 * split "लॉगिन" into "ल", "ग", "न" and no Hindi term could ever match. The
 * token class therefore includes `\p{M}`.
 *
 * ⚠️ ONLY LATIN DIACRITICS ARE FOLDED. Decomposing and stripping every combining
 * mark would destroy Hindi orthography. U+0300–U+036F is the Latin combining
 * block, so "botón" becomes "boton" while "वेबसाइट" is untouched.
 *
 * Nothing here allocates global state or performs I/O, so both classifiers stay
 * pure and unit-testable without a provider, database or file system.
 */

const LATIN_COMBINING_MARKS = /[\u0300-\u036F]/g;
const TOKEN_SEPARATOR = /[^\p{L}\p{M}\p{N}]+/u;

/** Case-folded, accent-folded text. Safe for Devanagari and CJK. */
export function normalizeMultilingualText(value: string): string {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFD")
    .replace(LATIN_COMBINING_MARKS, "")
    .normalize("NFC");
}

/** Unicode words. Input must already be normalized. */
export function tokenizeMultilingualText(normalized: string): string[] {
  return normalized.split(TOKEN_SEPARATOR).filter(Boolean);
}

/** True when `parts` occurs as a consecutive run of `tokens`. */
export function containsTokenSequence(
  tokens: readonly string[],
  parts: readonly string[],
): boolean {
  if (parts.length === 0 || parts.length > tokens.length) return false;
  outer: for (let i = 0; i <= tokens.length - parts.length; i += 1) {
    for (let j = 0; j < parts.length; j += 1) {
      if (tokens[i + j] !== parts[j]) continue outer;
    }
    return true;
  }
  return false;
}

/** Normalize a term (word or phrase) into its token sequence. */
export function normalizeTerm(term: string): string[] {
  return tokenizeMultilingualText(normalizeMultilingualText(term));
}

/**
 * Whole-token phrase match. This replaces ASCII-only regex boundaries, so a
 * term never matches inside an unrelated word ("auth" is not "author") and a
 * hyphenated term ("multi-tenant") matches its spaced form too.
 */
export function containsTerm(
  tokens: readonly string[],
  term: string,
): boolean {
  return containsTokenSequence(tokens, normalizeTerm(term));
}
