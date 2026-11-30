/**
 * ═══ UNIFIED STORAGE — ERROR VOCABULARY AND HTTP MAPPING (PURE) ══════════════
 *
 * One place turns a storage failure into a stable code, a human message, an
 * HTTP status and a retry hint. Route handlers never invent their own mapping,
 * and a raw Postgres/Storage message is never forwarded to a browser.
 */

export type StorageErrorCode =
  | "STORAGE_DISABLED"
  | "MIGRATION_REQUIRED"
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "VALIDATION"
  | "FILE_TOO_LARGE"
  | "UNSUPPORTED_FORMAT"
  | "MIME_MISMATCH"
  | "SIGNATURE_MISMATCH"
  | "UNSAFE_FILE"
  | "CATEGORY_MIME_NOT_ALLOWED"
  | "INVALID_FILENAME"
  | "QUOTA_EXCEEDED"
  | "PROJECT_QUOTA_EXCEEDED"
  | "CATEGORY_QUOTA_EXCEEDED"
  | "OBJECT_LIMIT"
  | "NOT_FOUND"
  | "NOT_READY"
  | "NOT_PUBLISHABLE"
  | "NOT_PENDING"
  | "ALREADY_PUBLIC"
  | "OBJECT_MISSING"
  | "STORAGE_FAILED"
  | "DELETION_FAILED"
  | "RATE_LIMITED"
  | "CONFLICT";

export interface StorageErrorShape {
  ok: false;
  code: StorageErrorCode;
  error: string;
  status: number;
  retryable: boolean;
}

const DEFINITIONS: Record<
  StorageErrorCode,
  { status: number; error: string; retryable: boolean }
> = {
  STORAGE_DISABLED: {
    status: 503,
    error: "Project file storage is not enabled on this deployment.",
    retryable: false,
  },
  MIGRATION_REQUIRED: {
    status: 503,
    error:
      "File storage needs supabase/migrations/95_project_file_storage.sql to be applied.",
    retryable: false,
  },
  UNAUTHENTICATED: { status: 401, error: "You must be signed in to do that.", retryable: false },
  FORBIDDEN: { status: 403, error: "You don't have access to that file.", retryable: false },
  VALIDATION: { status: 400, error: "The request is not valid.", retryable: false },
  FILE_TOO_LARGE: { status: 413, error: "The file is larger than allowed.", retryable: false },
  UNSUPPORTED_FORMAT: { status: 415, error: "That file type is not supported.", retryable: false },
  MIME_MISMATCH: { status: 415, error: "The file's type does not match its contents.", retryable: false },
  SIGNATURE_MISMATCH: { status: 415, error: "The file's contents do not match its type.", retryable: false },
  UNSAFE_FILE: { status: 415, error: "That file cannot be stored.", retryable: false },
  CATEGORY_MIME_NOT_ALLOWED: {
    status: 415,
    error: "That file type cannot be stored in this category.",
    retryable: false,
  },
  INVALID_FILENAME: { status: 400, error: "The file name is not valid.", retryable: false },
  QUOTA_EXCEEDED: {
    status: 413,
    error: "Your storage is full. Delete a file before uploading another.",
    retryable: false,
  },
  PROJECT_QUOTA_EXCEEDED: {
    status: 413,
    error: "This project's storage is full. Delete a file before uploading another.",
    retryable: false,
  },
  CATEGORY_QUOTA_EXCEEDED: {
    status: 413,
    error: "This category's storage limit has been reached.",
    retryable: false,
  },
  OBJECT_LIMIT: {
    status: 413,
    error: "This project has reached its file count limit.",
    retryable: false,
  },
  NOT_FOUND: { status: 404, error: "That file does not exist.", retryable: false },
  NOT_READY: { status: 409, error: "That file is not ready yet.", retryable: false },
  NOT_PUBLISHABLE: { status: 409, error: "That file category cannot be published.", retryable: false },
  NOT_PENDING: { status: 409, error: "That upload is no longer pending.", retryable: false },
  ALREADY_PUBLIC: { status: 409, error: "That file is already public.", retryable: false },
  OBJECT_MISSING: {
    status: 409,
    error: "The uploaded file was not found in storage. Upload it again.",
    retryable: false,
  },
  STORAGE_FAILED: { status: 503, error: "Storage is temporarily unavailable.", retryable: true },
  DELETION_FAILED: {
    status: 503,
    error: "The file could not be removed from storage yet. Try again.",
    retryable: true,
  },
  RATE_LIMITED: { status: 429, error: "Too many storage requests. Try again shortly.", retryable: true },
  CONFLICT: { status: 409, error: "That file already exists.", retryable: false },
};

/**
 * Map an upload-validation code onto this vocabulary. Several validation codes
 * have no separate error code (`EMPTY_FILE` is just invalid input), so the
 * mapping is explicit rather than a cast that would miss a key at runtime.
 */
export function storageErrorFromValidation(
  code: string,
  message: string,
): StorageErrorShape {
  switch (code) {
    case "FILE_TOO_LARGE":
      return storageError("FILE_TOO_LARGE", { error: message });
    case "UNSUPPORTED_FORMAT":
      return storageError("UNSUPPORTED_FORMAT", { error: message });
    case "MIME_MISMATCH":
      return storageError("MIME_MISMATCH", { error: message });
    case "SIGNATURE_MISMATCH":
      return storageError("SIGNATURE_MISMATCH", { error: message });
    case "UNSAFE_FILE":
      return storageError("UNSAFE_FILE", { error: message });
    case "CATEGORY_MIME_NOT_ALLOWED":
      return storageError("CATEGORY_MIME_NOT_ALLOWED", { error: message });
    case "INVALID_FILENAME":
      return storageError("INVALID_FILENAME", { error: message });
    default:
      return storageError("VALIDATION", { error: message });
  }
}

export function storageError(
  code: StorageErrorCode,
  overrides: Partial<Pick<StorageErrorShape, "error" | "status" | "retryable">> = {},
): StorageErrorShape {
  const base = DEFINITIONS[code];
  return {
    ok: false,
    code,
    status: overrides.status ?? base.status,
    error: overrides.error ?? base.error,
    retryable: overrides.retryable ?? base.retryable,
  };
}

/**
 * Map a database/storage error to a stable code. The RPCs raise tokens such as
 * `STORAGE_QUOTA_EXCEEDED`; anything unrecognized is a retryable storage error,
 * never a guessed success.
 */
export function storageErrorFromMessage(message: unknown): StorageErrorShape {
  const text = typeof message === "string" ? message : "";
  const match = text.match(/\b(STORAGE_[A-Z_]+|PROJECT_FORBIDDEN)\b/);
  const token = match?.[1] ?? "";

  switch (token) {
    case "PROJECT_FORBIDDEN":
      return storageError("FORBIDDEN");
    case "STORAGE_UNAUTHENTICATED":
      return storageError("UNAUTHENTICATED");
    case "STORAGE_FORBIDDEN":
      return storageError("FORBIDDEN");
    case "STORAGE_QUOTA_EXCEEDED":
      return storageError("QUOTA_EXCEEDED");
    case "STORAGE_PROJECT_QUOTA_EXCEEDED":
      return storageError("PROJECT_QUOTA_EXCEEDED");
    case "STORAGE_CATEGORY_QUOTA_EXCEEDED":
      return storageError("CATEGORY_QUOTA_EXCEEDED");
    case "STORAGE_OBJECT_LIMIT":
      return storageError("OBJECT_LIMIT");
    case "STORAGE_NOT_PENDING":
      return storageError("NOT_PENDING");
    case "STORAGE_NOT_READY":
      return storageError("NOT_READY");
    case "STORAGE_NOT_DELETING":
      return storageError("CONFLICT", { error: "That file is not being deleted." });
    case "STORAGE_NOT_PUBLISHING":
      return storageError("NOT_PUBLISHABLE");
    case "STORAGE_CATEGORY_NOT_PUBLISHABLE":
      return storageError("NOT_PUBLISHABLE");
    case "STORAGE_CATEGORY_REQUIRES_PROJECT":
      return storageError("VALIDATION", {
        error: "This file category requires a project.",
      });
    case "STORAGE_PATH_INVALID":
    case "STORAGE_INVALID":
      return storageError("VALIDATION");
    case "STORAGE_MIME_NOT_ALLOWED":
      return storageError("CATEGORY_MIME_NOT_ALLOWED");
    case "STORAGE_SIZE_INVALID":
      return storageError("FILE_TOO_LARGE");
    default:
      break;
  }

  // Missing function/table/column ⇒ the migration has not been applied.
  if (
    text.includes("42P01") ||
    text.includes("42703") ||
    text.includes("42883") ||
    text.includes("PGRST202") ||
    text.includes("schema cache") ||
    text.includes("Could not find the function")
  ) {
    return storageError("MIGRATION_REQUIRED");
  }

  return storageError("STORAGE_FAILED");
}
