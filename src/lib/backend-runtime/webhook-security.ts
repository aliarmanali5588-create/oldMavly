/**
 * ═══ WEBHOOK SIGNING, REPLAY AND IDEMPOTENCY (PURE) ═════════════════════════
 *
 * Mavly's generic scheme:
 *
 *   x-mavly-signature: t=<unix-seconds>,v1=<hex HMAC-SHA256>
 *   signed payload    = `${t}.${rawBody}`
 *   secret            = the per-webhook secret returned once at registration
 *
 * The HMAC covers the exact raw bytes Mavly received. A timestamp outside the
 * tolerance window is refused even when the HMAC is valid (replay protection).
 * Event idempotency uses the caller's `x-mavly-event-id` when present, otherwise
 * the SHA-256 of the raw body.
 *
 * This module does not perform I/O and never logs a body or a secret.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const WEBHOOK_SIGNATURE_HEADER = "x-mavly-signature";
export const WEBHOOK_EVENT_ID_HEADER = "x-mavly-event-id";
export const DEFAULT_TIMESTAMP_TOLERANCE_SECONDS = 300;

export function generateWebhookSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function webhookSignature(secret: string, timestampSeconds: number, rawBody: string): string {
  return createHmac("sha256", secret).update(`${timestampSeconds}.${rawBody}`, "utf8").digest("hex");
}

interface ParsedSignature {
  timestamp: number;
  signatures: string[];
}

function parseSignatureHeader(header: string | null): ParsedSignature | null {
  if (!header) return null;
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const rawPart of header.split(",")) {
    const part = rawPart.trim();
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const key = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (key === "t" && /^\d{1,12}$/.test(value)) {
      timestamp = Number.parseInt(value, 10);
    } else if (key === "v1" && /^[a-f0-9]{64}$/i.test(value)) {
      signatures.push(value.toLowerCase());
    }
  }
  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export type WebhookVerification =
  | { ok: true; timestamp: number }
  | { ok: false; reason: "missing_signature" | "invalid_signature" | "timestamp_out_of_range" };

export function verifyWebhookSignature(input: {
  secret: string;
  header: string | null;
  rawBody: string;
  nowSeconds?: number;
  toleranceSeconds?: number;
}): WebhookVerification {
  const parsed = parseSignatureHeader(input.header);
  if (!parsed) return { ok: false, reason: "missing_signature" };

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = input.toleranceSeconds ?? DEFAULT_TIMESTAMP_TOLERANCE_SECONDS;
  if (!Number.isFinite(parsed.timestamp) || Math.abs(now - parsed.timestamp) > tolerance) {
    return { ok: false, reason: "timestamp_out_of_range" };
  }

  const expected = Buffer.from(
    webhookSignature(input.secret, parsed.timestamp, input.rawBody),
    "hex",
  );
  for (const signature of parsed.signatures) {
    const candidate = Buffer.from(signature, "hex");
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return { ok: true, timestamp: parsed.timestamp };
    }
  }
  return { ok: false, reason: "invalid_signature" };
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function webhookIdempotencyKey(eventId: string | null, rawBody: string): string {
  const normalized = (eventId ?? "").trim();
  if (normalized && normalized.length <= 200) return normalized;
  return `sha256:${sha256Hex(rawBody)}`;
}
