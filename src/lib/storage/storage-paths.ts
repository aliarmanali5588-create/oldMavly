/**
 * ═══ UNIFIED STORAGE — DETERMINISTIC OBJECT PATHS (PURE) ════════════════════
 *
 * `{user_id}/{project_id|user}/{category}/{file_id}/{sanitized_filename}`
 *
 * The five segments are a database constraint (migration 95) and the Storage
 * policy boundary. Nothing from the browser is ever concatenated raw:
 *
 *   · `userId` is the verified session id, never a body value;
 *   · `projectId` is an owned project slug or the literal `user`;
 *   · `fileId` is a server-minted UUID;
 *   · the filename is reduced to `[A-Za-z0-9._-]`, starts alphanumeric and is
 *     length-bounded, so `..`, a leading dot, a control character or a path
 *     separator cannot survive.
 */

import type { StorageCategory } from "./storage-types";

const USER_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROJECT_SEGMENT = /^[a-z]([a-z0-9-]*[a-z0-9])?$/;
const FILE_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILENAME_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,179}$/;

const MAX_FILENAME_LENGTH = 150;
const MAX_EXTENSION_LENGTH = 12;

/**
 * Reduce a display name to something safe for one path segment while keeping a
 * recognizable stem and extension. Returns `file` rather than an empty segment.
 */
export function sanitizeStorageFilename(raw: unknown): string {
  const value = typeof raw === "string" ? raw : "";
  const base = value.replace(/\\/g, "/").split("/").pop() ?? "";
  const ascii = base
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7e]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();

  const dot = ascii.lastIndexOf(".");
  const rawStem = dot > 0 ? ascii.slice(0, dot) : ascii;
  const rawExtension = dot > 0 ? ascii.slice(dot + 1) : "";

  const extension = rawExtension
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, MAX_EXTENSION_LENGTH);

  let stem = rawStem
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    // The SQL path constraint forbids `..` anywhere; never emit it.
    .replace(/\.{2,}/g, ".")
    .replace(/^[^A-Za-z0-9]+/, "")
    .replace(/[^A-Za-z0-9]+$/, "")
    .slice(0, MAX_FILENAME_LENGTH);

  if (!stem) stem = "file";

  const candidate = extension ? `${stem}.${extension}` : stem;
  // Re-check the exact contract the SQL constraint enforces.
  if (FILENAME_SEGMENT.test(candidate)) return candidate;

  const fallbackStem = stem.replace(/[^A-Za-z0-9]/g, "").slice(0, 40) || "file";
  return extension ? `${fallbackStem}.${extension}` : fallbackStem;
}

export interface BuildStoragePathInput {
  userId: string;
  projectId: string | null;
  category: StorageCategory;
  fileId: string;
  filename: string;
}

/** Build the canonical private path, or `null` when any segment is unsafe. */
export function buildStorageObjectPath(input: BuildStoragePathInput): string | null {
  if (!USER_SEGMENT.test(input.userId)) return null;
  if (input.projectId !== null && !PROJECT_SEGMENT.test(input.projectId)) return null;
  if (!FILE_SEGMENT.test(input.fileId)) return null;
  const filename = sanitizeStorageFilename(input.filename);
  if (!FILENAME_SEGMENT.test(filename) || filename.includes("..")) return null;

  return [
    input.userId,
    input.projectId ?? "user",
    input.category,
    input.fileId,
    filename,
  ].join("/");
}

/**
 * The public copy uses the same five-segment shape with a `public-assets`
 * category segment. It is derived only by the publish RPC; the browser never
 * supplies it.
 */
export function buildPublicObjectPath(input: {
  userId: string;
  projectId: string | null;
  fileId: string;
  filename: string;
}): string | null {
  return buildStorageObjectPath({
    userId: input.userId,
    projectId: input.projectId,
    category: "public-assets",
    fileId: input.fileId,
    filename: input.filename,
  });
}

export interface ParsedStoragePath {
  userId: string;
  projectSegment: string;
  category: StorageCategory;
  fileId: string;
  filename: string;
}

/** Strict parser shared by validation and tests. Returns `null` if unsafe. */
export function parseStoragePath(path: unknown): ParsedStoragePath | null {
  if (typeof path !== "string" || path.length === 0 || path.length > 400) return null;
  if (path.includes("..") || path.startsWith("/") || path.includes("\\")) return null;

  const parts = path.split("/");
  if (parts.length !== 5) return null;
  const [userId, projectSegment, category, fileId, filename] = parts;

  if (!USER_SEGMENT.test(userId)) return null;
  if (projectSegment !== "user" && !PROJECT_SEGMENT.test(projectSegment)) return null;
  if (
    category !== "user-uploads" &&
    category !== "generated-assets" &&
    category !== "chat-attachments" &&
    category !== "project-assets" &&
    category !== "public-assets"
  ) {
    return null;
  }
  if (!FILE_SEGMENT.test(fileId)) return null;
  if (!FILENAME_SEGMENT.test(filename)) return null;

  return { userId, projectSegment, category, fileId, filename };
}

/** True when the path starts inside the given user's folder. */
export function pathBelongsToUser(path: unknown, userId: string): boolean {
  const parsed = parseStoragePath(path);
  return parsed !== null && parsed.userId === userId;
}
