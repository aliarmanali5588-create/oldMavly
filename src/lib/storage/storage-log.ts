/**
 * ═══ UNIFIED STORAGE — STRUCTURED, REDACTED OBSERVABILITY ═══════════════════
 *
 * Allowlisted fields only. A signed URL, a token, a bucket credential, a storage
 * path, a filename or file content must never reach a log line: those are the
 * values that turn a diagnostic into a data leak.
 */

export type StorageEventName =
  | "storage.upload_initiated"
  | "storage.upload_completed"
  | "storage.upload_failed"
  | "storage.download_authorized"
  | "storage.download_denied"
  | "storage.file_deleted"
  | "storage.delete_failed"
  | "storage.cleanup_retry"
  | "storage.quota_exceeded"
  | "storage.file_rejected"
  | "storage.publish_changed";

const EVENT_ALLOWLIST = new Set<StorageEventName>([
  "storage.upload_initiated",
  "storage.upload_completed",
  "storage.upload_failed",
  "storage.download_authorized",
  "storage.download_denied",
  "storage.file_deleted",
  "storage.delete_failed",
  "storage.cleanup_retry",
  "storage.quota_exceeded",
  "storage.file_rejected",
  "storage.publish_changed",
]);

/** Only these keys survive. Anything else is dropped, not serialized. */
const FIELD_ALLOWLIST = new Set([
  "fileId",
  "projectId",
  "category",
  "status",
  "code",
  "sizeBytes",
  "durationMs",
  "count",
  "visibility",
  "mode",
]);

export interface StorageLogEvent {
  event: StorageEventName;
  fileId?: string;
  projectId?: string | null;
  category?: string;
  status?: string;
  code?: string;
  sizeBytes?: number;
  durationMs?: number;
  count?: number;
  visibility?: string;
  mode?: string;
}

export function logStorageEvent(input: StorageLogEvent): void {
  if (!EVENT_ALLOWLIST.has(input.event)) return;

  const fields: Record<string, unknown> = { event: input.event };
  for (const [key, value] of Object.entries(input)) {
    if (key === "event") continue;
    if (!FIELD_ALLOWLIST.has(key)) continue;
    if (value === undefined) continue;
    if (key === "sizeBytes" && typeof value === "number") {
      fields.sizeBytes = Math.max(0, Math.floor(value));
      continue;
    }
    if (typeof value === "string" && value.length > 120) continue;
    fields[key] = value;
  }

  console.info(`[storage] ${JSON.stringify(fields)}`);
}
