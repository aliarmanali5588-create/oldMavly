/**
 * ═══ A LIVE URL ON DAY ONE, WITHOUT A HOSTING PROVIDER ══════════════════════
 *
 * "One click publish" had no working default path: Vercel and shared hosting are
 * hard-retired, and Railway customer hosting needs six external services plus
 * schema marker 76. A user who generated a perfect site still could not get a
 * link to it.
 *
 * This module is the honest minimum that closes that gap. It mints a signed,
 * expiring link to a project's derived preview document, served by Mavly itself.
 * It is NOT a deployment: there is no build, no custom domain, no server runtime
 * and no provider. It is a real, shareable URL for the site as it stands.
 *
 * ⚠️ STATELESS BY DESIGN. A stored token would need a migration, and an agent must
 * not apply one. The token is an HMAC over the project id and an expiry, so
 * verification needs no database and revocation is bounded by the expiry.
 *
 * ⚠️ IT FAILS CLOSED. Without a server-only secret nothing is minted and nothing
 * verifies; the caller gets a named configuration error rather than an unsigned
 * link that anyone could forge.
 *
 * Pure: no I/O, no environment read at import time.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

/** Links are short-lived on purpose: this is a preview, not a deployment. */
export const SHARE_LINK_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const TOKEN_VERSION = "v1";

export type ShareSecretResult =
  | { ok: true; secret: string }
  | { ok: false; reason: "not_configured" };

/**
 * The signing key.
 *
 * `MAVLY_SHARE_LINK_SECRET` is the dedicated variable. When it is absent the
 * project-secrets key is reused, because it is already a required 32-byte
 * server-only secret on any deployment that can store project files — reusing it
 * adds no new operational requirement. Neither being present is a configuration
 * error, not a silent unsigned link.
 */
export function shareLinkSecret(env: NodeJS.ProcessEnv = process.env): ShareSecretResult {
  const dedicated = (env.MAVLY_SHARE_LINK_SECRET ?? "").trim();
  if (dedicated.length >= 32) return { ok: true, secret: dedicated };
  const fallback = (env.MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY ?? "").trim();
  if (fallback.length >= 32) return { ok: true, secret: fallback };
  return { ok: false, reason: "not_configured" };
}

function sign(secret: string, projectId: string, expiresAtMs: number): string {
  return createHmac("sha256", secret)
    .update(`${TOKEN_VERSION}.${projectId}.${expiresAtMs}`, "utf8")
    .digest("base64url");
}

export interface ShareToken {
  projectId: string;
  expiresAtMs: number;
}

/**
 * Mint a token. The project id is embedded so the serving route needs no lookup
 * table, and the signature covers both the id and the expiry so neither can be
 * changed by the holder.
 */
export function mintShareToken(
  projectId: string,
  secret: string,
  now: number = Date.now(),
): { token: string; expiresAtMs: number } {
  const expiresAtMs = now + SHARE_LINK_TTL_MS;
  const signature = sign(secret, projectId, expiresAtMs);
  return {
    token: `${TOKEN_VERSION}.${expiresAtMs}.${projectId}.${signature}`,
    expiresAtMs,
  };
}

export type ShareTokenVerification =
  | { ok: true; projectId: string; expiresAtMs: number }
  | { ok: false; reason: "malformed" | "expired" | "invalid_signature" };

/**
 * Verify a token.
 *
 * ⚠️ THE SIGNATURE IS CHECKED BEFORE THE EXPIRY IS REPORTED. Otherwise a caller
 * could learn whether an arbitrary project id exists by reading the error.
 */
export function verifyShareToken(
  token: string,
  secret: string,
  now: number = Date.now(),
): ShareTokenVerification {
  const parts = token.split(".");
  if (parts.length !== 4) return { ok: false, reason: "malformed" };
  const [version, expiryRaw, projectId, signature] = parts;
  if (version !== TOKEN_VERSION) return { ok: false, reason: "malformed" };
  if (!/^\d{1,16}$/.test(expiryRaw)) return { ok: false, reason: "malformed" };
  if (!projectId || projectId.length > 128) return { ok: false, reason: "malformed" };

  const expiresAtMs = Number.parseInt(expiryRaw, 10);
  const expected = sign(secret, projectId, expiresAtMs);
  const given = Buffer.from(signature, "utf8");
  const want = Buffer.from(expected, "utf8");
  if (given.length !== want.length || !timingSafeEqual(given, want)) {
    return { ok: false, reason: "invalid_signature" };
  }
  if (expiresAtMs <= now) return { ok: false, reason: "expired" };
  return { ok: true, projectId, expiresAtMs };
}

/** The absolute URL a user copies. */
export function shareLinkUrl(origin: string, token: string): string {
  const base = origin.replace(/\/+$/, "");
  return `${base}/api/share/${token}`;
}
