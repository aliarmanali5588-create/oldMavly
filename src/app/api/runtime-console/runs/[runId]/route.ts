import { NextResponse } from "next/server";

import { authorizeProjectRequest } from "@/app/api/vcaas/_shared";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  getProjectDeployment,
  getRuntimeRun,
  getRuntimeVerification,
  listRuntimeEvents,
  listRuntimeUsage,
  runtimeConsoleSchemaVersion,
} from "@/lib/runtime-console/store";
import { parseRuntimeFilters } from "@/lib/runtime-console/filters";
import { buildRuntimeFailure } from "@/lib/runtime-console/diagnostics";
import { summarizeUsage } from "@/lib/runtime-console/usage";
import type { RuntimeEvent } from "@/lib/runtime-console/contract";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = { "cache-control": "private, no-store, max-age=0" } as const;

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: HEADERS });
}

function failure(status: number, code: string, error: string, data: unknown = null): NextResponse {
  return json({ ok: false, error, code, data }, status);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * One run's complete runtime snapshot: the durable run row, its ordered event
 * window, grounded failure diagnostics, durable AI usage and the project's
 * current verification/deployment state.
 *
 * Ownership is proved twice: the project must belong to the caller, and every
 * read is additionally filtered by RLS through the caller's own client.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ runId: string }> },
) {
  const { runId } = await context.params;
  if (!UUID.test(runId)) {
    return failure(400, "VALIDATION", "Invalid run id.");
  }

  const url = new URL(request.url);
  const projectId = url.searchParams.get("projectId") ?? "";
  if (!projectId) {
    return failure(400, "VALIDATION", "A project id is required.");
  }

  const authorization = await authorizeProjectRequest(projectId);
  if ("response" in authorization) return authorization.response;

  const supabase = await createSupabaseServerClient();
  if (!supabase) {
    return failure(503, "UNAVAILABLE", "The runtime console is unavailable.");
  }

  const runResult = await getRuntimeRun(supabase, { runId, projectId });
  if ("code" in runResult) {
    const status = runResult.code === "MIGRATION_REQUIRED" ? 503 : runResult.code === "INVALID" ? 400 : 500;
    return failure(status, runResult.code, runResult.error);
  }
  if (!runResult.data) {
    return failure(404, "NOT_FOUND", "Generation run not found.");
  }

  const filters = parseRuntimeFilters(url.searchParams);
  const rawAfter = url.searchParams.get("after");
  const afterSequence =
    rawAfter !== null && /^\d+$/.test(rawAfter) ? Number(rawAfter) : undefined;
  const rawLimit = Number(url.searchParams.get("limit") ?? "400");
  const limit = Number.isFinite(rawLimit) ? rawLimit : 400;

  const [eventResult, usageResult, verification, deployment, schemaVersion] = await Promise.all([
    listRuntimeEvents(supabase, {
      runId,
      afterSequence,
      limit,
      filters,
      requestId: runResult.data.requestId,
    }),
    listRuntimeUsage(supabase, runId),
    getRuntimeVerification(supabase, runId),
    getProjectDeployment(supabase, projectId),
    runtimeConsoleSchemaVersion(supabase),
  ]);

  if ("code" in eventResult) {
    const status = eventResult.code === "MIGRATION_REQUIRED" ? 503 : 500;
    return failure(status, eventResult.code, eventResult.error);
  }

  const events: RuntimeEvent[] = eventResult.data.events;
  const terminalFailure = [...events]
    .reverse()
    .find((event) => event.status === "failed" || event.status === "blocked");

  const usageRows = usageResult.ok ? usageResult.data.rows : [];
  const failureDiagnostics = buildRuntimeFailure(
    {
      errorCode: runResult.data.errorCode,
      errorMessage: runResult.data.errorMessage,
      errorClass: runResult.data.lastErrorClass,
      errorSummary: runResult.data.lastErrorSummary,
      stage: runResult.data.stage,
      startedAt: runResult.data.startedAt,
      finishedAt: runResult.data.finishedAt,
      attemptCount: runResult.data.attemptCount,
      jobAttempt: runResult.data.jobAttempt,
      checkpointCount: runResult.data.checkpointCount,
      providerAttempts: runResult.data.providerAttempts,
      traceId: runResult.data.requestId,
      status: runResult.data.status,
    },
    terminalFailure ?? null,
  );

  return json({
    ok: true,
    data: {
      run: runResult.data,
      events,
      nextCursor: eventResult.data.nextCursor,
      hasMore: eventResult.data.hasMore,
      usage: {
        summary: summarizeUsage(usageRows),
        rows: usageRows,
        available: usageResult.ok,
        reviewUsageAvailable: usageResult.ok ? usageResult.data.reviewUsageAvailable : false,
      },
      failure: failureDiagnostics,
      verification,
      deployment,
      schemaVersion,
      consoleAvailable: schemaVersion !== null,
    },
  });
}
