/**
 * ═══ UNIFIED STORAGE — METADATA PROJECTION AND PAGINATION (PURE) ═════════════
 *
 * PostgREST rows become browser-safe views here. Internal storage paths, the
 * physical bucket for private files and any storage credential are never
 * included: a browser sees a file id, safe metadata and (only when explicitly
 * published) a public URL.
 */

import { storageError, type StorageErrorShape } from "./storage-errors";
import type { StorageObjectRow, StorageObjectView } from "./storage-types";

export const STORAGE_LIST_DEFAULT_LIMIT = 20;
export const STORAGE_LIST_MAX_LIMIT = 100;

export interface StorageListQuery {
  limit: number;
  offset: number;
}

export type StorageListQueryResult =
  | { ok: true; query: StorageListQuery }
  | { ok: false; error: StorageErrorShape };

function integerParam(value: string | null, fallback: number): number | null {
  if (value === null || value.trim() === "") return fallback;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Bounded, non-negative pagination. Invalid input is a 400, not a default. */
export function parseStorageListQuery(params: URLSearchParams): StorageListQueryResult {
  const limit = integerParam(params.get("limit"), STORAGE_LIST_DEFAULT_LIMIT);
  const offset = integerParam(params.get("offset"), 0);

  if (limit === null || limit < 1 || limit > STORAGE_LIST_MAX_LIMIT) {
    return {
      ok: false,
      error: storageError("VALIDATION", {
        error: `limit must be a whole number between 1 and ${STORAGE_LIST_MAX_LIMIT}.`,
      }),
    };
  }
  if (offset === null) {
    return {
      ok: false,
      error: storageError("VALIDATION", { error: "offset must be a whole number." }),
    };
  }
  return { ok: true, query: { limit, offset } };
}

export function storageObjectView(row: StorageObjectRow): StorageObjectView {
  return {
    id: row.id,
    projectId: row.project_id ?? null,
    bucketId: row.bucket_id,
    category: row.category,
    name: row.original_filename,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    visibility: row.visibility,
    status: row.status,
    scanStatus: row.scan_status,
    checksum: row.checksum,
    publicUrl: row.visibility === "public" ? row.public_url : null,
    failureReason: row.failure_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The exact column list the client may read. Never `*`. */
export const STORAGE_OBJECT_COLUMNS = [
  "id",
  "user_id",
  "project_id",
  "bucket_id",
  "object_path",
  "original_filename",
  "mime_type",
  "size_bytes",
  "category",
  "visibility",
  "status",
  "scan_status",
  "checksum",
  "public_path",
  "public_url",
  "metadata",
  "failure_reason",
  "created_at",
  "updated_at",
  "completed_at",
  "deleted_at",
].join(",");
