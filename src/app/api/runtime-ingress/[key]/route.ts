/**
 * ═══ PUBLIC RUNTIME WEBHOOK INGRESS ════════════════════════════════════════
 *
 * `/api/runtime-ingress/{webhookKey}`
 *
 * The key is unguessable and resolves exactly ONE registered webhook. The caller
 * never supplies a project id, endpoint or secret. Acceptance requires the
 * generic Mavly signature over the exact raw body plus a fresh timestamp.
 *
 * Order of operations:
 *   1. resolve the webhook (server-only RPC);
 *   2. verify the HMAC and replay window;
 *   3. persist a durable delivery row (unique per idempotency key);
 *   4. acknowledge 202 ONLY after persistence;
 *   5. deliver to the project's runtime after the response, bounded and recorded.
 *
 * A duplicate event id is acknowledged without a second delivery. The raw body
 * is never stored and never logged.
 */

import { after, NextResponse } from "next/server";

import {
  RUNTIME_INGRESS_RATE_MAX,
  RUNTIME_INGRESS_RATE_WINDOW_MS,
  RUNTIME_WEBHOOK_MAX_BODY_BYTES,
  runtimeFeatureState,
} from "@/lib/backend-runtime/config";
import { BackendRuntimeError, runtimeErrorFromRpc } from "@/lib/backend-runtime/errors";
import { acceptRuntimeWebhook, deliverRuntimeWebhook } from "@/lib/backend-runtime/service";
import { WEBHOOK_EVENT_ID_HEADER, WEBHOOK_SIGNATURE_HEADER } from "@/lib/backend-runtime/webhook-security";

export const runtime = "nodejs";

const NO_STORE = { "cache-control": "no-store" } as const;

interface Bucket {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, Bucket>();

function rateLimited(key: string, request: Request): boolean {
  if (buckets.size > 5_000) buckets.clear();
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  const bucketKey = `${key}:${forwarded ?? "unknown"}`;
  const now = Date.now();
  const current = buckets.get(bucketKey);
  if (!current || current.resetAt <= now) {
    buckets.set(bucketKey, { count: 1, resetAt: now + RUNTIME_INGRESS_RATE_WINDOW_MS });
    return false;
  }
  current.count += 1;
  return current.count > RUNTIME_INGRESS_RATE_MAX;
}

function refusal(status: number, code: string, error: string): NextResponse {
  return NextResponse.json(
    { ok: false, error, code, data: null },
    { status, headers: NO_STORE },
  );
}

export async function POST(
  request: Request,
  context: { params: Promise<{ key?: string }> },
): Promise<NextResponse> {
  const feature = runtimeFeatureState();
  if (!feature.enabled) {
    return refusal(404, "RUNTIME_DISABLED", "Webhook ingress is not available.");
  }

  const { key } = await context.params;
  if (!key || !/^[a-f0-9]{16,64}$/.test(key)) {
    return refusal(404, "RUNTIME_WEBHOOK_NOT_FOUND", "Unknown webhook.");
  }
  if (rateLimited(key, request)) {
    return refusal(429, "RUNTIME_RATE_LIMITED", "Too many webhook deliveries.");
  }

  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > RUNTIME_WEBHOOK_MAX_BODY_BYTES) {
    return refusal(413, "RUNTIME_WEBHOOK_TOO_LARGE", "Webhook payload is too large.");
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return refusal(400, "RUNTIME_WEBHOOK_INVALID", "Could not read the webhook payload.");
  }
  if (Buffer.byteLength(rawBody, "utf8") > RUNTIME_WEBHOOK_MAX_BODY_BYTES) {
    return refusal(413, "RUNTIME_WEBHOOK_TOO_LARGE", "Webhook payload is too large.");
  }

  const eventIdHeader = request.headers.get(WEBHOOK_EVENT_ID_HEADER);
  const eventId = eventIdHeader ? eventIdHeader.trim().slice(0, 200) : null;

  try {
    const accepted = await acceptRuntimeWebhook({
      key,
      rawBody,
      signatureHeader: request.headers.get(WEBHOOK_SIGNATURE_HEADER),
      eventId,
    });

    if (accepted.accepted === false) {
      switch (accepted.reason) {
        case "not_found":
          return refusal(404, "RUNTIME_WEBHOOK_NOT_FOUND", "Unknown webhook.");
        case "disabled":
          return refusal(404, "RUNTIME_WEBHOOK_DISABLED", "This webhook is disabled.");
        case "missing_signature":
          return refusal(401, "RUNTIME_WEBHOOK_SIGNATURE_INVALID", "A valid signature is required.");
        case "invalid_signature":
          return refusal(401, "RUNTIME_WEBHOOK_SIGNATURE_INVALID", "A valid signature is required.");
        case "timestamp_out_of_range":
          return refusal(401, "RUNTIME_WEBHOOK_REPLAY", "The webhook timestamp is outside the replay window.");
      }
    }

    if (accepted.duplicate === false) {
      const deliveryId = accepted.deliveryId;
      const webhook = accepted.webhook;
      after(async () => {
        try {
          await deliverRuntimeWebhook({ webhook, deliveryId, rawBody, eventId });
        } catch {
          // Delivery failure is persisted by deliverRuntimeWebhook; never log a body.
        }
      });
    }

    return NextResponse.json(
      { ok: true, data: { accepted: true, duplicate: accepted.duplicate } },
      { status: 202, headers: NO_STORE },
    );
  } catch (error) {
    const mapped = error instanceof BackendRuntimeError ? error : runtimeErrorFromRpc(null);
    return refusal(mapped.status >= 500 ? 503 : mapped.status, mapped.code, mapped.message);
  }
}
