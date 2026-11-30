/**
 * ═══ UNIFIED STORAGE — SERVER-SIDE FILE VALIDATION (PURE) ═══════════════════
 *
 * A filename and a browser-declared MIME are claims, not evidence. This module
 * applies an explicit allowlist (extension → canonical MIME → family) and, when
 * the bytes are available, checks the file signature. It never executes or
 * renders a file.
 *
 * ⚠️ ACTIVE CONTENT IS NOT AN UPLOAD TYPE. SVG, HTML, JavaScript and every
 * executable are refused here. They would need a proven sanitizer/scanner and
 * an isolated delivery origin; neither exists, so "not supported" is the
 * honest answer. The generic layer accepts raster images, PDF, plain text,
 * Markdown, CSV, JSON, DOCX, XLSX, MP4, WebM, MP3, WAV and M4A.
 *
 * ⚠️ `scanStatus` is NOT a malware scan. No scanner is configured, so every
 * accepted upload records `not_required` and is never described as clean.
 */

import type { StorageCategory, StorageFileFamily } from "./storage-types";

export type StorageValidationCode =
  | "EMPTY_FILE"
  | "FILE_TOO_LARGE"
  | "UNSUPPORTED_FORMAT"
  | "MIME_MISMATCH"
  | "SIGNATURE_MISMATCH"
  | "UNSAFE_FILE"
  | "CATEGORY_MIME_NOT_ALLOWED"
  | "INVALID_FILENAME";

export interface StorageValidationFailure {
  ok: false;
  code: StorageValidationCode;
  error: string;
}

export interface StorageValidationOk {
  ok: true;
  filename: string;
  extension: string;
  /** Canonical MIME derived from the extension, never the browser's claim. */
  mimeType: string;
  family: StorageFileFamily;
  requiresScan: false;
}

export type StorageValidationResult = StorageValidationOk | StorageValidationFailure;

interface AllowedType {
  mimeType: string;
  family: StorageFileFamily;
}

/** The one allowlist. Anything absent is refused. */
const ALLOWED_EXTENSIONS: Record<string, AllowedType> = {
  png: { mimeType: "image/png", family: "image" },
  jpg: { mimeType: "image/jpeg", family: "image" },
  jpeg: { mimeType: "image/jpeg", family: "image" },
  webp: { mimeType: "image/webp", family: "image" },
  gif: { mimeType: "image/gif", family: "image" },
  pdf: { mimeType: "application/pdf", family: "document" },
  txt: { mimeType: "text/plain", family: "document" },
  log: { mimeType: "text/plain", family: "document" },
  md: { mimeType: "text/markdown", family: "document" },
  markdown: { mimeType: "text/markdown", family: "document" },
  csv: { mimeType: "text/csv", family: "data" },
  json: { mimeType: "application/json", family: "data" },
  docx: {
    mimeType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    family: "document",
  },
  xlsx: {
    mimeType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    family: "document",
  },
  mp4: { mimeType: "video/mp4", family: "video" },
  webm: { mimeType: "video/webm", family: "video" },
  mp3: { mimeType: "audio/mpeg", family: "audio" },
  wav: { mimeType: "audio/wav", family: "audio" },
  m4a: { mimeType: "audio/mp4", family: "audio" },
};

/** Canonical MIME values the buckets allow. Kept in step with migration 95. */
export const STORAGE_ALLOWED_MIME_TYPES: readonly string[] = [
  ...new Set(Object.values(ALLOWED_EXTENSIONS).map((entry) => entry.mimeType)),
];

/** Categories that may only hold a narrower family set. */
const CATEGORY_FAMILIES: Partial<Record<StorageCategory, readonly StorageFileFamily[]>> = {
  "generated-assets": ["image"],
  // The unified chat-attachment category mirrors the proven 8 MB attachment
  // contract: no video/audio. Native chat attachments still use their own path.
  "chat-attachments": ["image", "document", "data"],
};

const TEXTUAL_APPLICATION_MIMES = new Set([
  "application/json",
  "application/x-json",
]);

/** Declared MIME values that are just transport noise, not a contradiction. */
const NEUTRAL_DECLARED_MIMES = new Set(["", "application/octet-stream"]);

type Signature =
  | "png"
  | "jpeg"
  | "gif"
  | "webp"
  | "pdf"
  | "zip"
  | "mp4"
  | "webm"
  | "mp3"
  | "wav"
  | "executable"
  | "none";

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

export function detectStorageSignature(bytes: Uint8Array): Signature {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
  if (asciiAt(bytes, 0, "GIF87a") || asciiAt(bytes, 0, "GIF89a")) return "gif";
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) return "webp";
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WAVE")) return "wav";
  if (asciiAt(bytes, 0, "%PDF-")) return "pdf";
  if (startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) || startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) {
    return "zip";
  }
  if (startsWith(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return "webm";
  if (asciiAt(bytes, 0, "ID3")) return "mp3";
  if (bytes.length > 1 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return "mp3";
  if (asciiAt(bytes, 4, "ftyp")) {
    const brand = String.fromCharCode(...bytes.subarray(8, 12));
    if (brand.startsWith("M4A") || brand.startsWith("mp42") || brand.startsWith("isom")) {
      return "mp4";
    }
    return "mp4";
  }
  if (startsWith(bytes, [0x4d, 0x5a])) return "executable"; // MZ
  if (asciiAt(bytes, 0, "\x7fELF")) return "executable";
  return "none";
}

function expectedSignature(extension: string): Signature | null {
  switch (extension) {
    case "png":
      return "png";
    case "jpg":
    case "jpeg":
      return "jpeg";
    case "gif":
      return "gif";
    case "webp":
      return "webp";
    case "wav":
      return "wav";
    case "pdf":
      return "pdf";
    case "docx":
    case "xlsx":
      return "zip";
    case "mp4":
    case "m4a":
      return "mp4";
    case "webm":
      return "webm";
    case "mp3":
      return "mp3";
    default:
      return null; // text-like: validated below
  }
}

function filenameOf(raw: unknown): string {
  const value = typeof raw === "string" ? raw : "";
  return value.replace(/\\/g, "/").split("/").pop() ?? "";
}

function failure(
  code: StorageValidationCode,
  error: string,
): StorageValidationFailure {
  return { ok: false, code, error };
}

export interface ValidateStorageUploadInput {
  filename: unknown;
  declaredMime: unknown;
  sizeBytes: number;
  /** Present for server-mediated uploads; absent for a signed-URL request. */
  bytes?: Uint8Array;
  maxFileBytes: number;
  category: StorageCategory;
}

export function validateStorageUpload(
  input: ValidateStorageUploadInput,
): StorageValidationResult {
  const name = filenameOf(input.filename);
  if (!name) return failure("INVALID_FILENAME", "The file has no name.");

  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";

  const allowed = ALLOWED_EXTENSIONS[extension];
  if (!allowed) {
    return failure(
      "UNSUPPORTED_FORMAT",
      `".${extension || "unknown"}" files are not supported. Upload an image, PDF, text, CSV, JSON, DOCX, XLSX, MP4, WebM, MP3, WAV or M4A file.`,
    );
  }

  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
    return failure("EMPTY_FILE", "That file is empty.");
  }
  if (input.sizeBytes > input.maxFileBytes) {
    const mb = Math.round((input.maxFileBytes / (1024 * 1024)) * 10) / 10;
    return failure("FILE_TOO_LARGE", `Files must be ${mb} MB or smaller.`);
  }

  const families = CATEGORY_FAMILIES[input.category];
  if (families && !families.includes(allowed.family)) {
    return failure(
      "CATEGORY_MIME_NOT_ALLOWED",
      `This file type cannot be stored in the "${input.category}" category.`,
    );
  }

  const declared =
    typeof input.declaredMime === "string"
      ? input.declaredMime.split(";")[0].trim().toLowerCase()
      : "";
  if (
    !NEUTRAL_DECLARED_MIMES.has(declared) &&
    declared !== allowed.mimeType &&
    !(allowed.family === "data" && TEXTUAL_APPLICATION_MIMES.has(declared))
  ) {
    return failure(
      "MIME_MISMATCH",
      `"${name}" declares ${declared} but its extension expects ${allowed.mimeType}.`,
    );
  }

  if (input.bytes) {
    const size = input.bytes.length;
    if (size === 0) return failure("EMPTY_FILE", "That file is empty.");
    if (size > input.maxFileBytes) {
      return failure("FILE_TOO_LARGE", "The uploaded file is larger than allowed.");
    }

    const signature = detectStorageSignature(input.bytes);
    if (signature === "executable") {
      return failure("UNSAFE_FILE", `"${name}" looks like an executable and cannot be stored.`);
    }

    const expected = expectedSignature(extension);
    if (expected !== null && signature !== expected) {
      return failure(
        "SIGNATURE_MISMATCH",
        `"${name}" does not look like a real ${extension.toUpperCase()} file.`,
      );
    }

    if (expected === null) {
      const probe = input.bytes.subarray(0, Math.min(size, 8192));
      if (probe.includes(0)) {
        return failure("SIGNATURE_MISMATCH", `"${name}" contains binary data where text was expected.`);
      }
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(input.bytes);
      } catch {
        return failure("SIGNATURE_MISMATCH", `"${name}" is not readable UTF-8 text.`);
      }
    }
  }

  return {
    ok: true,
    filename: name.slice(0, 180),
    extension,
    mimeType: allowed.mimeType,
    family: allowed.family,
    requiresScan: false,
  };
}

/** True when the MIME is in the explicit allowlist (used by preview/list rules). */
export function isAllowedStorageMime(mime: string): boolean {
  return STORAGE_ALLOWED_MIME_TYPES.includes(mime.toLowerCase());
}
