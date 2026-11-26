/**
 * ═══ ATTACHMENT CONTENT — VALIDATION AND EXTRACTION ═══════════════════════════
 *
 * Server-only, pure except for Node's zlib and the already-installed `fflate`.
 * No provider call, no environment access, no network and no filesystem I/O.
 *
 * ⚠️ A FILENAME IS NOT CONTENT. This module refuses video and executables,
 * checks MIME *and* byte signatures, and extracts bounded text from text/code,
 * PDF, OOXML/ODF and legacy DOC files. It never executes what it reads. A file
 * that cannot be decoded is returned as `unreadable`, never as empty knowledge.
 *
 * ⚠️ EXTRACTION IS BEST-EFFORT, NOT OCR. An image-only PDF has no text stream to
 * read; it is reported honestly. Raster pictures go to the vision model later,
 * through the private Storage copy, not through a client-supplied URL.
 */

import { inflateSync } from "node:zlib";
import { unzipSync } from "fflate";

import {
  RASTER_IMAGE_EXTENSIONS,
  SUPPORTED_ATTACHMENT_EXTENSIONS,
  VIDEO_EXTENSIONS,
  attachmentKind,
  type AttachmentKind,
} from "@/lib/attachments";

export const ATTACHMENT_BUCKET = "project-attachments";
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_EXTRACTED_TEXT_CHARS = 120_000;
export const MAX_VISION_IMAGES = 4;
export const MAX_VISION_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_VISION_TOTAL_BYTES = 12 * 1024 * 1024;

const TEXT_FILE_EXTRACT_LIMIT = 2 * 1024 * 1024;

/** MIMEs OpenRouter's multimodal chat contract reliably accepts. */
export const VISION_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export function isVisionMime(mime: string): boolean {
  return VISION_MIME_TYPES.has(mime.toLowerCase());
}

const MIME_BY_EXT: Record<string, string> = {
  txt: "text/plain", md: "text/markdown", markdown: "text/markdown",
  text: "text/plain", log: "text/plain", rtf: "application/rtf",
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  odt: "application/vnd.oasis.opendocument.text",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  csv: "text/csv", tsv: "text/tab-separated-values",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odp: "application/vnd.oasis.opendocument.presentation",
  html: "text/html", htm: "text/html", css: "text/css",
  scss: "text/plain", sass: "text/plain", less: "text/plain",
  js: "text/javascript", jsx: "text/javascript", mjs: "text/javascript",
  cjs: "text/javascript", ts: "application/typescript", tsx: "application/typescript",
  json: "application/json", jsonc: "application/json",
  xml: "application/xml", yaml: "application/x-yaml", yml: "application/x-yaml",
  toml: "text/plain", ini: "text/plain",
  sql: "application/sql", graphql: "application/json", gql: "application/json",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  webp: "image/webp", gif: "image/gif", bmp: "image/bmp",
  tif: "image/tiff", tiff: "image/tiff", svg: "image/svg+xml",
  avif: "image/avif", ico: "image/x-icon", heic: "image/heic", heif: "image/heif",
};

// Source extensions without a dedicated MIME still decode as UTF-8 text.
for (const ext of SUPPORTED_ATTACHMENT_EXTENSIONS) {
  if (!MIME_BY_EXT[ext] && !VIDEO_EXTENSIONS.includes(ext as (typeof VIDEO_EXTENSIONS)[number])) {
    MIME_BY_EXT[ext] = "text/plain";
  }
}

/**
 * Browsers disagree on the exact MIME for text-like files (`text/plain` vs
 * `text/markdown`, `application/json` vs `text/json`). The extension still has
 * to pass the byte-signature check; this only stops a false MIME refusal.
 */
const TEXTUAL_APPLICATION_MIMES = new Set([
  "application/json",
  "application/graphql",
  "application/javascript",
  "application/typescript",
  "application/sql",
  "application/xml",
  "application/x-yaml",
  "application/rtf",
]);

type Signature =
  | "png" | "jpeg" | "gif" | "webp" | "bmp" | "tiff" | "avif" | "ico"
  | "svg" | "zip" | "pdf" | "ole" | "rtf" | "heic"
  | "video" | "executable" | null;

export type AttachmentValidation =
  | {
      ok: true;
      name: string;
      ext: string;
      mime: string;
      kind: AttachmentKind;
      signature: Signature;
    }
  | { ok: false; code: string; error: string };

export type ExtractionResult =
  | { ok: true; text: string; warning?: string }
  | { ok: false; code: string; error: string };

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false;
  return magic.every((byte, index) => bytes[index] === byte);
}

function asciiAt(bytes: Uint8Array, offset: number, value: string): boolean {
  if (offset < 0 || offset + value.length > bytes.length) return false;
  for (let index = 0; index < value.length; index += 1) {
    if (bytes[offset + index] !== value.charCodeAt(index)) return false;
  }
  return true;
}

function detectSignature(bytes: Uint8Array): Signature {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
  if (asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a")) return "gif";
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) return "webp";
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "AVI ")) return "video";
  if (startsWith(bytes, [0x42, 0x4d])) return "bmp";
  if (startsWith(bytes, [0x49, 0x49, 0x2a, 0x00]) || startsWith(bytes, [0x4d, 0x4d, 0x00, 0x2a])) return "tiff";
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) return "ico";
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) return "zip";
  if (asciiAt(bytes, 0, "%PDF-")) return "pdf";
  if (startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return "ole";
  if (asciiAt(bytes, 0, "{\\rtf")) return "rtf";
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return "video"; // EBML / WebM
  if (startsWith(bytes, [0x4d, 0x5a])) return "executable";
  if (asciiAt(bytes, 0, "\x7fELF")) return "executable";
  if (asciiAt(bytes, 4, "ftyp")) {
    const brand = asciiAt(bytes, 8, "heic") || asciiAt(bytes, 8, "heix") ||
      asciiAt(bytes, 8, "heim") || asciiAt(bytes, 8, "heis") || asciiAt(bytes, 8, "mif1");
    if (brand) return "heic";
    if (asciiAt(bytes, 8, "avif") || asciiAt(bytes, 8, "avis")) return "avif";
    if (
      asciiAt(bytes, 8, "isom") || asciiAt(bytes, 8, "iso2") ||
      asciiAt(bytes, 8, "mp41") || asciiAt(bytes, 8, "mp42") ||
      asciiAt(bytes, 8, "qt  ") || asciiAt(bytes, 8, "M4V ")
    ) return "video";
  }
  const preview = Buffer.from(bytes.subarray(0, 2048)).toString("utf8").trimStart();
  if (/^(<\?xml[^>]*>\s*)?<svg[\s>]/i.test(preview)) return "svg";
  return null;
}

export function normalizeAttachmentName(raw: unknown): string {
  const value = typeof raw === "string" ? raw : "attachment";
  const base = value.replace(/\\/g, "/").split("/").pop() || "attachment";
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 180);
  return cleaned || "attachment";
}

export function validateAttachment(
  rawName: unknown,
  rawType: unknown,
  bytes: Uint8Array,
): AttachmentValidation {
  const name = normalizeAttachmentName(rawName);
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  const declared = typeof rawType === "string" ? rawType.split(";")[0].trim().toLowerCase() : "";

  if (
    declared.startsWith("video/") ||
    (VIDEO_EXTENSIONS as readonly string[]).includes(ext)
  ) {
    return {
      ok: false,
      code: "VIDEO_NOT_SUPPORTED",
      error: "Video files are not supported. Export a still image or paste the relevant text instead.",
    };
  }
  if (!(SUPPORTED_ATTACHMENT_EXTENSIONS as readonly string[]).includes(ext)) {
    return {
      ok: false,
      code: "UNSUPPORTED_FORMAT",
      error: `"${name}" is not a supported attachment format.`,
    };
  }

  const signature = detectSignature(bytes);
  if (signature === "video") {
    return {
      ok: false,
      code: "VIDEO_NOT_SUPPORTED",
      error: "Video files are not supported. Export a still image or paste the relevant text instead.",
    };
  }
  if (signature === "executable") {
    return {
      ok: false,
      code: "UNSAFE_FILE",
      error: `"${name}" looks like an executable and cannot be attached.`,
    };
  }

  const expectedMime = MIME_BY_EXT[ext] ?? "text/plain";
  const textLike = expectedMime.startsWith("text/") || TEXTUAL_APPLICATION_MIMES.has(expectedMime);
  const declaredTextLike = declared.startsWith("text/") || TEXTUAL_APPLICATION_MIMES.has(declared);
  if (
    declared &&
    declared !== "application/octet-stream" &&
    declared !== expectedMime &&
    !(textLike && declaredTextLike)
  ) {
    return {
      ok: false,
      code: "MIME_MISMATCH",
      error: `"${name}" declares ${declared} but its extension expects ${expectedMime}.`,
    };
  }

  const mismatch = (reason: string): AttachmentValidation => ({
    ok: false,
    code: "SIGNATURE_MISMATCH",
    error: `"${name}" does not look like a real ${ext.toUpperCase()} file: ${reason}`,
  });

  if ((RASTER_IMAGE_EXTENSIONS as readonly string[]).includes(ext)) {
    const allowed: Partial<Record<string, Signature>> = {
      png: "png", jpg: "jpeg", jpeg: "jpeg", webp: "webp", gif: "gif",
      bmp: "bmp", tif: "tiff", tiff: "tiff", ico: "ico",
    };
    if (ext === "avif" && signature !== "avif") return mismatch("no AVIF signature");
    if ((ext === "heic" || ext === "heif") && signature !== "heic") return mismatch("no HEIC signature");
    if (allowed[ext] && signature !== allowed[ext]) return mismatch("unexpected image bytes");
  } else if (ext === "svg") {
    if (signature !== "svg") return mismatch("no SVG markup");
  } else if (ext === "pdf") {
    if (signature !== "pdf") return mismatch("no PDF header");
  } else if (["docx", "xlsx", "pptx", "odt", "ods", "odp"].includes(ext)) {
    if (signature !== "zip") return mismatch("not an office archive");
  } else if (ext === "doc" || ext === "xls" || ext === "ppt") {
    if (signature !== "ole") return mismatch("not a legacy Office document");
  } else if (ext === "rtf") {
    if (signature !== "rtf") return mismatch("no RTF header");
  } else if (bytes.length > 0) {
    const probe = bytes.subarray(0, Math.min(bytes.length, 8192));
    if (probe.includes(0)) return mismatch("binary content in a text file");
    if (!decodeText(bytes.subarray(0, Math.min(bytes.length, TEXT_FILE_EXTRACT_LIMIT)))) {
      return mismatch("bytes are not readable UTF-8 text");
    }
  }

  return {
    ok: true,
    name,
    ext,
    mime: expectedMime,
    kind: attachmentKind(name, expectedMime),
    signature,
  };
}

function decodeText(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return "";
  if (startsWith(bytes, [0xef, 0xbb, 0xbf])) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  if (startsWith(bytes, [0xff, 0xfe])) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (startsWith(bytes, [0xfe, 0xff])) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function boundText(value: string): string {
  return value.replace(/\u0000/g, "").trim().slice(0, MAX_EXTRACTED_TEXT_CHARS);
}

function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16) || 0))
    .replace(/&#([0-9]+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10) || 0))
    .replace(/&amp;/g, "&");
}

function collapseLines(value: string): string {
  return value
    .split("\n")
    .map((line) => line.replace(/[\t ]+/g, " ").trim())
    .filter((line, index, all) => line.length > 0 || (index > 0 && all[index - 1].length > 0))
    .join("\n")
    .trim();
}

function xmlToText(xml: string): string {
  return collapseLines(
    decodeEntities(
      xml
        .replace(/<\/(?:w:p|a:p|text:p|text:h|row|tr|p|li)>/gi, "\n")
        .replace(/<w:tab[^>]*\/>/gi, "\t")
        .replace(/<w:br[^>]*\/>/gi, "\n")
        .replace(/<[^>]+>/g, " "),
    ),
  );
}

function extractPdfLiteral(raw: string): string {
  let out = "";
  for (let index = 1; index < raw.length - 1; index += 1) {
    const char = raw[index];
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = raw[++index];
    if (next === undefined) break;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === "b") out += "\b";
    else if (next === "f") out += "\f";
    else if (next === "u") {
      const hex = raw.slice(index + 1, index + 5);
      out += String.fromCharCode(Number.parseInt(hex, 16) || 0);
      index += 4;
    } else if (/[0-7]/.test(next)) {
      let octal = next;
      for (let extra = 0; extra < 2 && /[0-7]/.test(raw[index + 1] ?? ""); extra += 1) {
        octal += raw[++index];
      }
      out += String.fromCharCode(Number.parseInt(octal, 8));
    } else out += next;
  }
  return out;
}

function extractPdfStrings(content: string): string {
  const strings: string[] = [];
  const pattern = /\((?:\\.|[^\\)])*\)|<[0-9A-Fa-f\s]{2,}>/g;
  for (const match of content.matchAll(pattern)) {
    const raw = match[0];
    if (raw.startsWith("(")) {
      strings.push(extractPdfLiteral(raw));
      continue;
    }
    const hex = raw.slice(1, -1).replace(/\s+/g, "");
    if (hex.length % 2 !== 0) continue;
    if (hex.startsWith("FEFF")) {
      let decoded = "";
      for (let index = 4; index + 3 < hex.length; index += 4) {
        decoded += String.fromCharCode(Number.parseInt(hex.slice(index, index + 4), 16));
      }
      strings.push(decoded);
    } else {
      let decoded = "";
      for (let index = 0; index < hex.length; index += 2) {
        decoded += String.fromCharCode(Number.parseInt(hex.slice(index, index + 2), 16));
      }
      strings.push(decoded);
    }
  }
  return strings.join(" ");
}

function extractPdf(bytes: Uint8Array): ExtractionResult {
  const buffer = Buffer.from(bytes);
  if (buffer.includes(Buffer.from("/Encrypt"))) {
    return { ok: false, code: "PDF_ENCRYPTED", error: "Encrypted PDFs cannot be read." };
  }
  const pieces: string[] = [];
  let cursor = 0;
  let processed = 0;
  while (processed < 120) {
    const marker = buffer.indexOf("stream", cursor);
    if (marker < 0) break;
    let start = marker + 6;
    if (buffer[start] === 0x0d) start += 1;
    if (buffer[start] === 0x0a) start += 1;
    const end = buffer.indexOf("endstream", start);
    if (end < 0) break;
    cursor = end + 9;
    if (end - start > 4 * 1024 * 1024) continue;
    const raw = buffer.subarray(start, end);
    let decoded: Buffer = raw;
    if (raw[0] === 0x78 && (raw[1] === 0x01 || raw[1] === 0x9c || raw[1] === 0xda || raw[1] === 0x5e)) {
      try {
        decoded = inflateSync(raw, { maxOutputLength: 4 * 1024 * 1024 });
      } catch {
        continue;
      }
    }
    processed += 1;
    const text = extractPdfStrings(decoded.toString("latin1"));
    if (text.trim()) pieces.push(text);
    if (pieces.join(" ").length >= MAX_EXTRACTED_TEXT_CHARS) break;
  }
  const text = boundText(collapseLines(pieces.join(" ")));
  if (!text) {
    return {
      ok: false,
      code: "PDF_TEXT_UNAVAILABLE",
      error: "No readable text was found in this PDF. Scanned or image-only PDFs are not supported.",
    };
  }
  return { ok: true, text };
}

interface ZipInspection {
  ok: true;
  entries: Set<string>;
}
interface ZipInspectionFailure {
  ok: false;
  error: string;
}

function inspectZip(buffer: Buffer): ZipInspection | ZipInspectionFailure {
  let eocd = -1;
  for (
    let offset = buffer.length - 22;
    offset >= 0 && offset >= buffer.length - 65_557;
    offset -= 1
  ) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) return { ok: false, error: "the ZIP directory is missing" };

  const count = buffer.readUInt16LE(eocd + 10);
  let cursor = buffer.readUInt32LE(eocd + 16);
  const entries = new Set<string>();
  let total = 0;
  for (let index = 0; index < Math.min(count, 2_000); index += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      return { ok: false, error: "the ZIP directory is damaged" };
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const uncompressed = buffer.readUInt32LE(cursor + 24);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    if (flags & 0x0001) return { ok: false, error: "password-protected archives cannot be read" };
    if (uncompressed > 10 * 1024 * 1024 || total + uncompressed > 32 * 1024 * 1024) {
      return { ok: false, error: "the archive expands beyond the safe size limit" };
    }
    total += uncompressed;
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLength).toString("utf8");
    if (name && !name.endsWith("/")) entries.add(name);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return { ok: true, entries };
}

function xlsxToText(files: Record<string, Uint8Array>, entries: Set<string>): string {
  const sharedFile = files["xl/sharedStrings.xml"];
  const shared = sharedFile
    ? [...new TextDecoder().decode(sharedFile).matchAll(/<si>([\s\S]*?)<\/si>/g)]
        .map((match) => xmlToText(match[1]))
    : [];
  const lines: string[] = [];
  for (const name of [...entries].sort()) {
    if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) continue;
    const xml = new TextDecoder().decode(files[name]);
    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/gi)) {
      const cells: string[] = [];
      for (const cellMatch of rowMatch[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/gi)) {
        const attrs = cellMatch[1];
        const body = cellMatch[2];
        let value = "";
        if (/\bt="s"/.test(attrs)) {
          const index = body.match(/<v>(\d+)<\/v>/);
          if (index) value = shared[Number(index[1])] ?? "";
        } else if (/\bt="inlineStr"/.test(attrs)) {
          const inlineText = body.match(/<t[^>]*>([\s\S]*?)<\/t>/i);
          if (inlineText) value = decodeEntities(inlineText[1]);
        } else {
          const cellValue = body.match(/<v>([\s\S]*?)<\/v>/i);
          if (cellValue) value = decodeEntities(cellValue[1]);
        }
        if (value.trim()) cells.push(value.trim());
      }
      if (cells.length) lines.push(cells.join(" | "));
    }
  }
  if (shared.length && lines.length === 0) lines.push(shared.join("\n"));
  return collapseLines(lines.join("\n"));
}

function odsToText(files: Record<string, Uint8Array>): string {
  const content = files["content.xml"];
  if (!content) return "";
  const xml = new TextDecoder().decode(content);
  const lines: string[] = [];
  for (const table of xml.matchAll(/<table:table\b[^>]*>([\s\S]*?)<\/table:table>/gi)) {
    const name = table[0].match(/table:name="([^"]*)"/i)?.[1];
    if (name) lines.push(`Sheet: ${decodeEntities(name)}`);
    for (const row of table[1].matchAll(/<table:table-row\b[^>]*>([\s\S]*?)<\/table:table-row>/gi)) {
      const cells: string[] = [];
      for (const cell of row[1].matchAll(
        /<table:(?:table-)?cell\b[^>]*>([\s\S]*?)<\/table:(?:table-)?cell>/gi,
      )) {
        const value = xmlToText(cell[1]);
        if (value) cells.push(value);
      }
      if (cells.length) lines.push(cells.join(" | "));
    }
  }
  return collapseLines(lines.join("\n"));
}

function extractArchive(bytes: Uint8Array, ext: string): ExtractionResult {
  const buffer = Buffer.from(bytes);
  const inspection = inspectZip(buffer);
  if (inspection.ok === false) {
    return { ok: false, code: "ARCHIVE_INVALID", error: `The document could not be read: ${inspection.error}.` };
  }
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(bytes));
  } catch {
    return { ok: false, code: "ARCHIVE_INVALID", error: "The document archive could not be decompressed." };
  }

  let text = "";
  if (ext === "xlsx") {
    text = xlsxToText(files, inspection.entries);
  } else if (ext === "ods") {
    text = odsToText(files);
  } else {
    const wanted = [...inspection.entries].filter((name) => {
      if (ext === "docx" || ext === "odt") {
        return name === "word/document.xml" || name === "content.xml" ||
          name.startsWith("word/header") || name.startsWith("word/footer");
      }
      if (ext === "pptx" || ext === "odp") {
        return /^ppt\/(slides|notesSlides)\//.test(name) || name === "content.xml";
      }
      return false;
    }).sort();
    text = collapseLines(
      wanted.map((name) => xmlToText(new TextDecoder().decode(files[name]))).join("\n"),
    );
  }
  text = boundText(text);
  if (!text) {
    return {
      ok: false,
      code: "DOCUMENT_TEXT_UNAVAILABLE",
      error: "No readable text was found in this document.",
    };
  }
  return { ok: true, text };
}

function printableRuns(value: string, minimum = 4): string[] {
  const runs: string[] = [];
  let current = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    const printable = code >= 32 && code !== 127 && (code < 0xd800 || code > 0xdfff);
    if (printable || char === "\n" || char === "\t") current += char;
    else {
      if (current.trim().length >= minimum) runs.push(current.trim());
      current = "";
    }
  }
  if (current.trim().length >= minimum) runs.push(current.trim());
  return runs;
}

function extractLegacyDoc(bytes: Uint8Array): ExtractionResult {
  const buffer = Buffer.from(bytes);
  const utf16 = printableRuns(new TextDecoder("utf-16le").decode(buffer));
  const latin = printableRuns(buffer.toString("latin1"), 6);
  const text = boundText(collapseLines([...new Set([...utf16, ...latin])].join("\n")));
  if (!text) {
    return {
      ok: false,
      code: "DOCUMENT_TEXT_UNAVAILABLE",
      error: "No readable text was found in this legacy document. Save it as DOCX or PDF for better extraction.",
    };
  }
  return {
    ok: true,
    text,
    warning: "Legacy DOC content was recovered heuristically; save as DOCX for reliable text.",
  };
}

function extractRtf(bytes: Uint8Array): ExtractionResult {
  const source = decodeText(bytes) ?? "";
  const hexDecoded = source.replace(/\\'([0-9a-f]{2})/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)));
  const text = boundText(collapseLines(
    hexDecoded
      .replace(/\\par[d]?\b/gi, "\n")
      .replace(/\\line\b/gi, "\n")
      .replace(/\\tab\b/gi, "\t")
      .replace(/\\[a-z]+-?\d* ?/gi, "")
      .replace(/[{}]/g, ""),
  ));
  if (!text) return { ok: false, code: "DOCUMENT_TEXT_UNAVAILABLE", error: "No readable text was found in this RTF." };
  return { ok: true, text };
}

/**
 * Extract the bytes Mavly can actually give the model. `unreadable` is a real
 * outcome: the row is persisted, shown with its reason, and simply contributes
 * no text to the run.
 */
export function extractAttachmentContent(
  bytes: Uint8Array,
  ext: string,
  signature: Signature,
): ExtractionResult {
  if (ext === "pdf") return extractPdf(bytes);
  if (["docx", "xlsx", "pptx", "odt", "ods", "odp"].includes(ext)) return extractArchive(bytes, ext);
  if (ext === "doc") return extractLegacyDoc(bytes);
  if (ext === "xls" || ext === "ppt") {
    return {
      ok: false,
      code: "LEGACY_FORMAT_UNSUPPORTED",
      error: `Legacy .${ext} files cannot be read reliably. Save the file as .${ext}x and attach it again.`,
    };
  }
  if (ext === "rtf") return extractRtf(bytes);

  if ((RASTER_IMAGE_EXTENSIONS as readonly string[]).includes(ext)) {
    if (isVisionMime(MIME_BY_EXT[ext] ?? "")) return { ok: true, text: "" };
    return {
      ok: true,
      text: "",
      warning: `${ext.toUpperCase()} images are stored but not sent to the vision model; convert to PNG or JPEG for visual analysis.`,
    };
  }
  if (ext === "svg") {
    const text = decodeText(bytes.subarray(0, TEXT_FILE_EXTRACT_LIMIT));
    if (!text) return { ok: false, code: "UNREADABLE_FILE", error: "This SVG could not be decoded as text." };
    return {
      ok: true,
      text: boundText(text),
      warning: "SVG markup is read as source text, not as rendered pixels.",
    };
  }

  const text = decodeText(bytes.subarray(0, TEXT_FILE_EXTRACT_LIMIT));
  if (text === null) {
    return { ok: false, code: "UNREADABLE_FILE", error: "This file is not readable UTF-8 text." };
  }
  const bounded = boundText(collapseLines(text));
  if (!bounded) return { ok: false, code: "EMPTY_FILE", error: "This file has no readable text." };
  return { ok: true, text: bounded };
}
