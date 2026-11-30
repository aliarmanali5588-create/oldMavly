/**
 * ═══ UNIFIED STORAGE — SHARED VOCABULARY ═════════════════════════════════════
 *
 * Client-safe types only. Nothing here reads the environment, a Supabase client
 * or a bucket. The logical categories are NOT physical buckets: every new upload
 * lands in the private `mavly-storage` bucket, and only an explicit publish
 * copies it into the public `mavly-public` bucket.
 *
 * ⚠️ THIS LAYER IS ADDITIVE. Chat attachments, generated images, Android
 * artifacts and snapshots keep their existing tables, RPCs and buckets (see
 * FILE_STORAGE_AUDIT.md). Do not route those proven paths through this module
 * without migrating their policies first.
 */

export const STORAGE_PRIVATE_BUCKET = "mavly-storage";
export const STORAGE_PUBLIC_BUCKET = "mavly-public";

export const STORAGE_CATEGORIES = [
  "user-uploads",
  "generated-assets",
  "chat-attachments",
  "project-assets",
  "public-assets",
] as const;

export type StorageCategory = (typeof STORAGE_CATEGORIES)[number];

export const STORAGE_STATUSES = [
  "pending",
  "ready",
  "failed",
  "deleting",
  "deleted",
] as const;

export type StorageStatus = (typeof STORAGE_STATUSES)[number];

export type StorageVisibility = "private" | "public";

export type StorageScanStatus =
  | "not_required"
  | "pending"
  | "clean"
  | "failed";

export type StorageFileFamily =
  | "image"
  | "document"
  | "data"
  | "video"
  | "audio";

/** Limits mirrored from `storage_settings`; the database stays authoritative. */
export interface StorageLimits {
  maxFileBytes: number;
  userQuotaBytes: number;
  projectQuotaBytes: number;
  maxObjectsPerProject: number;
}

/** Fallbacks used only when the settings row has not been read yet. */
export const DEFAULT_STORAGE_LIMITS: StorageLimits = {
  maxFileBytes: 26_214_400,
  userQuotaBytes: 1_073_741_824,
  projectQuotaBytes: 536_870_912,
  maxObjectsPerProject: 2_000,
};

/** Categories a caller may explicitly publish. Never chat/user uploads. */
export const PUBLISHABLE_CATEGORIES: readonly StorageCategory[] = [
  "project-assets",
  "public-assets",
  "generated-assets",
];

/** One row of `public.storage_objects`, snake_case as PostgREST returns it. */
export interface StorageObjectRow {
  id: string;
  user_id: string;
  project_id: string | null;
  bucket_id: string;
  object_path: string;
  original_filename: string;
  mime_type: string;
  size_bytes: number;
  category: StorageCategory;
  visibility: StorageVisibility;
  status: StorageStatus;
  scan_status: StorageScanStatus;
  checksum: string | null;
  public_path: string | null;
  public_url: string | null;
  metadata: Record<string, unknown> | null;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  deleted_at: string | null;
}

/** The only file shape a route returns to a browser. */
export interface StorageObjectView {
  id: string;
  projectId: string | null;
  bucketId: string;
  category: StorageCategory;
  name: string;
  mimeType: string;
  sizeBytes: number;
  visibility: StorageVisibility;
  status: StorageStatus;
  scanStatus: StorageScanStatus;
  checksum: string | null;
  publicUrl: string | null;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StorageUsageView {
  scope: "user" | "project";
  projectId: string | null;
  accountedBytes: number;
  readyBytes: number;
  pendingBytes: number;
  objectCount: number;
  pendingCount: number;
  failedCount: number;
  deletedCount: number;
  byCategory: Record<string, number>;
  limits: StorageLimits;
}

export type StorageInitMode = "signed" | "server";

export interface StorageUploadInitRequest {
  projectId: string | null;
  category: StorageCategory;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  mode?: StorageInitMode;
}

export interface StorageUploadAuthorization {
  id: string;
  bucketId: string;
  objectPath: string;
  category: StorageCategory;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  mode: StorageInitMode;
  uploadUrl?: string;
  uploadToken?: string;
  /** Seconds until the completion window closes (the row's pending TTL). */
  completionWindowSeconds: number;
}

export interface StorageDownloadAuthorization {
  url: string;
  expiresAt: string;
  visibility: StorageVisibility;
}
