/**
 * ═══ THE PLATFORM GENERATION WORKER TICK ═════════════════════════════════════
 *
 * One bounded invocation of the durable generation queue. Only the Railway
 * generation-worker service may execute it: that service runs this same Next.js
 * app bound to `127.0.0.1` and calls the route over loopback with
 * `Authorization: Bearer ${CRON_SECRET}`. Vercel admits runs to `project_runs`
 * but must never execute a tick; there is no remote dispatcher or AWS fallback.
 *
 * ⚠️ THIS ROUTE IS A TRUSTED WORKER ENTRYPOINT. It is the only place besides
 * the service-role client factory that may start a service-role tick. It never
 * trusts a caller-supplied run, project or owner: the tick claims the queue and
 * re-verifies ownership itself. Authentication is a server-only bearer secret
 * compared in constant time. A Vercel process — including Vercel Production — is
 * refused, and a self-hosted process is admitted only when it explicitly
 * declares itself the worker runtime through
 * `MAVLY_GENERATION_WORKER_EXECUTION=runtime` and supplies all four
 * provider-injected Railway runtime IDs.
 *
 * ⚠️ BOUNDED, NOT LONG-LIVED. The generation pipeline's own budget is 240 s and
 * this route allows 300 s, leaving room for claim, recovery and persistence. If
 * the budget ends mid-run, the run returns to `retry_wait` with its verified
 * checkpoints and the next tick resumes it. Self-hosting does not lengthen the
 * budget: the same constants bound one attempt on either host.
 */

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { runGenerationWorkerOnce } from "@/lib/generation/worker";
import {
  CRON_SECRET_ENV,
  isSelfHostedWorkerExecution,
} from "@/lib/generation/worker-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** Must stay above the generation budget (240 s) plus claim/persist overhead. */
export const maxDuration = 300;

const NO_STORE = { "cache-control": "private, no-store, max-age=0" } as const;

/**
 * The execution-host gate.
 *
 * ⚠️ ANY Vercel process is refused, including Vercel Production. Railway is the
 * only generation execution environment; a self-hosted runtime is admitted only
 * by the explicit marker, production `NODE_ENV`, and complete Railway runtime
 * identity. There is no implicit "not on Vercel, so allow" branch and no legacy
 * remote target.
 */
function isAuthorizedExecutionHost(): boolean {
  if (process.env.VERCEL_ENV) return false;
  return isSelfHostedWorkerExecution(process.env);
}

function authorized(request: NextRequest): boolean {
  if (!isAuthorizedExecutionHost()) return false;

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

  const result = await runGenerationWorkerOnce();
  return NextResponse.json(
    { ok: true, data: result },
    { status: 200, headers: NO_STORE },
  );
}
