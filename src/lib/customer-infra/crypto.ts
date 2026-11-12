/**
 * ═══ CUSTOMER CREDENTIAL ENVELOPE ENCRYPTION ════════════════════════════════
 *
 * Every customer database connection reference is AES-256-GCM ciphertext bound
 * to `(projectId, purpose)` through the AEAD associated data. The payload is
 * self-describing so a rotation can read an older key version:
 *
 *   mci.<formatVersion>.<keyVersion>.<iv>.<tag>.<ciphertext>   (base64url parts)
 *
 * ⚠️ THE KEY NEVER LEAVES THE SERVER. It is read from
 * `MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY`, never stored in the database, never
 * returned by a route and never logged.
 * ⚠️ A MISSING OR MALFORMED KEY FAILS CLOSED. `encryptSecret` returns null and
 * the caller must refuse the operation rather than store a plaintext credential.
 * ⚠️ DECRYPTION IS AUTHENTICATED. A ciphertext sealed for another project cannot
 * be opened here, so a swapped reference cannot cross tenants.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

import { readCustomerInfraConfig, type CustomerInfraConfig } from "./config";

const FORMAT_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_PAYLOAD_CHARS = 4_000;
const REFERENCE_PREFIX = "mci";

/** What a reference is for. Part of the AAD, so a worker reference cannot be
 *  replayed as a database reference. */
export type ReferencePurpose =
  | "database_connection"
  | "database_migration_source"
  | "database_migration_target"
  | "backup_encryption";

function associatedData(projectId: string, purpose: ReferencePurpose): Buffer {
  return Buffer.from(
    `mavly-customer-infra\u0000${projectId.trim()}\u0000${purpose}`,
    "utf8",
  );
}

export type EncryptionOutcome =
  | { ok: true; reference: string; keyVersion: number }
  | { ok: false; code: "not_configured" | "invalid_key" | "invalid_input" };

export function encryptSecret(
  input: { projectId: string; purpose: ReferencePurpose; secret: string },
  config: CustomerInfraConfig = readCustomerInfraConfig(),
): EncryptionOutcome {
  if (!config.encryption.ok || !config.encryption.key) {
    return { ok: false, code: "not_configured" };
  }
  const projectId = input.projectId.trim();
  const secret = input.secret;
  if (!projectId || !secret || Buffer.byteLength(secret, "utf8") > 3_500) {
    return { ok: false, code: "invalid_input" };
  }

  try {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", config.encryption.key, iv);
    cipher.setAAD(associatedData(projectId, input.purpose));
    const ciphertext = Buffer.concat([
      cipher.update(secret, "utf8"),
      cipher.final(),
    ]);
    const reference = [
      REFERENCE_PREFIX,
      String(FORMAT_VERSION),
      String(config.encryption.keyVersion),
      iv.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
      ciphertext.toString("base64url"),
    ].join(".");

    if (reference.length > MAX_PAYLOAD_CHARS) return { ok: false, code: "invalid_input" };
    return { ok: true, reference, keyVersion: config.encryption.keyVersion };
  } catch {
    return { ok: false, code: "invalid_key" };
  }
}

/**
 * Open a stored reference. Returns `null` for every failure mode: an unknown
 * format, a rotated-away key version, a tampered ciphertext or a reference bound
 * to a different project. The caller must treat `null` as "no credential" and
 * never fall back to a plaintext value.
 */
export function decryptSecret(
  input: {
    projectId: string;
    purpose: ReferencePurpose;
    reference: string | null | undefined;
  },
  config: CustomerInfraConfig = readCustomerInfraConfig(),
): string | null {
  if (!input.reference) return null;
  if (!config.encryption.ok) return null;

  const parts = input.reference.split(".");
  if (parts.length !== 6) return null;
  if (parts[0] !== REFERENCE_PREFIX) return null;
  if (parts[1] !== String(FORMAT_VERSION)) return null;

  const keyVersion = Number(parts[2]);
  if (!Number.isInteger(keyVersion) || keyVersion < 1) return null;

  const key =
    keyVersion === config.encryption.keyVersion
      ? config.encryption.key
      : config.encryption.previousKeys.get(keyVersion) ?? null;
  if (!key) return null;

  try {
    const iv = Buffer.from(parts[3], "base64url");
    const tag = Buffer.from(parts[4], "base64url");
    const ciphertext = Buffer.from(parts[5], "base64url");
    if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) return null;

    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(associatedData(input.projectId.trim(), input.purpose));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");

    return plaintext.trim() ? plaintext : null;
  } catch {
    return null;
  }
}

/** Parse the key version out of a reference without decrypting it. */
export function referenceKeyVersion(reference: string | null | undefined): number | null {
  if (!reference) return null;
  const parts = reference.split(".");
  if (parts.length !== 6 || parts[0] !== REFERENCE_PREFIX) return null;
  const version = Number(parts[2]);
  return Number.isInteger(version) && version > 0 ? version : null;
}

/**
 * SHA-256 of a server-only proof secret. The database stores only this hash and
 * the RPC compares it, exactly like `data_gateway_context`.
 */
export function proofHash(secret: string | null | undefined): string | null {
  const value = (secret ?? "").trim();
  if (value.length < 32) return null;
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * ⚠️ THE ONLY WAY A CONNECTION VALUE MAY APPEAR IN A LOG OR ERROR. It reports
 * the shape and never the credential: no scheme userinfo, no password, no query.
 */
export function redactConnectionString(value: string): string {
  try {
    const url = new URL(value);
    const host = url.hostname;
    const port = url.port || "5432";
    const database = url.pathname.replace(/^\//, "") || "(none)";
    return `postgresql://${url.username ? "***" : "(no user)"}@${host}:${port}/${database}`;
  } catch {
    return "(unparseable connection value)";
  }
}

/** A bounded, secret-free error string suitable for `last_error`. */
export function safeInfraError(error: unknown, fallback: string): string {
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const cleaned = message
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "(redacted connection value)")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer (redacted)")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || fallback).slice(0, 500);
}
