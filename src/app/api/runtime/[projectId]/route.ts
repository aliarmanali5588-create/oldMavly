import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

import { authorizeProjectRequest } from "../../vcaas/_shared";
import { getProject, isStoreFailure } from "@/lib/mavly/store";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import {
  createSupabaseRuntimeCleanupClient,
  createSupabaseWorkerClient,
} from "@/lib/supabase/worker";
import { newTraceId } from "@/lib/observability/correlation";
import {
  ensureRuntimeSandbox,
  getRuntimeSandboxStatus,
  refreshRuntimeLogs,
  runRuntimeBuildCheck,
  startRuntimeSandbox,
  stopRuntimeSandbox,
  syncRuntimeSandbox,
  type RuntimeServiceDeps,
  type RuntimeStartOutcome,
} from "@/lib/runtime-sandbox/service";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
/** An install plus a Vite start can legitimately take a few minutes. */
export const maxDuration = 300;

const HEADERS = {
  "cache-control": "private, no-store, max-age=0",
  "x-content-type-options": "nosniff",
} as const;

function json(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: HEADERS });
}

function failure(status: number, code: string, error: string, data: unknown = null): NextResponse {
  return json({ ok: false, error, code, data }, status);
}

function failureStatus(outcome: RuntimeStartOutcome): number {
  switch (outcome.code) {
    case "RUNTIME_SANDBOX_UNSUPPORTED":
      return 409;
    case "RUNTIME_SANDBOX_BUSY":
      return 409;
    case "RUNTIME_CLEANUP_PENDING":
      return 409;
    case "RUNTIME_SANDBOX_QUOTA":
    case "RUNTIME_SANDBOX_RATE_LIMITED":
      return 429;
    case "FORBIDDEN":
      return 403;
    case "RUNTIME_SANDBOX_NOT_CONFIGURED":
    case "MIGRATION_REQUIRED":
      return 503;
    case "RUNTIME_PLATFORM_CAPACITY":
      return 503;
    default:
      return 502;
  }
}

/**
 * Server-role lifecycle writer. Migration 64 revokes `update_runtime_sandbox`
 * from `authenticated`, so the route (which has already proved ownership) is the
 * only place a lifecycle row may move. It is never used for an owner read or for
 * the owner start/stop/sync RPCs, which keep using the caller's client.
 */
function lifecycleDeps(input: {
  traceId: string;
  request: NextRequest;
  cleanupClient?: ReturnType<typeof createSupabaseRuntimeCleanupClient>;
  ownerUserId?: string | null;
}): RuntimeServiceDeps {
  return {
    traceId: input.traceId,
    signal: input.request.signal,
    // Leave finalization reserve inside the route's own maxDuration.
    deadlineAt: Date.now() + 270_000,
    lifecycleClient: createSupabaseWorkerClient(),
    cleanupClient: input.cleanupClient ?? null,
    ownerUserId: input.ownerUserId ?? null,
  };
}

/**
 * `GET /api/runtime/{projectId}` — the server-validated live-preview state.
 *
 * Ownership is checked before any sandbox, file or provider read. This route
 * never creates a sandbox; `?logs=1` refreshes the bounded terminal log of an
 * existing one and nothing else.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await params;
  const auth = await authorizeProjectRequest(projectId);
  if ("response" in auth) return auth.response;

  const traceId = newTraceId();
  const client = await createSupabaseServerClient();
  if (!client) return failure(503, "BACKEND_NOT_CONFIGURED", "Supabase is not configured.");

  const project = await getProject(auth.team.userId, projectId, client);
  if (isStoreFailure(project)) {
    return failure(500, "UNKNOWN", "Could not read this project.");
  }
  if (!project.data) return failure(404, "PROJECT_NOT_FOUND", "Project not found.");

  const status = await getRuntimeSandboxStatus({
    client,
    projectId,
    projectType: project.data.project_type,
    deps: lifecycleDeps({ traceId, request }),
  });

  if (request.nextUrl.searchParams.get("logs") === "1" && status.session) {
    const logs = await refreshRuntimeLogs({
      client,
      projectId,
      deps: lifecycleDeps({ traceId, request }),
    });
    if (logs.ok && status.session) {
      status.session = { ...status.session, logs: logs.logs };
    }
  }

  return json({ ok: true, data: status });
}

/**
 * `POST /api/runtime/{projectId}` —
 * `{ action: "ensure" | "start" | "restart" | "stop" | "sync" | "build", reset?: boolean }`.
 *
 * ⚠️ THE BODY CARRIES NO COMMAND, PATH, PORT OR ENVIRONMENT. Every operation is
 * a fixed server-side one; a request can only ask the backend to ensure or
 * restart the preview, to start/stop/sync it explicitly, or to run the separately
 * enabled QA build. `ensure` is the automated path the workspace uses: the
 * server decides whether to reuse, sync or provision. `reset` only restarts the
 * bounded automatic-recovery budget after an explicit owner retry; it cannot
 * bypass quota, rate or active-sandbox limits.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ projectId: string }> },
) {
  const { projectId } = await params;
  const auth = await authorizeProjectRequest(projectId);
  if ("response" in auth) return auth.response;

  const traceId = newTraceId();
  const client = await createSupabaseServerClient();
  if (!client) return failure(503, "BACKEND_NOT_CONFIGURED", "Supabase is not configured.");

  const project = await getProject(auth.team.userId, projectId, client);
  if (isStoreFailure(project)) {
    return failure(500, "UNKNOWN", "Could not read this project.");
  }
  if (!project.data) return failure(404, "PROJECT_NOT_FOUND", "Project not found.");
  const projectType = project.data.project_type;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure(400, "VALIDATION", "A JSON body is required.");
  }
  const action =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).action
      : null;
  if (
    action !== "ensure" &&
    action !== "start" &&
    action !== "restart" &&
    action !== "stop" &&
    action !== "sync" &&
    action !== "build"
  ) {
    return failure(
      400,
      "VALIDATION",
      "action must be ensure, start, restart, stop, sync or build.",
    );
  }
  const reset =
    body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>).reset
      : undefined;
  if (reset !== undefined && typeof reset !== "boolean") {
    return failure(400, "VALIDATION", "reset must be a boolean when supplied.");
  }

  const cleanupClient =
    action === "ensure" || action === "start" || action === "restart" || action === "stop"
      ? createSupabaseRuntimeCleanupClient()
      : null;

  if ((action === "build" || action === "sync" || action === "ensure") && projectType === "android") {
    return failure(
      409,
      "RUNTIME_SANDBOX_UNSUPPORTED",
      "Live runtime previews are available for website projects only.",
    );
  }

  /**
   * The automated path. It is detached from the request signal server-side: a
   * closed tab must not cancel provisioning, and every provider sandbox stays
   * discoverable through the durable cleanup outbox.
   */
  if (action === "ensure") {
    const ensured = await ensureRuntimeSandbox({
      client,
      projectId,
      projectType,
      resetRecovery: reset === true,
      deps: lifecycleDeps({
        traceId,
        request,
        cleanupClient,
        ownerUserId: auth.team.userId,
      }),
    });
    if (!ensured.ok) {
      return failure(
        failureStatus(ensured),
        ensured.code ?? "RUNTIME_SANDBOX_FAILED",
        ensured.message ?? "The live preview could not be prepared.",
        ensured.status,
      );
    }
    return json({
      ok: true,
      data: {
        outcome: ensured.outcome,
        retryAfterMs: ensured.retryAfterMs ?? null,
        status: ensured.status,
      },
    });
  }

  if (action === "build") {
    if (projectType === "android") {
      return failure(
        409,
        "RUNTIME_SANDBOX_UNSUPPORTED",
        "Live runtime previews are available for website projects only.",
      );
    }
    const check = await runRuntimeBuildCheck({
      client,
      projectId,
      deps: lifecycleDeps({ traceId, request }),
    });
    return json({ ok: true, data: { check } });
  }

  if (action === "sync") {
    const synced = await syncRuntimeSandbox({
      client,
      projectId,
      projectType,
      deps: lifecycleDeps({ traceId, request }),
    });
    if (!synced.ok) {
      return failure(
        failureStatus(synced),
        synced.code ?? "RUNTIME_SANDBOX_FAILED",
        synced.message ?? "The live preview could not be synced.",
        synced.status,
      );
    }
    return json({ ok: true, data: { outcome: synced.outcome, status: synced.status } });
  }

  if (action === "stop") {
    const stopped = await stopRuntimeSandbox({
      client,
      projectId,
      ownerUserId: auth.team.userId,
      deps: lifecycleDeps({
        traceId,
        request,
        cleanupClient,
        ownerUserId: auth.team.userId,
      }),
    });
    if (!stopped.ok) {
      return failure(failureStatus(stopped), stopped.code ?? "RUNTIME_SANDBOX_FAILED", stopped.message ?? "Stop failed.");
    }
    return json({ ok: true, data: { outcome: stopped.outcome, status: stopped.status } });
  }

  if (action === "restart") {
    const stopped = await stopRuntimeSandbox({
      client,
      projectId,
      ownerUserId: auth.team.userId,
      deps: lifecycleDeps({
        traceId,
        request,
        cleanupClient,
        ownerUserId: auth.team.userId,
      }),
    });
    if (!stopped.ok && stopped.code !== "RUNTIME_SANDBOX_NOT_CONFIGURED") {
      return failure(failureStatus(stopped), stopped.code ?? "RUNTIME_SANDBOX_FAILED", stopped.message ?? "Restart failed.");
    }
  }

  const started = await startRuntimeSandbox({
    client,
    projectId,
    projectType,
    runId: null,
    deps: lifecycleDeps({
      traceId,
      request,
      cleanupClient,
      ownerUserId: auth.team.userId,
    }),
  });
  if (!started.ok) {
    return failure(
      failureStatus(started),
      started.code ?? "RUNTIME_SANDBOX_FAILED",
      started.message ?? "The live preview could not be started.",
      started.status,
    );
  }
  return json({ ok: true, data: { outcome: started.outcome, status: started.status } });
}
