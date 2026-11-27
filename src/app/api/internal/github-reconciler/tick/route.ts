/**
 * ═══ GITHUB INSTALLATION RECONCILIATION TICK ════════════════════════════════
 *
 * Bounded server-side recovery for missed GitHub App lifecycle webhooks. Only
 * the Railway worker service may call it, with the server-only CRON_SECRET.
 * It refreshes installation state from GitHub's authenticated API; it never
 * creates installations, changes repository connections or touches generation.
 */

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { githubIntegrationConfig } from "@/lib/integrations/github/config";
import { reconcileGithubInstallationsBatch } from "@/lib/integrations/github/webhook";
import {
  CRON_SECRET_ENV,
  isSelfHostedWorkerExecution,
} from "@/lib/generation/worker-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const NO_STORE = { "cache-control": "private, no-store, max-age=0" } as const;

function authorized(request: NextRequest): boolean {
  if (process.env.VERCEL_ENV || !isSelfHostedWorkerExecution(process.env)) return false;
  const secret = (process.env[CRON_SECRET_ENV] ?? "").trim();
  if (secret.length < 32) return false;
  const provided = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const a = Buffer.from(secret, "utf8");
  const b = Buffer.from(provided, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function POST(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json({ ok: false, code: "UNAUTHORIZED" }, { status: 401, headers: NO_STORE });
  }
  const config = githubIntegrationConfig();
  if ("reason" in config) {
    return NextResponse.json({ ok: false, code: "CONFIGURATION" }, { status: 503, headers: NO_STORE });
  }
  const result = await reconcileGithubInstallationsBatch({ config: config.config });
  if (!result.ok) {
    return NextResponse.json({ ok: false, code: result.code ?? "UNAVAILABLE" }, { status: 503, headers: NO_STORE });
  }
  return NextResponse.json(
    { ok: true, data: { users: result.users, installations: result.installations, failed: result.failed } },
    { headers: NO_STORE },
  );
}
