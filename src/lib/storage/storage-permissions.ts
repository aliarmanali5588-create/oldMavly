/**
 * ═══ UNIFIED STORAGE — ACCESS RULES (PURE) ══════════════════════════════════
 *
 * These predicates are the readable statement of the policy. The database
 * repeats the important ones (RLS and the owner-checked RPCs), so a mistake here
 * is not the only line of defence — but a route must still call them before it
 * mints a URL or mutates state.
 */

import {
  PUBLISHABLE_CATEGORIES,
  type StorageCategory,
  type StorageObjectRow,
  type StorageStatus,
  type StorageVisibility,
} from "./storage-types";

/** Deleted and still-pending rows are not downloadable. */
export function isDownloadableStatus(status: StorageStatus): boolean {
  return status === "ready" || status === "deleting";
}

export function canReadObject(input: {
  row: Pick<StorageObjectRow, "user_id" | "visibility" | "status">;
  userId: string;
}): boolean {
  if (input.row.user_id === input.userId) {
    return input.row.status !== "deleted";
  }
  return input.row.visibility === "public" && input.row.status === "ready";
}

export function canDownloadObject(input: {
  row: Pick<StorageObjectRow, "user_id" | "visibility" | "status">;
  userId: string;
}): boolean {
  if (!isDownloadableStatus(input.row.status)) return false;
  return canReadObject(input);
}

/** Only the owner may delete, and only from a state deletion can start from. */
export function canDeleteObject(input: {
  row: Pick<StorageObjectRow, "user_id" | "status">;
  userId: string;
}): boolean {
  return (
    input.row.user_id === input.userId &&
    (input.row.status === "ready" ||
      input.row.status === "failed" ||
      input.row.status === "deleting")
  );
}

export function canManageObject(input: {
  row: Pick<StorageObjectRow, "user_id">;
  userId: string;
}): boolean {
  return input.row.user_id === input.userId;
}

export function canPublishCategory(category: StorageCategory): boolean {
  return PUBLISHABLE_CATEGORIES.includes(category);
}

export function canPublishObject(input: {
  row: Pick<StorageObjectRow, "user_id" | "status" | "category" | "visibility">;
  userId: string;
}): boolean {
  return (
    input.row.user_id === input.userId &&
    input.row.status === "ready" &&
    input.row.visibility === "private" &&
    canPublishCategory(input.row.category)
  );
}

export function canUnpublishObject(input: {
  row: Pick<StorageObjectRow, "user_id" | "visibility" | "public_path">;
  userId: string;
}): boolean {
  return (
    input.row.user_id === input.userId &&
    input.row.visibility === "public" &&
    typeof input.row.public_path === "string" &&
    input.row.public_path.length > 0
  );
}

/** Public delivery is allowed only when the row is explicitly published. */
export function isPubliclyReadable(input: {
  visibility: StorageVisibility;
  status: StorageStatus;
  publicUrl: string | null;
}): boolean {
  return (
    input.visibility === "public" &&
    input.status === "ready" &&
    typeof input.publicUrl === "string" &&
    input.publicUrl.length > 0
  );
}
