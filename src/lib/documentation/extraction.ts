/**
 * ═══ LIVE DOCUMENTATION — EXTRACTION ════════════════════════════════════════
 *
 * Turns a documentation HTML page into bounded plain text and code examples.
 *
 * ── WHAT THIS IS NOT ────────────────────────────────────────────────────────
 *
 * It is not an HTML parser and it is not a sanitizer for display. It is a
 * text extractor for feeding a model. It never produces markup, so there is nothing
 * downstream that could render retrieved HTML as application HTML — the output type
 * (`DocumentationChunk`) carries strings, not elements.
 *
 * ── WHY A HAND-WRITTEN EXTRACTOR ────────────────────────────────────────────
 *
 * A real DOM parser would be the right tool, but adding one is a dependency decision
 * this subsystem does not need to make: documentation pages are static, and the
 * extraction only has to be good enough to find headings, paragraphs and code. The
 * trade-off is stated plainly: this is a heuristic extractor, and its `warnings`
 * field reports when it produced something suspicious rather than pretending the
 * result is clean.
 *
 * ⚠️ SCRIPTS AND STYLES ARE REMOVED BEFORE ANYTHING ELSE. Their contents are not
 * text and must never reach a model. Nothing here executes anything.
 */

import { createHash } from "node:crypto";

import type { DocumentationChunk } from "./types";

export const MAX_HTML_BYTES = 2_000_000; // 2 MB of markup
export const MAX_TEXT_CHARS = 60_000; // extracted text per page
export const MAX_CHUNK_CHARS = 4_000; // one chunk
export const MAX_CODE_BLOCKS = 40;
export const MAX_CODE_CHARS = 2_000; // per block

export interface ExtractionResult {
  title: string;
  chunks: DocumentationChunk[];
  /** sha256 of the extracted text, for cache validation and dedupe. */
  contentHash: string;
  warnings: string[];
  /** Whether the page was cut short by a cap. */
  truncated: boolean;
}

// ── Entity decoding ─────────────────────────────────────────────────────────

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  laquo: "«",
  raquo: "»",
  ldquo: "“",
  rdquo: "”",
  lsquo: "‘",
  rsquo: "’",
  times: "×",
  middot: "·",
  bull: "•",
  deg: "°",
  plusmn: "±",
  frac12: "½",
  eacute: "é",
  egrave: "è",
  uuml: "ü",
  ouml: "ö",
  auml: "ä",
  ntilde: "ñ",
  ccedil: "ç",
};

export function decodeEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    if (body.startsWith("#")) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named ?? match;
  });
}

// ── Tag stripping ───────────────────────────────────────────────────────────

/** Elements whose entire content is not documentation text. */
const DROPPED_ELEMENTS = [
  "script",
  "style",
  "noscript",
  "iframe",
  "object",
  "embed",
  "svg",
  "canvas",
  "form",
  "nav",
  "header",
  "footer",
  "aside",
  "template",
];

/** Removes an element and everything inside it, including nested same-name tags. */
function stripElement(html: string, tag: string): string {
  const open = new RegExp(`<${tag}\\b[^>]*>`, "gi");
  const close = new RegExp(`</${tag}\\s*>`, "gi");
  let result = html;

  // Bounded loop: a malformed page must not spin forever.
  for (let guard = 0; guard < 200; guard += 1) {
    open.lastIndex = 0;
    const openMatch = open.exec(result);
    if (!openMatch) break;

    const startIndex = openMatch.index;
    close.lastIndex = startIndex + openMatch[0].length;
    const closeMatch = close.exec(result);

    if (!closeMatch) {
      // Unclosed: drop to the end rather than leaving script source in the text.
      result = result.slice(0, startIndex);
      break;
    }
    result = result.slice(0, startIndex) + result.slice(closeMatch.index + closeMatch[0].length);
  }
  return result;
}

function stripComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, " ");
}

// ── Code block extraction ───────────────────────────────────────────────────

interface CodeBlock {
  code: string;
  placeholder: string;
}

function extractCodeBlocks(html: string, warnings: string[]): { html: string; blocks: CodeBlock[] } {
  const blocks: CodeBlock[] = [];
  let index = 0;

  const replaced = html.replace(
    /<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi,
    (_match, inner: string) => {
      if (blocks.length >= MAX_CODE_BLOCKS) {
        warnings.push(`More than ${MAX_CODE_BLOCKS} code blocks; the rest were dropped.`);
        return " ";
      }
      // `<code>` inside `<pre>` is common; unwrap it, then strip any remaining tags.
      const withoutCodeTags = inner.replace(/<\/?code\b[^>]*>/gi, "");
      const text = decodeEntities(withoutCodeTags.replace(/<[^>]+>/g, ""));
      const trimmed = text.replace(/^\n+|\n+$/g, "").slice(0, MAX_CODE_CHARS);
      if (trimmed.trim() === "") return " ";

      const placeholder = `\u0000CODE${index}\u0000`;
      blocks.push({ code: trimmed, placeholder });
      index += 1;
      return `\n${placeholder}\n`;
    },
  );

  return { html: replaced, blocks };
}

// ── Title ───────────────────────────────────────────────────────────────────

function extractTitle(html: string): string {
  const match = html.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i);
  if (match) {
    const text = decodeEntities(match[1].replace(/<[^>]+>/g, "")).trim();
    if (text !== "") return text.slice(0, 300);
  }
  const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/i);
  if (h1) {
    const text = decodeEntities(h1[1].replace(/<[^>]+>/g, "")).trim();
    if (text !== "") return text.slice(0, 300);
  }
  return "";
}

// ── Block segmentation ──────────────────────────────────────────────────────

interface RawBlock {
  kind: "heading" | "text";
  level: number;
  text: string;
}

/**
 * Splits the document into heading and paragraph blocks, tracking the heading path.
 *
 * Headings drive the chunk structure so a retrieved excerpt can say where in the page
 * it came from ("App Router → Route Handlers"), which is what makes a citation
 * useful rather than a wall of text.
 */
function segmentBlocks(html: string): RawBlock[] {
  const blocks: RawBlock[] = [];

  // Insert markers around block-level elements so splitting is reliable without a DOM.
  const marked = html
    .replace(/<h([1-6])\b[^>]*>/gi, (_m, level: string) => `\n\u0001H${level}\u0001`)
    .replace(/<\/h[1-6]\s*>/gi, "\u0001\n")
    .replace(/<(p|div|li|tr|section|article|blockquote|dd|dt)\b[^>]*>/gi, "\n")
    .replace(/<\/(p|div|li|tr|section|article|blockquote|dd|dt)\s*>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n");

  const lines = marked.split("\n");
  let pendingHeading: { level: number; text: string } | null = null;

  for (const line of lines) {
    const headingMatch = line.match(/^\u0001H([1-6])\u0001([\s\S]*)\u0001$/);
    if (headingMatch) {
      const text = decodeEntities(headingMatch[2].replace(/<[^>]+>/g, "")).trim();
      if (text !== "") pendingHeading = { level: Number(headingMatch[1]), text };
      continue;
    }

    const text = decodeEntities(line.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();

    if (pendingHeading) {
      blocks.push({ kind: "heading", level: pendingHeading.level, text: pendingHeading.text });
      pendingHeading = null;
    }
    if (text !== "") blocks.push({ kind: "text", level: 0, text });
  }

  if (pendingHeading) {
    blocks.push({ kind: "heading", level: pendingHeading.level, text: pendingHeading.text });
  }

  return blocks;
}

// ── Chunking ────────────────────────────────────────────────────────────────

/** Rough token estimate. Deliberately conservative (4 chars ≈ 1 token). */
export function approximateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function buildChunks(
  blocks: RawBlock[],
  codeBlocks: CodeBlock[],
  warnings: string[],
): { chunks: DocumentationChunk[]; truncated: boolean } {
  const chunks: DocumentationChunk[] = [];
  const headingStack: string[] = [];
  let buffer: string[] = [];
  let bufferTokens = 0;
  let totalChars = 0;
  let truncated = false;

  const flush = () => {
    if (buffer.length === 0) return;
    const text = buffer.join("\n").trim();
    buffer = [];
    bufferTokens = 0;
    if (text === "") return;

    // Attach any code placeholders that appear in this text.
    const code: string[] = [];
    const withCode = text.replace(/\u0000CODE(\d+)\u0000/g, (_m, index: string) => {
      const block = codeBlocks[Number(index)];
      if (block) code.push(block.code);
      return "";
    });

    const cleaned = withCode.replace(/\n{3,}/g, "\n\n").trim();
    if (cleaned === "" && code.length === 0) return;

    chunks.push({
      text: cleaned,
      headingPath: [...headingStack],
      code,
      approximateTokens: approximateTokens(cleaned) + code.reduce((n, c) => n + approximateTokens(c), 0),
    });
  };

  for (const block of blocks) {
    if (block.kind === "heading") {
      flush();
      // Maintain the heading path: a level-N heading replaces everything at N or deeper.
      while (headingStack.length >= block.level) headingStack.pop();
      headingStack.push(block.text);
      continue;
    }

    if (totalChars + block.text.length > MAX_TEXT_CHARS) {
      truncated = true;
      break;
    }
    totalChars += block.text.length;

    if (bufferTokens + approximateTokens(block.text) > approximateTokens("x".repeat(MAX_CHUNK_CHARS))) {
      flush();
    }
    buffer.push(block.text);
    bufferTokens += approximateTokens(block.text);
  }
  flush();

  if (truncated) warnings.push(`Page text was truncated at ${MAX_TEXT_CHARS} characters.`);
  if (chunks.length === 0) warnings.push("No documentation text could be extracted.");

  return { chunks, truncated };
}

// ── Entry point ─────────────────────────────────────────────────────────────

/**
 * Extract bounded text and code from a documentation page.
 *
 * ⚠️ SIZE IS CHECKED IN BYTES, BEFORE PARSING. A 50 MB response must be refused
 * rather than loaded and then trimmed.
 */
export function extractDocumentation(
  html: string,
  options: { maxChars?: number } = {},
): ExtractionResult {
  const warnings: string[] = [];

  if (Buffer.byteLength(html, "utf8") > MAX_HTML_BYTES) {
    return {
      title: "",
      chunks: [],
      contentHash: createHash("sha256").update("").digest("hex"),
      warnings: [`The page exceeded ${MAX_HTML_BYTES} bytes and was refused.`],
      truncated: true,
    };
  }

  let working = stripComments(html);
  for (const tag of DROPPED_ELEMENTS) working = stripElement(working, tag);

  const title = extractTitle(working);
  const { html: withoutCode, blocks: codeBlocks } = extractCodeBlocks(working, warnings);

  const blocks = segmentBlocks(withoutCode);
  const { chunks, truncated } = buildChunks(blocks, codeBlocks, warnings);

  const maxChars = options.maxChars ?? MAX_TEXT_CHARS;
  let bounded = chunks;
  if (maxChars < MAX_TEXT_CHARS) {
    const limited: DocumentationChunk[] = [];
    let used = 0;
    for (const chunk of bounded) {
      if (used + chunk.text.length > maxChars) break;
      limited.push(chunk);
      used += chunk.text.length;
    }
    if (limited.length < bounded.length) {
      warnings.push(`Chunks were limited to ${maxChars} characters.`);
    }
    bounded = limited;
  }

  const contentHash = createHash("sha256")
    .update(bounded.map((chunk) => `${chunk.headingPath.join(">")}\n${chunk.text}`).join("\n\n"))
    .digest("hex");

  return { title, chunks: bounded, contentHash, warnings, truncated };
}

/**
 * Extract a version string the page states about itself.
 *
 * ⚠️ ONLY EXPLICIT STATEMENTS COUNT. A page mentioning "Next.js 16" in prose is not
 * evidence that the page documents Next.js 16; a version selector, a `<meta>`, or a
 * versioned URL is. Returning null is correct when nothing explicit is found, and the
 * caller labels the result `unknown` rather than guessing.
 */
export function extractStatedVersion(html: string): string | null {
  const meta = html.match(
    /<meta\b[^>]*(?:name|property)\s*=\s*["'](?:docsearch:version|documentation_version|version)["'][^>]*content\s*=\s*["']([^"']{1,40})["']/i,
  );
  if (meta) return meta[1].trim();

  const selector = html.match(
    /<[^>]+(?:data-version|data-doc-version)\s*=\s*["']([0-9]+(?:\.[0-9]+){0,2})["']/i,
  );
  if (selector) return selector[1].trim();

  return null;
}
