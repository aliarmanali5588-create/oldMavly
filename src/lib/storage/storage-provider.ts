/**
 * ═══ UNIFIED STORAGE — PROVIDER CONTRACT ════════════════════════════════════
 *
 * The service layer talks only to this interface. Today there is exactly one
 * implementation (Supabase Storage); the contract exists so business logic does
 * not grow a second copy of bucket/URL/error handling if the provider changes.
 *
 * Deliberately small: no listing of buckets, no bucket creation, no arbitrary
 * copy. Buckets are provisioned by SQL migrations, not by a request.
 */

export interface ProviderObjectInfo {
  sizeBytes: number | null;
  mimeType: string | null;
}

export interface ProviderSignedUrl {
  url: string;
  expiresAt: string;
}

export interface ProviderSignedUpload {
  signedUrl: string;
  token: string;
  path: string;
}

export type ProviderResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: string };

export interface StorageProvider {
  /** Authorization for a browser upload. Requires Storage insert permission. */
  createSignedUploadUrl(bucket: string, path: string): Promise<ProviderResult<ProviderSignedUpload>>;
  /** Server-mediated upload. Requires Storage insert permission. */
  upload(
    bucket: string,
    path: string,
    bytes: Uint8Array,
    contentType: string,
  ): Promise<ProviderResult<void>>;
  /** Short-lived download URL. Requires Storage select permission. */
  createSignedUrl(
    bucket: string,
    path: string,
    expiresInSeconds: number,
  ): Promise<ProviderResult<ProviderSignedUrl>>;
  download(bucket: string, path: string): Promise<ProviderResult<Uint8Array>>;
  /** Reads the object's real size/type after an upload. Requires select. */
  info(bucket: string, path: string): Promise<ProviderResult<ProviderObjectInfo>>;
  /** Idempotent removal. */
  remove(bucket: string, path: string): Promise<ProviderResult<void>>;
  /** Public URL for a published object; not a credential. */
  publicUrl(bucket: string, path: string): string | null;
}
