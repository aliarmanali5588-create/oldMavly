/**
 * ═══ SOURCE COMPLETENESS — A HALF FILE IS NOT A FILE ════════════════════════
 *
 * The transport already refuses `finish_reason: "length"`, a cancelled stream and
 * a premature EOF. It cannot refuse a response that ended cleanly with valid JSON
 * whose `content` string is itself incomplete:
 *
 *     {"files":[{"path":"app/page.tsx","content":"export default function Page() {"}]}
 *
 * That is valid JSON, a `stop` finish reason, and a broken file. Only
 * `preview.html` had a structural check, so every other source type could be
 * persisted as "completed" while truncated.
 *
 * ═══ WHY THIS IS A SCANNER AND NOT A COMPILER ═══════════════════════════════
 *
 * `typescript` is a devDependency in this repository, so importing the compiler
 * API into the generation server would break a production install. This module
 * therefore has no dependencies and does no parsing of its own semantics: it
 * tracks only bracket balance, string/comment/template state and a few
 * file-type-specific terminal conditions.
 *
 * ═══ WHAT IT DELIBERATELY DOES NOT DO ══════════════════════════════════════
 *
 * It is not a type checker and not a linter. A file that passes here may still
 * have missing imports, undefined identifiers or broken logic; those belong to
 * dependency validation and the sandbox build. The only question answered here
 * is: "did the model stop mid-token?" A false negative (accepting a subtly
 * incomplete file) is acceptable; a false positive (rejecting valid code) is
 * not, because it would burn a recovery attempt on a good file.
 *
 * Pure: no network, no clock, no filesystem.
 */

export type SourceCompletenessProblem =
  | "unbalanced_brackets"
  | "unterminated_string"
  | "unterminated_comment"
  | "unterminated_template"
  | "unterminated_regex"
  | "invalid_json"
  | "empty_content";

export interface SourceCompletenessResult {
  ok: boolean;
  problem: SourceCompletenessProblem | null;
  /** Human-readable detail, safe to show in a generation failure message. */
  detail: string | null;
}

const OK: SourceCompletenessResult = { ok: true, problem: null, detail: null };

function fail(
  problem: SourceCompletenessProblem,
  detail: string,
): SourceCompletenessResult {
  return { ok: false, problem, detail };
}

/** File types whose brackets and strings are meaningful to scan. */
const SCANNED_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "mts",
  "cts",
  "css",
  "scss",
  "sass",
  "less",
]);

/** Files that are data, not code: strict JSON parsing is the right check. */
const JSON_EXTENSIONS = new Set(["json"]);

/** HTML-family files keep their existing dedicated validators. */
const HTML_EXTENSIONS = new Set(["html", "htm"]);

export function extensionOf(path: string): string {
  const clean = path.split("?")[0] ?? path;
  const dot = clean.lastIndexOf(".");
  if (dot < 0) return "";
  return clean.slice(dot + 1).toLowerCase();
}

/**
 * Skip a quoted string starting at `start` (the opening quote).
 * Returns the index of the closing quote, or -1 when the file ends first.
 */
function skipQuoted(
  source: string,
  start: number,
  quote: string,
): { end: number; terminated: boolean } {
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === quote) return { end: index, terminated: true };
    /**
     * A raw newline inside a single- or double-quoted string is a syntax error
     * in JS/TS/CSS, and is the clearest signal that the model stopped mid-string.
     */
    if (char === "\n") return { end: index, terminated: false };
    index += 1;
  }
  return { end: source.length, terminated: false };
}

/**
 * Skip a template literal starting at `start` (the opening backtick).
 * Handles `${ ... }` nesting so a brace inside an interpolation is not counted
 * as a structural brace.
 */
function skipTemplate(
  source: string,
  start: number,
): { end: number; terminated: boolean } {
  let index = start + 1;
  let depth = 0;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (depth === 0 && char === "`") return { end: index, terminated: true };
    if (char === "$" && source[index + 1] === "{") {
      depth += 1;
      index += 2;
      continue;
    }
    if (depth > 0 && char === "}") {
      depth -= 1;
      index += 1;
      continue;
    }
    index += 1;
  }
  return { end: source.length, terminated: false };
}

/**
 * Decide whether a `/` at `index` starts a regular expression rather than a
 * division. Only the previous significant character is inspected, which is the
 * standard heuristic and is sufficient because a misread regex is skipped as
 * ordinary code, not treated as an error.
 *
 * ⚠️ `<` IS DELIBERATELY ABSENT. A regex can never legally follow it, and JSX
 * closing tags (`</div>`) put exactly that pair in front of every `/`. Including
 * it made every component with a closing tag look like an unterminated regex —
 * a false positive that would reject valid generated code.
 */
function regexCanStartAfter(previous: string): boolean {
  if (!previous) return true;
  return "([{,;:=!&|?+-*%~^>".includes(previous);
}

function skipRegex(
  source: string,
  start: number,
): { end: number; terminated: boolean } {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "\n") return { end: index, terminated: false };
    if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
    else if (char === "/" && !inClass) {
      // Consume flags.
      let end = index + 1;
      while (end < source.length && /[a-z]/i.test(source[end] ?? "")) end += 1;
      return { end: end - 1, terminated: true };
    }
    index += 1;
  }
  return { end: source.length, terminated: false };
}

const OPENERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSERS = new Set([")", "]", "}"]);

/**
 * Scan a JS/TS/CSS-family file for structural truncation.
 *
 * Deliberately lenient: an unmatched CLOSING bracket is ignored (it is a syntax
 * error for the build to report, not evidence of truncation), and only a
 * remaining OPEN bracket, an unterminated string/comment/template or an
 * unterminated regex counts as incomplete.
 */
function scanCode(source: string): SourceCompletenessResult {
  const stack: string[] = [];
  let index = 0;
  let previousSignificant = "";

  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];

    // Line comment.
    if (char === "/" && next === "/") {
      const newline = source.indexOf("\n", index);
      if (newline < 0) return OK; // A trailing line comment is a complete file.
      index = newline + 1;
      continue;
    }

    // Block comment.
    if (char === "/" && next === "*") {
      const close = source.indexOf("*/", index + 2);
      if (close < 0) {
        return fail("unterminated_comment", "the file ends inside a /* */ comment");
      }
      index = close + 2;
      continue;
    }

    // Strings.
    if (char === '"' || char === "'") {
      const skipped = skipQuoted(source, index, char);
      if (!skipped.terminated) {
        return fail(
          "unterminated_string",
          `the file ends inside a ${char === '"' ? "double" : "single"}-quoted string`,
        );
      }
      index = skipped.end + 1;
      previousSignificant = char;
      continue;
    }

    // Template literal.
    if (char === "`") {
      const skipped = skipTemplate(source, index);
      if (!skipped.terminated) {
        return fail("unterminated_template", "the file ends inside a template literal");
      }
      index = skipped.end + 1;
      previousSignificant = "`";
      continue;
    }

    // Regular expression literal (only where one can legally start).
    if (char === "/" && regexCanStartAfter(previousSignificant)) {
      const skipped = skipRegex(source, index);
      if (!skipped.terminated) {
        return fail("unterminated_regex", "the file ends inside a regular expression");
      }
      index = skipped.end + 1;
      previousSignificant = "/";
      continue;
    }

    if (OPENERS[char]) {
      stack.push(OPENERS[char]!);
      previousSignificant = char;
      index += 1;
      continue;
    }
    if (CLOSERS.has(char)) {
      if (stack.length > 0 && stack[stack.length - 1] === char) stack.pop();
      previousSignificant = char;
      index += 1;
      continue;
    }

    if (!/\s/.test(char)) previousSignificant = char;
    index += 1;
  }

  if (stack.length > 0) {
    return fail(
      "unbalanced_brackets",
      `the file ends with ${stack.length} unclosed bracket(s) (expected ${stack.join("")})`,
    );
  }
  return OK;
}

/**
 * The single entry point. Unknown extensions are accepted: this module exists to
 * catch truncation in the types Mavly generates, not to police the file set.
 */
export function sourceCompletenessProblem(
  path: string,
  content: string,
): SourceCompletenessResult {
  if (content.trim().length === 0) {
    return fail("empty_content", "the file is empty");
  }

  const extension = extensionOf(path);

  if (JSON_EXTENSIONS.has(extension)) {
    try {
      JSON.parse(content);
      return OK;
    } catch {
      return fail("invalid_json", "the file is not valid JSON");
    }
  }

  if (SCANNED_EXTENSIONS.has(extension)) {
    return scanCode(content);
  }

  if (HTML_EXTENSIONS.has(extension)) {
    /**
     * HTML keeps its existing dedicated validator (`previewDocumentProblem` for
     * the preview). A generic HTML scan here would duplicate it and risk
     * disagreeing with it, so this module only refuses an obviously empty file.
     */
    return OK;
  }

  return OK;
}

/** Convenience predicate for call sites that only need a boolean. */
export function isCompleteSource(path: string, content: string): boolean {
  return sourceCompletenessProblem(path, content).ok;
}
