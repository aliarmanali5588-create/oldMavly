/**
 * ═══ WORKER / RUNTIME PROVIDER CREDENTIAL DIAGNOSTIC ═════════════════════════
 *
 * The admin provider check runs on whichever server answers the admin request.
 * That is usually Vercel, and it proves nothing about the Railway process that
 * actually executes generation. This route must be called **on the host being
 * diagnosed**:
 *
 *   · Railway worker (inside the service):
 *       curl -H "Authorization: Bearer $CRON_SECRET" \
 *         http://127.0.0.1:3100/api/internal/generation-worker/provider-check
 *   · Vercel production:
 *       curl -H "Authorization: Bearer $CRON_SECRET" \
 *         https://<mavly-production-host>/api/internal/generation-worker/provider-check
 *
 * Each call reports the credential state, a non-reversible SHA-256 fingerprint
 * and the result of a bounded, non-billable `GET /api/v1/key` made with that
 * host's own environment. Comparing the two fingerprints answers the question
 * the admin page cannot: "are Vercel and Railway holding the same key?"
 *
 * ⚠️ THE SECRET IS NEVER RETURNED. Only `state`, `present`, `fingerprint` and
 * `problem` are serialized; `readOpenRouterCredential().key` stays in memory.
 *
 * ⚠️ AUTHENTICATION IS THE SAME SERVER-ONLY BEARER AS THE TICK. This route
 * performs a network call and reports infrastructure state, so it has no session
 * access: it is an exact public-path exception that authenticates itself with
 * `CRON_SECRET`. The execution-host gate is identical to the tick's: a
 * non-production Vercel deployment is refused, and a self-hosted process must
 * declare itself with `MAVLY_GENERATION_WORKER_EXECUTION=runtime`.
 *
 * ⚠️ A MATCHING FINGERPRINT DOES NOT PROVE THE KEY IS VALID. Both copies can be
 * the same revoked key. That is why the route also performs the provider check
 * and reports its real status.
 */

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { readOpenRouterCredential } from "@/lib/ai/credentials";
import { checkOpenRouterKey } from "@/lib/ai/provider-key-check";
import { checkOpenRouterModelAccess } from "@/lib/ai/provider-model-check";
import { railwayGenerationRuntimeId } from "@/lib/ai/model-verification";
import {
  CRON_SECRET_ENV,
  isSelfHostedWorkerExecution,
} from "@/lib/generation/worker-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 15;

const NO_STORE = { "cache-control": "private, no-store, max-age=0" } as const;
const FINGERPRINT_PATTERN = /^sha256:[0-9a-f]{12}$/;

function isAuthorizedExecutionHost(): boolean {
  if (process.env.VERCEL_ENV !== "production") {
    return isSelfHostedWorkerExecution(process.env);
  }
  return true;
}

function authorized(request: NextRequest): boolean {
  if (!isAuthorizedExecutionHost()) return false;

  const secret = (process.env[CRON_SECRET_ENV] ?? "").trim();
  if (!secret) return false;

  const header = request.headers.get("authorization") ?? "";
  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const actual = Buffer.from(header, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function runtimeKind(): "vercel_production" | "self_hosted_runtime" | "other" {
  if (process.env.VERCEL_ENV === "production") return "vercel_production";
  if (isSelfHostedWorkerExecution(process.env)) return "self_hosted_runtime";
  return "other";
}

export async function GET(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json(
      { ok: false, error: "Not authorized.", code: "UNAUTHORIZED", data: null },
      { status: 401, headers: NO_STORE },
    );
  }

  const credential = readOpenRouterCredential();
  const [check, modelAccess] = await Promise.all([
    checkOpenRouterKey(),
    checkOpenRouterModelAccess(),
  ]);

  /**
   * The operator may pass the fingerprint observed on the other runtime. This is
   * not authentication and not a secret: it only answers "same value?".
   */
  const expectedFingerprint = (request.nextUrl.searchParams.get("expectFingerprint") ?? "")
    .trim()
    .toLowerCase();
  const fingerprintMatches =
    FINGERPRINT_PATTERN.test(expectedFingerprint) && credential.fingerprint !== null
      ? expectedFingerprint === credential.fingerprint
      : null;

  return NextResponse.json(
    {
      ok: true,
      data: {
        runtime: {
          kind: railwayGenerationRuntimeId() ? "railway" : runtimeKind(),
          identity: railwayGenerationRuntimeId(),
          vercelEnv: process.env.VERCEL_ENV?.trim() || null,
          nodeEnv: process.env.NODE_ENV?.trim() || null,
          workerExecution: process.env.MAVLY_GENERATION_WORKER_EXECUTION?.trim() || null,
        },
        credential: {
          // Variable is set to a non-empty value, before paste normalization.
          present: Boolean(process.env.OPENROUTER_API_KEY?.trim()),
          state: credential.state,
          fingerprint: credential.fingerprint,
          problem: credential.problem,
        },
        check,
        modelAccess,
        fingerprintMatches,
      },
    },
    { status: 200, headers: NO_STORE },
  );
}
