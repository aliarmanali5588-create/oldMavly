/**
 * ═══ UNIFIED STORAGE SERVICE (SERVER ONLY) ══════════════════════════════════
 *
 * One place performs every generic file operation. Route handlers do not call
 * `client.storage` or insert into `storage_objects`; they call this service with
 * a caller-scoped Supabase client and the verified session user id.
 *
 * Invariants:
 *
 *   · The caller supplies its OWN RLS client. No service-role client is created,
 *     so a policy mistake cannot be bypassed by this module.
 *   · A path is always derived server-side from the verified user, the owned
 *     project slug, the category and a server-minted UUID.
 *   · Quota admission and completion are database transactions (migration 95).
 *     This layer never computes the reservation itself.
 *   · An upload is `ready` only after `info()` proves the object exists and its
 *     real size is committed. A signed URL alone proves nothing.
 *   · Publication is an explicit two-step copy; it cannot be implied by a MIME
 *     type, a path or a browser flag.
 *   · Deletion is two-phase. A failed object removal keeps the row `deleting`
 *     so a retry (DELETE again) can finish and usage stays truthful.
 */

import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";

import {
  PENDING_COMPLETION_SECONDS,
  STORAGE_DISPLAY_LIMITS,
  clampDownloadSeconds,
} from "./storage-config";
import {
  storageError,
  storageErrorFromMessage,
  storageErrorFromValidation,
  type StorageErrorShape,
} from "./storage-errors";
import { logStorageEvent } from "./storage-log";
import {
  STORAGE_OBJECT_COLUMNS,
  storageObjectView,
  type StorageListQuery,
} from "./storage-metadata";
import { buildPublicObjectPath, buildStorageObjectPath, sanitizeStorageFilename } from "./storage-paths";
import {
  canDeleteObject,
  canDownloadObject,
  canPublishObject,
  canUnpublishObject,
} from "./storage-permissions";
import {
  PREVIEW_MAX_BYTES,
  buildTextPreview,
  previewKindFor,
  previewUsesSignedUrl,
} from "./storage-preview";
import { usageViewFromRpc } from "./storage-quotas";
import type { StorageProvider } from "./storage-provider";
import {
  STORAGE_PRIVATE_BUCKET,
  STORAGE_PUBLIC_BUCKET,
  STORAGE_STATUSES,
  type StorageCategory,
  type StorageDownloadAuthorization,
  type StorageLimits,
  type StorageObjectRow,
  type StorageObjectView,
  type StorageStatus,
  type StorageUploadAuthorization,
  type StorageUploadInitRequest,
  type StorageUsageView,
} from "./storage-types";
import { validateStorageUpload } from "./storage-validation";

export type StorageServiceResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: StorageErrorShape };

function fail(error: StorageErrorShape): { ok: false; error: StorageErrorShape } {
  return { ok: false, error };
}

export interface StorageService {
  initUpload(input: StorageUploadInitRequest): Promise<StorageServiceResult<StorageUploadAuthorization>>;
  completeUpload(input: {
    fileId: string;
    sizeBytes?: number;
    checksum?: string | null;
  }): Promise<StorageServiceResult<{ id: string; status: StorageStatus; sizeBytes: number }>>;
  uploadFile(input: {
    projectId: string | null;
    category: StorageCategory;
    filename: string;
    declaredMime: string;
    bytes: Uint8Array;
  }): Promise<StorageServiceResult<StorageObjectView>>;
  listFiles(input: {
    projectId?: string | null;
    category?: StorageCategory | null;
    status?: StorageStatus | null;
    query: StorageListQuery;
  }): Promise<StorageServiceResult<{ items: StorageObjectView[]; hasMore: boolean; limit: number; offset: number }>>;
  getFile(fileId: string): Promise<StorageServiceResult<StorageObjectView>>;
  createDownloadUrl(
    fileId: string,
    expiresInSeconds?: number,
  ): Promise<StorageServiceResult<StorageDownloadAuthorization>>;
  previewFile(fileId: string): Promise<StorageServiceResult<Record<string, unknown>>>;
  deleteFile(fileId: string): Promise<StorageServiceResult<{ id: string; status: StorageStatus }>>;
  publishFile(fileId: string): Promise<StorageServiceResult<StorageObjectView>>;
  unpublishFile(fileId: string): Promise<StorageServiceResult<StorageObjectView>>;
  getUsage(projectId: string | null): Promise<StorageServiceResult<StorageUsageView>>;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface StorageSettingsRow {
  max_file_bytes: number;
  user_quota_bytes: number;
  project_quota_bytes: number;
  max_objects_per_project: number;
}

function validId(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

export function createStorageService(input: {
  client: SupabaseClient;
  userId: string;
  provider: StorageProvider;
}): StorageService {
  const { client, userId, provider } = input;

  async function readLimits(): Promise<StorageLimits> {
    try {
      const { data } = await client
        .from("storage_settings")
        .select(
          "max_file_bytes,user_quota_bytes,project_quota_bytes,max_objects_per_project",
        )
        .eq("id", true)
        .maybeSingle();
      const row = data as StorageSettingsRow | null;
      if (!row) return { ...STORAGE_DISPLAY_LIMITS };
      return {
        maxFileBytes: Number(row.max_file_bytes) || STORAGE_DISPLAY_LIMITS.maxFileBytes,
        userQuotaBytes: Number(row.user_quota_bytes) || STORAGE_DISPLAY_LIMITS.userQuotaBytes,
        projectQuotaBytes:
          Number(row.project_quota_bytes) || STORAGE_DISPLAY_LIMITS.projectQuotaBytes,
        maxObjectsPerProject:
          Number(row.max_objects_per_project) ||
          STORAGE_DISPLAY_LIMITS.maxObjectsPerProject,
      };
    } catch {
      return { ...STORAGE_DISPLAY_LIMITS };
    }
  }

  async function loadRow(fileId: string): Promise<StorageServiceResult<StorageObjectRow>> {
    if (!validId(fileId)) return fail(storageError("NOT_FOUND"));
    const { data, error } = await client
      .from("storage_objects")
      .select(STORAGE_OBJECT_COLUMNS)
      .eq("id", fileId)
      .eq("user_id", userId)
      .maybeSingle();
    if (error) return fail(storageErrorFromMessage(error.message));
    if (!data) return fail(storageError("NOT_FOUND"));
    return { ok: true, data: data as unknown as StorageObjectRow };
  }

  async function callRpc<T>(
    name: string,
    params: Record<string, unknown>,
  ): Promise<StorageServiceResult<T>> {
    const { data, error } = await client.rpc(name, params);
    if (error) return fail(storageErrorFromMessage(error.message));
    return { ok: true, data: (data ?? {}) as T };
  }

  /**
   * Discard an object whose upload/completion failed, without leaving bytes in
   * Storage. The row must be failed before it can start deletion.
   */
  async function discardObject(id: string, path: string): Promise<void> {
    await client.rpc("fail_storage_object", { p_id: id, p_reason: "upload_failed" });
    const begun = await client.rpc("begin_storage_delete", { p_id: id });
    if (begun.error) return;
    await provider.remove(STORAGE_PRIVATE_BUCKET, path);
    await client.rpc("complete_storage_delete", { p_id: id });
  }

  /**
   * Expire abandoned pending uploads and remove their orphaned bytes.
   *
   * The RPC releases the quota reservation and marks the row failed. A failed
   * row is still an object in Storage, so the same two-phase deletion the API
   * uses is applied to it: failed → deleting → remove → deleted. This is
   * bounded and best-effort; a failure on one row never blocks a new upload.
   */
  async function expireAndCleanup(): Promise<void> {
    const expired = await client.rpc("expire_storage_objects");
    if (expired.error) return;
    const count = typeof expired.data === "number" ? expired.data : 0;
    if (count <= 0) return;

    const { data } = await client
      .from("storage_objects")
      .select("id")
      .eq("user_id", userId)
      .eq("status", "failed")
      .eq("failure_reason", "upload_expired")
      .order("created_at", { ascending: true })
      .limit(20);

    for (const candidate of (data ?? []) as Array<{ id: string }>) {
      const begun = await client.rpc("begin_storage_delete", { p_id: candidate.id });
      if (begun.error || !begun.data) continue;
      const payload = begun.data as { status?: string; object_path?: string };
      if (payload.status === "deleted" || !payload.object_path) continue;
      const removed = await provider.remove(STORAGE_PRIVATE_BUCKET, payload.object_path);
      if (removed.ok === false) continue;
      await client.rpc("complete_storage_delete", { p_id: candidate.id });
    }
  }

  return {
    async initUpload(request) {
      const started = Date.now();
      const limits = await readLimits();

      const validation = validateStorageUpload({
        filename: request.filename,
        declaredMime: request.mimeType,
        sizeBytes: request.sizeBytes,
        maxFileBytes: limits.maxFileBytes,
        category: request.category,
      });
      if (validation.ok === false) {
        logStorageEvent({
          event: "storage.file_rejected",
          projectId: request.projectId,
          category: request.category,
          code: validation.code,
        });
        return fail(storageErrorFromValidation(validation.code, validation.error));
      }

      // Releasing abandoned reservations is cheap and keeps the quota honest.
      await expireAndCleanup();

      const id = randomUUID();
      const objectPath = buildStorageObjectPath({
        userId,
        projectId: request.projectId,
        category: request.category,
        fileId: id,
        filename: validation.filename,
      });
      if (!objectPath) return fail(storageError("INVALID_FILENAME"));

      const mode = request.mode ?? "signed";
      const reserved = await callRpc<Record<string, unknown>>("reserve_storage_object", {
        p_id: id,
        p_project_id: request.projectId,
        p_category: request.category,
        p_bucket_id: STORAGE_PRIVATE_BUCKET,
        p_object_path: objectPath,
        p_original_filename: validation.filename,
        p_mime_type: validation.mimeType,
        p_size_bytes: request.sizeBytes,
        p_visibility: "private",
        p_metadata: {
          mode,
          extension: validation.extension,
          family: validation.family,
        },
      });
      if (reserved.ok === false) return reserved;

      const authorization: StorageUploadAuthorization = {
        id,
        bucketId: STORAGE_PRIVATE_BUCKET,
        objectPath,
        category: request.category,
        filename: validation.filename,
        mimeType: validation.mimeType,
        sizeBytes: request.sizeBytes,
        mode,
        completionWindowSeconds: PENDING_COMPLETION_SECONDS,
      };

      if (mode === "signed") {
        const signed = await provider.createSignedUploadUrl(
          STORAGE_PRIVATE_BUCKET,
          objectPath,
        );
        if (signed.ok === false) {
          await client.rpc("fail_storage_object", {
            p_id: id,
            p_reason: "upload_authorization_failed",
          });
          logStorageEvent({
            event: "storage.upload_failed",
            fileId: id,
            projectId: request.projectId,
            category: request.category,
            code: "STORAGE_FAILED",
          });
          return fail(storageError("STORAGE_FAILED"));
        }
        authorization.uploadUrl = signed.data.signedUrl;
        authorization.uploadToken = signed.data.token;
      }

      logStorageEvent({
        event: "storage.upload_initiated",
        fileId: id,
        projectId: request.projectId,
        category: request.category,
        sizeBytes: request.sizeBytes,
        mode,
        durationMs: Date.now() - started,
      });
      return { ok: true, data: authorization };
    },

    async completeUpload({ fileId, sizeBytes, checksum }) {
      const row = await loadRow(fileId);
      if (row.ok === false) return row;

      if (row.data.status === "ready") {
        return {
          ok: true,
          data: { id: row.data.id, status: "ready", sizeBytes: row.data.size_bytes },
        };
      }
      if (row.data.status !== "pending") {
        return fail(storageError("NOT_PENDING"));
      }

      // THE OBJECT MUST EXIST. This is not a URL check; it reads Storage's own
      // record of the stored object. A signed upload that never happened fails.
      const info = await provider.info(row.data.bucket_id, row.data.object_path);
      if (info.ok === false) {
        await client.rpc("fail_storage_object", {
          p_id: fileId,
          p_reason: "stored_object_missing",
        });
        logStorageEvent({
          event: "storage.upload_failed",
          fileId,
          projectId: row.data.project_id,
          category: row.data.category,
          code: "OBJECT_MISSING",
        });
        return fail(storageError("OBJECT_MISSING"));
      }

      const actualSize =
        info.data.sizeBytes ??
        (typeof sizeBytes === "number" && sizeBytes > 0 ? sizeBytes : 0);
      if (!actualSize || actualSize <= 0) {
        await client.rpc("fail_storage_object", {
          p_id: fileId,
          p_reason: "stored_object_empty",
        });
        return fail(storageError("OBJECT_MISSING"));
      }

      const completed = await callRpc<Record<string, unknown>>("complete_storage_object", {
        p_id: fileId,
        p_size_bytes: actualSize,
        p_checksum: typeof checksum === "string" ? checksum : null,
        p_scan_status: "not_required",
      });
      if (completed.ok === false) {
        // RAISE EXCEPTION rolls the RPC's own writes back, so the row may still
        // be pending. A transport failure may also hide a committed success:
        // re-read before releasing the reservation.
        const current = await loadRow(fileId);
        if (current.ok && current.data.status === "ready") {
          return {
            ok: true,
            data: { id: fileId, status: "ready", sizeBytes: current.data.size_bytes },
          };
        }
        if (
          completed.error.code === "QUOTA_EXCEEDED" ||
          completed.error.code === "PROJECT_QUOTA_EXCEEDED" ||
          completed.error.code === "FILE_TOO_LARGE"
        ) {
          await client.rpc("fail_storage_object", {
            p_id: fileId,
            p_reason: completed.error.code.toLowerCase(),
          });
        }
        return completed;
      }

      logStorageEvent({
        event: "storage.upload_completed",
        fileId,
        projectId: row.data.project_id,
        category: row.data.category,
        sizeBytes: actualSize,
        mode: "signed",
      });
      return {
        ok: true,
        data: { id: fileId, status: "ready", sizeBytes: actualSize },
      };
    },

    async uploadFile({ projectId, category, filename, declaredMime, bytes }) {
      const limits = await readLimits();
      const validation = validateStorageUpload({
        filename,
        declaredMime,
        sizeBytes: bytes.length,
        bytes,
        maxFileBytes: limits.maxFileBytes,
        category,
      });
      if (validation.ok === false) {
        logStorageEvent({
          event: "storage.file_rejected",
          projectId,
          category,
          code: validation.code,
        });
        return fail(storageErrorFromValidation(validation.code, validation.error));
      }

      await expireAndCleanup();

      const id = randomUUID();
      const objectPath = buildStorageObjectPath({
        userId,
        projectId,
        category,
        fileId: id,
        filename: validation.filename,
      });
      if (!objectPath) return fail(storageError("INVALID_FILENAME"));

      const reserved = await callRpc<Record<string, unknown>>("reserve_storage_object", {
        p_id: id,
        p_project_id: projectId,
        p_category: category,
        p_bucket_id: STORAGE_PRIVATE_BUCKET,
        p_object_path: objectPath,
        p_original_filename: validation.filename,
        p_mime_type: validation.mimeType,
        p_size_bytes: bytes.length,
        p_visibility: "private",
        p_metadata: {
          mode: "server",
          extension: validation.extension,
          family: validation.family,
        },
      });
      if (reserved.ok === false) return reserved;

      const uploaded = await provider.upload(
        STORAGE_PRIVATE_BUCKET,
        objectPath,
        bytes,
        validation.mimeType,
      );
      if (uploaded.ok === false) {
        await discardObject(id, objectPath);
        return fail(storageError("STORAGE_FAILED"));
      }

      const checksum = await sha256Hex(bytes);
      const completed = await callRpc<Record<string, unknown>>("complete_storage_object", {
        p_id: id,
        p_size_bytes: bytes.length,
        p_checksum: checksum,
        p_scan_status: "not_required",
      });
      if (completed.ok === false) {
        // A transport failure can hide a committed completion. Re-read before
        // throwing away bytes that may already be ready.
        const current = await loadRow(id);
        if (current.ok && current.data.status === "ready") {
          return { ok: true, data: storageObjectView(current.data) };
        }
        await discardObject(id, objectPath);
        return completed;
      }

      logStorageEvent({
        event: "storage.upload_completed",
        fileId: id,
        projectId,
        category,
        sizeBytes: bytes.length,
        mode: "server",
      });

      const reloaded = await loadRow(id);
      if (reloaded.ok === false) return reloaded;
      return { ok: true, data: storageObjectView(reloaded.data) };
    },

    async listFiles({ projectId, category, status, query }) {
      let request = client
        .from("storage_objects")
        .select(STORAGE_OBJECT_COLUMNS)
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false });

      if (projectId !== undefined && projectId !== null) {
        request = request.eq("project_id", projectId);
      }
      if (category) request = request.eq("category", category);
      if (status) request = request.eq("status", status);

      const { data, error } = await request.range(
        query.offset,
        query.offset + query.limit,
      );
      if (error) return fail(storageErrorFromMessage(error.message));

      const rows = (data ?? []) as unknown as StorageObjectRow[];
      const hasMore = rows.length > query.limit;
      return {
        ok: true,
        data: {
          items: rows.slice(0, query.limit).map(storageObjectView),
          hasMore,
          limit: query.limit,
          offset: query.offset,
        },
      };
    },

    async getFile(fileId) {
      const row = await loadRow(fileId);
      if (row.ok === false) return row;
      return { ok: true, data: storageObjectView(row.data) };
    },

    async createDownloadUrl(fileId, expiresInSeconds) {
      const row = await loadRow(fileId);
      if (row.ok === false) return row;

      if (!canDownloadObject({ row: row.data, userId })) {
        logStorageEvent({
          event: "storage.download_denied",
          fileId,
          projectId: row.data.project_id,
          code: "FORBIDDEN",
        });
        return fail(storageError("FORBIDDEN"));
      }

      const seconds = clampDownloadSeconds(expiresInSeconds ?? 300);
      const signed = await provider.createSignedUrl(
        row.data.bucket_id,
        row.data.object_path,
        seconds,
      );
      if (signed.ok === false) return fail(storageError("STORAGE_FAILED"));

      logStorageEvent({
        event: "storage.download_authorized",
        fileId,
        projectId: row.data.project_id,
        category: row.data.category,
        visibility: row.data.visibility,
      });
      return {
        ok: true,
        data: {
          url: signed.data.url,
          expiresAt: signed.data.expiresAt,
          visibility: row.data.visibility,
        },
      };
    },

    async previewFile(fileId) {
      const row = await loadRow(fileId);
      if (row.ok === false) return row;
      if (!canDownloadObject({ row: row.data, userId })) {
        return fail(storageError("FORBIDDEN"));
      }

      const kind = previewKindFor(row.data.mime_type, row.data.original_filename);
      const meta = {
        id: row.data.id,
        name: row.data.original_filename,
        mimeType: row.data.mime_type,
        sizeBytes: row.data.size_bytes,
        kind,
      };

      if (previewUsesSignedUrl(kind)) {
        const signed = await provider.createSignedUrl(
          row.data.bucket_id,
          row.data.object_path,
          300,
        );
        if (signed.ok === false) return fail(storageError("STORAGE_FAILED"));
        return {
          ok: true,
          data: {
            ...meta,
            url: signed.data.url,
            expiresAt: signed.data.expiresAt,
          },
        };
      }

      if (kind === "download-only") {
        return {
          ok: true,
          data: {
            ...meta,
            reason: "This file type is available as a secure download only.",
          },
        };
      }
      if (kind !== "text" && kind !== "json" && kind !== "csv") {
        // image/pdf were handled above; this keeps the union narrowed for the
        // text builder without a cast.
        return fail(storageError("STORAGE_FAILED"));
      }

      if (row.data.size_bytes > PREVIEW_MAX_BYTES) {
        return {
          ok: true,
          data: {
            ...meta,
            kind: "download-only",
            reason: "This file is too large to preview inline.",
          },
        };
      }

      const downloaded = await provider.download(
        row.data.bucket_id,
        row.data.object_path,
      );
      if (downloaded.ok === false) return fail(storageError("STORAGE_FAILED"));

      const body = buildTextPreview(kind, downloaded.data);
      if ("error" in body) {
        return fail(storageError("VALIDATION", { status: 415, error: body.error }));
      }
      return { ok: true, data: { ...meta, ...body } };
    },

    async deleteFile(fileId) {
      const row = await loadRow(fileId);
      if (row.ok === false) return row;
      if (!canDeleteObject({ row: row.data, userId })) {
        return fail(storageError("FORBIDDEN"));
      }

      const begun = await callRpc<{
        object_path: string;
        public_path: string | null;
        status: string;
      }>("begin_storage_delete", { p_id: fileId });
      if (begun.ok === false) return begun;

      if (begun.data.status === "deleted") {
        return { ok: true, data: { id: fileId, status: "deleted" } };
      }

      const removed = await provider.remove(
        row.data.bucket_id,
        begun.data.object_path ?? row.data.object_path,
      );
      if (removed.ok === false) {
        logStorageEvent({
          event: "storage.delete_failed",
          fileId,
          projectId: row.data.project_id,
          code: "DELETION_FAILED",
        });
        return fail(storageError("DELETION_FAILED"));
      }

      if (begun.data.public_path) {
        const removedPublic = await provider.remove(
          STORAGE_PUBLIC_BUCKET,
          begun.data.public_path,
        );
        if (removedPublic.ok === false) {
          logStorageEvent({
            event: "storage.cleanup_retry",
            fileId,
            projectId: row.data.project_id,
            code: "PUBLIC_OBJECT_REMAINS",
          });
          return fail(storageError("DELETION_FAILED"));
        }
      }

      const completed = await callRpc<Record<string, unknown>>(
        "complete_storage_delete",
        { p_id: fileId },
      );
      if (completed.ok === false) return completed;

      logStorageEvent({
        event: "storage.file_deleted",
        fileId,
        projectId: row.data.project_id,
        category: row.data.category,
      });
      return { ok: true, data: { id: fileId, status: "deleted" } };
    },

    async publishFile(fileId) {
      const row = await loadRow(fileId);
      if (row.ok === false) return row;
      if (!canPublishObject({ row: row.data, userId })) {
        return fail(storageError("NOT_PUBLISHABLE"));
      }

      const filename = sanitizeStorageFilename(row.data.original_filename);
      const publicPath = buildPublicObjectPath({
        userId,
        projectId: row.data.project_id,
        fileId,
        filename,
      });
      if (!publicPath) return fail(storageError("INVALID_FILENAME"));

      const authorized = await callRpc<Record<string, unknown>>(
        "authorize_storage_publish",
        { p_id: fileId, p_public_path: publicPath },
      );
      if (authorized.ok === false) return authorized;

      const downloaded = await provider.download(
        row.data.bucket_id,
        row.data.object_path,
      );
      if (downloaded.ok === false) {
        await client.rpc("revoke_storage_publish", { p_id: fileId });
        return fail(storageError("STORAGE_FAILED"));
      }

      const uploaded = await provider.upload(
        STORAGE_PUBLIC_BUCKET,
        publicPath,
        downloaded.data,
        row.data.mime_type,
      );
      if (uploaded.ok === false) {
        await client.rpc("revoke_storage_publish", { p_id: fileId });
        return fail(storageError("STORAGE_FAILED"));
      }

      const publicUrl = provider.publicUrl(STORAGE_PUBLIC_BUCKET, publicPath);
      if (!publicUrl) {
        await provider.remove(STORAGE_PUBLIC_BUCKET, publicPath);
        await client.rpc("revoke_storage_publish", { p_id: fileId });
        return fail(storageError("STORAGE_FAILED"));
      }

      const completed = await callRpc<Record<string, unknown>>(
        "complete_storage_publish",
        { p_id: fileId, p_public_url: publicUrl },
      );
      if (completed.ok === false) {
        await provider.remove(STORAGE_PUBLIC_BUCKET, publicPath);
        await client.rpc("revoke_storage_publish", { p_id: fileId });
        return completed;
      }

      logStorageEvent({
        event: "storage.publish_changed",
        fileId,
        projectId: row.data.project_id,
        visibility: "public",
      });

      const reloaded = await loadRow(fileId);
      if (reloaded.ok === false) return reloaded;
      return { ok: true, data: storageObjectView(reloaded.data) };
    },

    async unpublishFile(fileId) {
      const row = await loadRow(fileId);
      if (row.ok === false) return row;
      if (!canUnpublishObject({ row: row.data, userId }) || !row.data.public_path) {
        return fail(storageError("NOT_PUBLISHABLE"));
      }

      const removed = await provider.remove(
        STORAGE_PUBLIC_BUCKET,
        row.data.public_path,
      );
      if (removed.ok === false) {
        return fail(storageError("DELETION_FAILED"));
      }

      const revoked = await callRpc<Record<string, unknown>>(
        "revoke_storage_publish",
        { p_id: fileId },
      );
      if (revoked.ok === false) return revoked;

      logStorageEvent({
        event: "storage.publish_changed",
        fileId,
        projectId: row.data.project_id,
        visibility: "private",
      });

      const reloaded = await loadRow(fileId);
      if (reloaded.ok === false) return reloaded;
      return { ok: true, data: storageObjectView(reloaded.data) };
    },

    async getUsage(projectId) {
      const result = await callRpc<Record<string, unknown>>("storage_usage", {
        p_project_id: projectId,
      });
      if (result.ok === false) return result;
      const limits = await readLimits();
      return { ok: true, data: usageViewFromRpc(result.data, limits) };
    },
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(bytes).digest("hex");
}

/** Used by tests and by route validation without importing the full service. */
export function isStorageStatus(value: unknown): value is StorageStatus {
  return typeof value === "string" && (STORAGE_STATUSES as readonly string[]).includes(value);
}
