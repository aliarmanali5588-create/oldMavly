/**
 * ═══ DURABLE PRIVATE DATABASE BACKUPS ═══════════════════════════════════════
 *
 * A production database backup never lives only in `/tmp`. The archive is
 * uploaded to a PRIVATE Supabase Storage bucket, its SHA-256 and size are
 * recorded, and the local copy is deleted. Storage happens before any metadata
 * row is written, so a row always describes an artifact that exists.
 *
 * ⚠️ THE BUCKET MUST BE PRIVATE. No public URL is minted and no signed URL is
 * returned to a browser. Download happens server-side only, for a restore.
 * ⚠️ THIS IS NOT ENCRYPTION AT REST BY ITSELF. It relies on the storage
 * provider's encryption; `encryption = 'aes256-gcm'` is only recorded when the
 * caller supplies an already-sealed artifact.
 */

import { createHash } from "node:crypto";
import { readFile, writeFile, rm } from "node:fs/promises";

import { safeInfraError } from "@/lib/customer-infra/crypto";
import { readCustomerInfraConfig } from "@/lib/customer-infra/config";
import { createSupabaseCustomerInfraClient } from "@/lib/supabase/worker";

const MAX_BACKUP_BYTES = 512 * 1024 * 1024;

export type BackupFailureCode =
  | "not_configured"
  | "too_large"
  | "missing_artifact"
  | "upload_failed"
  | "download_failed"
  | "integrity_failed";

export type BackupResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: BackupFailureCode; message: string };

function storage() {
  const config = readCustomerInfraConfig();
  if (!config.backups.ok || !config.backups.bucket) {
    return {
      ok: false as const,
      code: "not_configured" as const,
      message:
        "Durable backup storage is not configured; set MAVLY_CUSTOMER_BACKUP_BUCKET to a private bucket.",
    };
  }
  const client = createSupabaseCustomerInfraClient();
  if (!client) {
    return {
      ok: false as const,
      code: "not_configured" as const,
      message: "The storage client is unavailable on this deployment.",
    };
  }
  return { ok: true as const, client, bucket: config.backups.bucket, retentionDays: config.backups.retentionDays };
}

/** `<project>/<timestamp>-<kind>.dump` — server-derived, never caller-supplied. */
export function backupStoragePath(input: {
  projectId: string;
  backupKind: "dump" | "pre_restore";
}): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "");
  return `${input.projectId}/${stamp}-${input.backupKind}.dump`;
}

async function sha256File(path: string): Promise<{ hash: string; bytes: number }> {
  const buffer = await readFile(path);
  if (buffer.byteLength === 0) throw new Error("empty");
  return {
    hash: createHash("sha256").update(buffer).digest("hex"),
    bytes: buffer.byteLength,
  };
}

export async function uploadBackup(input: {
  projectId: string;
  storagePath: string;
  archivePath: string;
}): Promise<BackupResult<{ storagePath: string; sha256: string; bytes: number }>> {
  const store = storage();
  if (store.ok === false) return store;

  let buffer: Buffer;
  let hash: string;
  try {
    const digest = await sha256File(input.archivePath);
    buffer = await readFile(input.archivePath);
    if (buffer.byteLength > MAX_BACKUP_BYTES) {
      return {
        ok: false,
        code: "too_large",
        message: "The database archive exceeds the configured backup size limit.",
      };
    }
    hash = digest.hash;
  } catch {
    return {
      ok: false,
      code: "missing_artifact",
      message: "The database archive was not produced, so no backup could be stored.",
    };
  }

  const { error } = await store.client.storage
    .from(store.bucket)
    .upload(input.storagePath, buffer, {
      contentType: "application/octet-stream",
      upsert: false,
    });
  if (error) {
    return {
      ok: false,
      code: "upload_failed",
      message: safeInfraError(error.message, "The backup upload was refused."),
    };
  }

  /** ⚠️ THE LOCAL COPY IS REMOVED once the artifact is durable. */
  await rm(input.archivePath, { force: true }).catch(() => undefined);

  return {
    ok: true,
    data: { storagePath: input.storagePath, sha256: hash, bytes: buffer.byteLength },
  };
}

/**
 * Verify a stored artifact by downloading it and recomputing its digest. This is
 * the only proof Mavly accepts for `status = 'verified'`.
 */
export async function verifyStoredBackup(input: {
  storagePath: string;
  expectedSha256: string | null;
}): Promise<BackupResult<{ sha256: string; bytes: number }>> {
  const store = storage();
  if (store.ok === false) return store;

  const { data, error } = await store.client.storage.from(store.bucket).download(input.storagePath);
  if (error || !data) {
    return {
      ok: false,
      code: "download_failed",
      message: safeInfraError(error?.message, "The stored backup could not be read back."),
    };
  }
  const buffer = Buffer.from(await data.arrayBuffer());
  const hash = createHash("sha256").update(buffer).digest("hex");
  if (input.expectedSha256 && hash !== input.expectedSha256) {
    return {
      ok: false,
      code: "integrity_failed",
      message: "The stored backup digest does not match the recorded checksum.",
    };
  }
  return { ok: true, data: { sha256: hash, bytes: buffer.byteLength } };
}

/** Download a stored backup to a local path for a restore. */
export async function downloadBackup(input: {
  storagePath: string;
  destinationPath: string;
}): Promise<BackupResult<{ destinationPath: string; bytes: number }>> {
  const store = storage();
  if (store.ok === false) return store;

  const { data, error } = await store.client.storage.from(store.bucket).download(input.storagePath);
  if (error || !data) {
    return {
      ok: false,
      code: "download_failed",
      message: safeInfraError(error?.message, "The stored backup could not be read back."),
    };
  }
  const buffer = Buffer.from(await data.arrayBuffer());
  await writeFile(input.destinationPath, buffer, { mode: 0o600 });
  return { ok: true, data: { destinationPath: input.destinationPath, bytes: buffer.byteLength } };
}

/** Delete one stored artifact. Used by retention and by a failed upload. */
export async function deleteBackup(storagePath: string): Promise<BackupResult<{ deleted: true }>> {
  const store = storage();
  if (store.ok === false) return store;
  const { error } = await store.client.storage.from(store.bucket).remove([storagePath]);
  if (error) {
    return {
      ok: false,
      code: "download_failed",
      message: safeInfraError(error.message, "The stored backup could not be removed."),
    };
  }
  return { ok: true, data: { deleted: true } };
}

export const BACKUP_MAX_BYTES = MAX_BACKUP_BYTES;
