/**
 * ═══ CUSTOMER HOSTING RECONCILER TICK ═══════════════════════════════════════
 *
 * One bounded server-side pass over in-flight customer deployments and durable
 * cleanup jobs. Only the Railway worker service may invoke it: that service runs
 * this same Next.js app on loopback and calls the route with the server-only
 * `CRON_SECRET`. A Vercel process is refused, exactly like the generation tick.
 *
 * ⚠️ THIS IS WHAT MAKES PUBLISH SURVIVE A CLOSED TAB. The browser poll is a
 * convenience; this tick is the authority that advances Railway deployment,
 * DNS, certificate and health state and records terminal outcomes.
 *
 * ⚠️ IT NEVER CREATES CUSTOMER INFRASTRUCTURE. It adopts or observes provider
 * resources, repairs Mavly-owned DNS and performs queued cleanup.
 *
 * ⚠️ IT NEVER TOUCHES THE GENERATION QUEUE. It claims at most two hosting
 * attempts and two cleanup jobs, with short leases.
 */

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { readRailwayConfig } from "@/lib/hosting/railway/config";
import { readCloudflareConfig } from "@/lib/cloudflare/config";
import { readCustomerRoutingConfig } from "@/lib/customer-routing/config";
import {
  runHostingReconcilerOnce,
  HOSTING_WORKER_ID,
} from "@/lib/hosting/customer-hosting/reconciler";
import {
  runHostingCleanupOnce,
  HOSTING_CLEANUP_WORKER_ID,
} from "@/lib/hosting/customer-hosting/cleanup";
import { hostingSchemaVersion } from "@/lib/hosting/customer-hosting/store";
import {
  CRON_SECRET_ENV,
  generationWorkerConfig,
  isSelfHostedWorkerExecution,
} from "@/lib/generation/worker-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const NO_STORE = { "cache-control": "private, no-store, max-age=0" } as const;

function isAuthorizedExecutionHost(): boolean {
  if (process.env.VERCEL_ENV) return false;
  return isSelfHostedWorkerExecution(process.env);
}

function authorized(request: NextRequest): boolean {
  if (!isAuthorizedExecutionHost()) return false;
  // The hosting claims reuse the private Railway proof from migration 71. A
  // process without that server-only secret cannot reach the claim RPCs at all.
  if (!generationWorkerConfig().claimReady) return false;

  const secret = (process.env[CRON_SECRET_ENV] ?? "").trim();
  if (secret.length < 32) return false;

  const header = request.headers.get("authorization") ?? "";
  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const actual = Buffer.from(header, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export async function GET(request: NextRequest) {
  if (!authorized(request)) {
    return NextResponse.json(
      { ok: false, error: "Not authorized.", code: "UNAUTHORIZED", data: null },
      { status: 401, headers: NO_STORE },
    );
  }

  const schemaVersion = await hostingSchemaVersion();
  if (schemaVersion === null || schemaVersion < 76) {
    return NextResponse.json(
      {
        ok: false,
        error: "Migration 76 is required before hosting reconciliation.",
        code: "MIGRATION_REQUIRED",
        data: null,
      },
      { status: 503, headers: NO_STORE },
    );
  }

  const railway = readRailwayConfig();
  const cloudflare = readCloudflareConfig();
  const routing = readCustomerRoutingConfig();

  /**
   * Reconciler and cleanup share the provider configuration but not a lease:
   * a slow Railway status read cannot delay a queued host teardown.
   */
  const reconcile = await runHostingReconcilerOnce(
    { railway, cloudflare, routing, workerId: HOSTING_WORKER_ID },
    2,
  );
  const cleanup = await runHostingCleanupOnce(
    { railway, cloudflare, routing, workerId: HOSTING_CLEANUP_WORKER_ID },
    2,
  );

  return NextResponse.json(
    {
      ok: true,
      data: {
        reconcile,
        cleanup,
        schemaVersion,
        railwayConfigured: railway.enabled && railway.problem === null,
        cloudflareConfigured: cloudflare.enabled && cloudflare.problem === null,
      },
    },
    { status: 200, headers: NO_STORE },
  );
}
