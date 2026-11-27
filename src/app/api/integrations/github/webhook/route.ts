/**
 * POST /api/integrations/github/webhook
 *
 * Public by necessity: GitHub has no Mavly session. The signature over the
 * exact raw body is the authentication, and it is verified before the body is
 * parsed. The delivery id (`X-GitHub-Delivery`) makes a redelivery a no-op.
 *
 * ⚠️ NO SECRET, SIGNATURE OR BODY IS ECHOED. Every answer is a small JSON
 * object with a status and, on failure, a machine-readable code.
 */

import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { handleGithubWebhook } from "@/lib/integrations/github/webhook";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_WEBHOOK_BYTES = 1_000_000;

const HEADERS = {
  "cache-control": "private, no-store, max-age=0",
  "content-type": "application/json; charset=utf-8",
  "x-content-type-options": "nosniff",
} as const;

function answer(status: number, code: string | null, duplicate = false): NextResponse {
  return new NextResponse(
    JSON.stringify({
      ...(code ? { ok: false, code } : { ok: true }),
      ...(duplicate ? { duplicate: true } : {}),
    }),
    { status, headers: HEADERS },
  );
}

export async function POST(request: NextRequest) {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BYTES) {
    return answer(413, "PAYLOAD_TOO_LARGE");
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return answer(400, "INVALID_REQUEST");
  }
  if (Buffer.byteLength(rawBody, "utf8") > MAX_WEBHOOK_BYTES) {
    return answer(413, "PAYLOAD_TOO_LARGE");
  }

  const result = await handleGithubWebhook({
    rawBody,
    signature: request.headers.get("x-hub-signature-256"),
    deliveryId: request.headers.get("x-github-delivery"),
    eventName: request.headers.get("x-github-event"),
  });

  if (result.ok) return answer(result.status, null, result.duplicate);
  if (result.status === 400) return answer(400, "INVALID_REQUEST");
  if (result.status === 401) return answer(401, "INVALID_SIGNATURE");
  if (result.status === 503) return answer(503, "UNAVAILABLE");
  return answer(500, "PROCESSING_FAILED");
}
