/**
 * ═══ UNIFIED STORAGE — SERVER CONFIGURATION ═════════════════════════════════
 *
 * Server-only. The feature is explicitly opt-in, matching every other storage
 * feature in this repository: with the flag unset the generic routes answer a
 * truthful 503 and existing attachments/images/snapshots are untouched.
 *
 * The bucket names are constants (not environment values) so a deployment
 * cannot point the same policies at a different bucket by accident. Limits live
 * in the database (`storage_settings`) — see STORAGE_DEFAULT_LIMITS for the
 * display fallback.
 */

import { DEFAULT_STORAGE_LIMITS, type StorageLimits } from "./storage-types";

export const STORAGE_FEATURE_FLAG = "MAVLY_FILE_STORAGE_ENABLED";

/** Signed upload tokens from Supabase Storage live for 2 hours. */
export const SIGNED_UPLOAD_TOKEN_SECONDS = 120 * 60;
/** Download URLs are deliberately shorter than that. */
export const SIGNED_DOWNLOAD_SECONDS = 300;
export const SIGNED_DOWNLOAD_MAX_SECONDS = 900;
export const SIGNED_DOWNLOAD_MIN_SECONDS = 60;

/** Pending rows expire after 24 h server-side; the client is told this window. */
export const PENDING_COMPLETION_SECONDS = 24 * 60 * 60;

export function isFileStorageEnabled(): boolean {
  const value = process.env[STORAGE_FEATURE_FLAG];
  if (typeof value !== "string") return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/** Display-only limits until the settings row is read. */
export const STORAGE_DISPLAY_LIMITS: StorageLimits = { ...DEFAULT_STORAGE_LIMITS };

/**
 * The exact reason a caller cannot use generic storage, or `null` when it can.
 * Never includes a secret value.
 */
export function storageConfigProblem(): string | null {
  if (!isFileStorageEnabled()) {
    return `${STORAGE_FEATURE_FLAG} is not enabled on this deployment.`;
  }
  return null;
}

export function clampDownloadSeconds(value: number): number {
  if (!Number.isFinite(value)) return SIGNED_DOWNLOAD_SECONDS;
  return Math.min(
    SIGNED_DOWNLOAD_MAX_SECONDS,
    Math.max(SIGNED_DOWNLOAD_MIN_SECONDS, Math.floor(value)),
  );
}
