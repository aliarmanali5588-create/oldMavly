/**
 * ═══ UNIFIED STORAGE — PREVIEW POLICY (PURE) ════════════════════════════════
 *
 * Preview is deliberately conservative:
 *
 *   · raster images and PDFs are shown from a short-lived signed URL, so they
 *     render in the browser's own viewer, never in Mavly's document;
 *   · plain text, Markdown, JSON and CSV are read server-side, bounded, and
 *     returned as DATA — they are never served as an HTML document;
 *   · video/audio/other binary formats are download-only (no range proxy);
 *   · nothing is ever rendered on the Mavly origin with an active content type.
 *
 * CSV/JSON parsing is bounded by rows, columns and characters: a preview is an
 * aid, not a data export.
 */

import type { StorageObjectView } from "./storage-types";

export type StoragePreviewKind =
  | "image"
  | "pdf"
  | "text"
  | "json"
  | "csv"
  | "download-only";

export const PREVIEW_MAX_BYTES = 512 * 1024;
export const PREVIEW_MAX_CHARS = 200_000;
export const PREVIEW_MAX_CSV_ROWS = 200;
export const PREVIEW_MAX_CSV_COLUMNS = 40;

export function previewKindFor(mimeType: string, name = ""): StoragePreviewKind {
  const mime = mimeType.toLowerCase();
  const extension = name.includes(".")
    ? name.slice(name.lastIndexOf(".") + 1).toLowerCase()
    : "";

  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (mime === "application/json" || extension === "json") return "json";
  if (mime === "text/csv" || extension === "csv") return "csv";
  if (
    mime === "text/plain" ||
    mime === "text/markdown" ||
    extension === "md" ||
    extension === "markdown" ||
    extension === "txt" ||
    extension === "log"
  ) {
    return "text";
  }
  return "download-only";
}

/**
 * A preview URL is only minted for formats the browser can safely display from
 * another origin. The caller still signs it after its own authorization check.
 */
export function previewUsesSignedUrl(kind: StoragePreviewKind): boolean {
  return kind === "image" || kind === "pdf";
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Split one CSV line, honouring double-quoted fields. Bounded by design. */
export function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let quoted = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') {
          current += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' && current.length === 0) {
      quoted = true;
    } else if (char === ",") {
      fields.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

export interface CsvPreview {
  rows: string[][];
  truncated: boolean;
  totalRowsRead: number;
}

export function previewCsv(content: string): CsvPreview {
  const lines = content.split(/\r?\n/);
  const rows: string[][] = [];
  let truncated = false;

  for (const line of lines) {
    if (line.trim() === "" && rows.length === 0) continue;
    if (rows.length >= PREVIEW_MAX_CSV_ROWS) {
      truncated = true;
      break;
    }
    const fields = parseCsvLine(line);
    if (fields.length > PREVIEW_MAX_CSV_COLUMNS) truncated = true;
    rows.push(fields.slice(0, PREVIEW_MAX_CSV_COLUMNS));
  }

  return { rows, truncated, totalRowsRead: lines.length };
}

export interface TextPreviewBody {
  kind: "text" | "json" | "csv";
  content: string;
  truncated: boolean;
  json?: unknown;
  csv?: CsvPreview;
}

export type StoragePreviewBody =
  | { kind: "image" | "pdf"; url: string; expiresAt: string }
  | ({ kind: "text" | "json" | "csv" } & TextPreviewBody)
  | { kind: "download-only"; reason: string };

export function buildTextPreview(
  kind: "text" | "json" | "csv",
  bytes: Uint8Array,
): TextPreviewBody | { error: string } {
  const decoded = decodeUtf8(bytes);
  if (decoded === null) {
    return { error: "This file is not readable text." };
  }

  let truncated = bytes.length >= PREVIEW_MAX_BYTES;
  let content = decoded;
  if (content.length > PREVIEW_MAX_CHARS) {
    content = content.slice(0, PREVIEW_MAX_CHARS);
    truncated = true;
  }

  if (kind === "json") {
    try {
      const json = JSON.parse(content);
      return { kind, content, truncated, json };
    } catch {
      return { error: "This JSON file is not valid JSON." };
    }
  }
  if (kind === "csv") {
    const csv = previewCsv(content);
    return { kind, content, truncated: truncated || csv.truncated, csv };
  }
  return { kind, content, truncated };
}

/** Browser-safe summary used in preview responses. */
export function previewView(row: StorageObjectView) {
  return {
    id: row.id,
    name: row.name,
    mimeType: row.mimeType,
    sizeBytes: row.sizeBytes,
    kind: previewKindFor(row.mimeType, row.name),
  };
}
