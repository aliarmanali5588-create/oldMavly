import { NextResponse } from "next/server";

import { authFailed, authorizeProjectRequest, resolveVcaasContext } from "@/app/api/vcaas/_shared";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { listRuntimeRuns, runtimeConsoleSchemaVersion } from "@/lib/runtime-console/store";
import { RUNTIME_RUN_STATUSES, type RuntimeRunStatus } from "@/lib/runtime-console/runs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const HEADERS = { "cache-control": "private, no-store, max-age=0" } as const;

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: HEADERS });
}

function failure(status: number, code: string, error: string, data: unknown = null): NextResponse {
  return json({ ok: false, error, code, data }, status);
}

/**
 * Owner-scoped generation history for ONE project.
 *
 * The session is verified first, then ownership of `projectId` is proved through
 * the caller's RLS client, and only then is `project_runs` read. The run id is
 * never trusted on its own.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const projectId = url.searchParams.get("projectId") ?? "";
  if (!projectId) {
    return failure(400, "VALIDATION", "A project id is required.");
  }

  const authorization = await authorizeProjectRequest(projectId);
  if ("response" in authorization) return authorization.response;

  const supabase = await createSupabaseServerClient();
  if (!supabase) {
    return failure(503, "UNAVAILABLE", "Generation history is unavailable.");
  }

  const rawStatus = url.searchParams.get("status");
  const status =
    rawStatus && (RUNTIME_RUN_STATUSES as readonly string[]).includes(rawStatus)
      ? (rawStatus as RuntimeRunStatus)
      : null;

  const result = await listRuntimeRuns(supabase, {
    projectId,
    status,
    from: url.searchParams.get("from"),
    to: url.searchParams.get("to"),
    before: url.searchParams.get("cursor"),
    runId: url.searchParams.get("runId"),
    query: url.searchParams.get("q"),
    limit: Number(url.searchParams.get("limit") ?? "20"),
  });

  if ("code" in result) {
    const statusCode = result.code === "MIGRATION_REQUIRED" ? 503 : result.code === "INVALID" ? 400 : 500;
    return failure(statusCode, result.code, result.error);
  }

  const schemaVersion = await runtimeConsoleSchemaVersion(supabase);
  return json({
    ok: true,
    data: {
      ...result.data,
      /** Null means migration 97 is absent; the console says so. */
      schemaVersion,
      consoleAvailable: schemaVersion !== null,
    },
  });
}

/** Capability probe used by the console header before it renders. */
export async function HEAD() {
  const auth = await resolveVcaasContext();
  if (authFailed(auth)) return new Response(null, { status: auth.response.status, headers: HEADERS });
  return new Response(null, { status: 204, headers: HEADERS });
}
