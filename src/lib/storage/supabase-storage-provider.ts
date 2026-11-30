/**
 * ═══ UNIFIED STORAGE — SUPABASE STORAGE PROVIDER ═══════════════════════════
 *
 * Server-only wrapper over `client.storage`. The caller supplies the ONLY client
 * this file ever uses: the caller-scoped anon-key session client. No service-role
 * client is created here, and no policy is bypassed.
 *
 * Error text is replaced with a generic reason before it reaches the service —
 * a Storage error can mention a bucket or a path, neither of which belongs in a
 * browser response or a log line.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import type {
  ProviderObjectInfo,
  ProviderResult,
  ProviderSignedUpload,
  ProviderSignedUrl,
  StorageProvider,
} from "./storage-provider";

function failure<T>(reason: string): ProviderResult<T> {
  return { ok: false, error: reason };
}

export function createSupabaseStorageProvider(client: SupabaseClient): StorageProvider {
  return {
    async createSignedUploadUrl(bucket, path) {
      const { data, error } = await client.storage
        .from(bucket)
        .createSignedUploadUrl(path, { upsert: false });
      if (error || !data?.signedUrl || !data.token) {
        return failure("The upload could not be authorized.");
      }
      return {
        ok: true,
        data: { signedUrl: data.signedUrl, token: data.token, path },
      } satisfies ProviderResult<ProviderSignedUpload>;
    },

    async upload(bucket, path, bytes, contentType) {
      const { error } = await client.storage.from(bucket).upload(path, bytes, {
        contentType,
        cacheControl: "0",
        upsert: false,
      });
      if (error) return failure("The file could not be stored.");
      return { ok: true, data: undefined };
    },

    async createSignedUrl(bucket, path, expiresInSeconds) {
      const { data, error } = await client.storage
        .from(bucket)
        .createSignedUrl(path, expiresInSeconds);
      if (error || !data?.signedUrl) {
        return failure("The download could not be authorized.");
      }
      return {
        ok: true,
        data: {
          url: data.signedUrl,
          expiresAt: new Date(Date.now() + expiresInSeconds * 1000).toISOString(),
        },
      } satisfies ProviderResult<ProviderSignedUrl>;
    },

    async download(bucket, path) {
      const { data, error } = await client.storage.from(bucket).download(path);
      if (error || !data) return failure("The file could not be read.");
      try {
        return { ok: true, data: new Uint8Array(await data.arrayBuffer()) };
      } catch {
        return failure("The file could not be read.");
      }
    },

    async info(bucket, path) {
      const { data, error } = await client.storage.from(bucket).info(path);
      if (error || !data) return failure("The stored file could not be verified.");
      const metadata = data as unknown as {
        size?: number;
        content_type?: string;
        metadata?: { size?: number; mimetype?: string };
      };
      const sizeValue = metadata.size ?? metadata.metadata?.size;
      const mimeValue = metadata.content_type ?? metadata.metadata?.mimetype;
      return {
        ok: true,
        data: {
          sizeBytes:
            typeof sizeValue === "number" && Number.isFinite(sizeValue)
              ? sizeValue
              : null,
          mimeType: typeof mimeValue === "string" ? mimeValue : null,
        },
      } satisfies ProviderResult<ProviderObjectInfo>;
    },

    async remove(bucket, path) {
      const { error } = await client.storage.from(bucket).remove([path]);
      if (error) return failure("The file could not be removed.");
      return { ok: true, data: undefined };
    },

    publicUrl(bucket, path) {
      const { data } = client.storage.from(bucket).getPublicUrl(path);
      const url = data?.publicUrl?.trim();
      return url && /^https?:\/\//i.test(url) ? url : null;
    },
  };
}
