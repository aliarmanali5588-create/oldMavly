/**
 * ═══ GENERATED BACKEND RUNTIME CONTROL PLANE ═══════════════════════════════
 *
 * `/api/backend-runtime/{projectId}/{action}`
 *
 * Every handler authenticates the session and proves project ownership through
 * `authorizeProjectRequest` BEFORE the runtime service runs. The service then
 * uses the caller's RLS-scoped client for owner writes and a confined,
 * service-role client only for the provider projection (whose RPC re-checks the
 * project owner).
 *
 * These routes never execute generated code. Deployment delegates to the
 * existing Railway customer-hosting path; status is a projection.
 */

import { NextResponse } from "next/server";

import { DEFAULT_RUNTIME_LIMITS } from "@/lib/backend-runtime/types";
import { BackendRuntimeError } from "@/lib/backend-runtime/errors";
import {
  createWebhook,
  deployRuntime,
  getCronExecutions,
  getRuntimeCron,
  getRuntimeEvents,
  getRuntimeView,
  removeRuntimeEnvironmentValue,
  removeWebhook,
  restartRuntime,
  rollbackRuntime,
  runCronNow,
  setCronEnabled,
  setRuntimeEnvironmentValue,
} from "@/lib/backend-runtime/service";
import {
  listRuntimeEnv,
  listRuntimeWebhookDeliveries,
  listRuntimeWebhooks,
} from "@/lib/backend-runtime/store";
import {
  authorizeRuntimeProject,
  readRuntimeJson,
  runtimeFailure,
  runtimeNotFound,
  runtimeOk,
  runtimeString,
} from "../_shared";

export const runtime = "nodejs";

type RouteContext = { params: Promise<{ path?: string[] }> };

interface ParsedPath {
  projectId: string;
  action: string;
  rest: string[];
}

async function parse(context: RouteContext): Promise<ParsedPath | null> {
  const { path } = await context.params;
  if (!path || path.length < 2) return null;
  return { projectId: path[0], action: path[1], rest: path.slice(2) };
}

function queryLimit(request: Request): number {
  const raw = new URL(request.url).searchParams.get("limit");
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isFinite(parsed) ? Math.max(1, Math.min(parsed, 100)) : 50;
}

export async function GET(request: Request, context: RouteContext): Promise<NextResponse> {
  const parsed = await parse(context);
  if (!parsed) return runtimeNotFound();
  const authorization = await authorizeRuntimeProject(parsed.projectId);
  if (authorization.ok === false) return authorization.response;

  try {
    switch (parsed.action) {
      case "status":
        return runtimeOk(await getRuntimeView(parsed.projectId));

      case "config":
        return runtimeOk({
          runtime: await getRuntimeView(parsed.projectId),
          limits: DEFAULT_RUNTIME_LIMITS,
        });

      case "env":
        return runtimeOk(await listRuntimeEnv(parsed.projectId));

      case "logs": {
        const severity = new URL(request.url).searchParams.get("severity");
        const before = new URL(request.url).searchParams.get("before");
        return runtimeOk(
          await getRuntimeEvents({
            projectId: parsed.projectId,
            limit: queryLimit(request),
            before,
            severity:
              severity === "info" || severity === "warning" || severity === "error"
                ? severity
                : null,
          }),
        );
      }

      case "cron":
        if (parsed.rest.length === 0) {
          return runtimeOk(await getRuntimeCron(parsed.projectId));
        }
        if (parsed.rest[1] === "executions") {
          return runtimeOk(
            await getCronExecutions(parsed.projectId, parsed.rest[0], queryLimit(request)),
          );
        }
        return runtimeNotFound("Unknown cron action.");

      case "webhooks":
        if (parsed.rest.length === 0) {
          return runtimeOk(await listRuntimeWebhooks(parsed.projectId));
        }
        if (parsed.rest[1] === "deliveries") {
          return runtimeOk(
            await listRuntimeWebhookDeliveries(parsed.rest[0], queryLimit(request)),
          );
        }
        return runtimeNotFound("Unknown webhook action.");

      default:
        return runtimeNotFound();
    }
  } catch (error) {
    return runtimeFailure(error);
  }
}

export async function POST(request: Request, context: RouteContext): Promise<NextResponse> {
  const parsed = await parse(context);
  if (!parsed) return runtimeNotFound();
  const authorization = await authorizeRuntimeProject(parsed.projectId);
  if (authorization.ok === false) return authorization.response;

  try {
    switch (parsed.action) {
      case "deploy": {
        const result = await deployRuntime({
          userId: authorization.userId,
          projectId: parsed.projectId,
        });
        return runtimeOk(result, result.warnings.length > 0 ? 202 : 200);
      }

      case "restart":
        return runtimeOk(await restartRuntime({
          userId: authorization.userId,
          projectId: parsed.projectId,
        }), 202);

      case "rollback": {
        const result = await rollbackRuntime({
          userId: authorization.userId,
          projectId: parsed.projectId,
        });
        return runtimeOk(result, 202);
      }

      case "stop":
        throw new BackendRuntimeError(
          "RUNTIME_STOP_UNSUPPORTED",
          "Railway has no documented stop operation in this repository. Use unpublish to remove the public hostname, or delete the project for durable cleanup.",
          501,
        );

      case "env": {
        const body = await readRuntimeJson(request);
        const key = runtimeString(body.key, "key", 128);
        const value = typeof body.value === "string" ? body.value : null;
        if (value === null) {
          throw new BackendRuntimeError(
            "RUNTIME_ENV_VALUE_INVALID",
            "value must be a string (an empty value is allowed).",
            400,
          );
        }
        const visibility = body.visibility === "plain" ? "plain" : "secret";
        return runtimeOk(
          await setRuntimeEnvironmentValue({
            userId: authorization.userId,
            projectId: parsed.projectId,
            key,
            value,
            visibility,
          }),
        );
      }

      case "cron": {
        if (parsed.rest[1] !== "run") return runtimeNotFound("Unknown cron action.");
        return runtimeOk(
          await runCronNow({ projectId: parsed.projectId, jobId: parsed.rest[0] }),
          202,
        );
      }

      case "webhooks": {
        const body = await readRuntimeJson(request);
        const endpoint = runtimeString(body.endpoint, "endpoint", 300);
        return runtimeOk(
          await createWebhook({
            userId: authorization.userId,
            projectId: parsed.projectId,
            endpoint,
          }),
          201,
        );
      }

      default:
        return runtimeNotFound();
    }
  } catch (error) {
    return runtimeFailure(error);
  }
}

export async function PATCH(request: Request, context: RouteContext): Promise<NextResponse> {
  const parsed = await parse(context);
  if (!parsed) return runtimeNotFound();
  const authorization = await authorizeRuntimeProject(parsed.projectId);
  if (authorization.ok === false) return authorization.response;

  try {
    if (parsed.action !== "cron" || parsed.rest.length < 1) {
      return runtimeNotFound("Unknown runtime action.");
    }
    const body = await readRuntimeJson(request);
    if (typeof body.enabled !== "boolean") {
      throw new BackendRuntimeError("RUNTIME_CRON_INVALID", "enabled must be boolean.", 400);
    }
    const updated = await setCronEnabled({
      projectId: parsed.projectId,
      jobId: parsed.rest[0],
      enabled: body.enabled,
    });
    if (!updated) return runtimeNotFound("That scheduled job does not exist.");
    return runtimeOk({ enabled: body.enabled });
  } catch (error) {
    return runtimeFailure(error);
  }
}

export async function DELETE(_request: Request, context: RouteContext): Promise<NextResponse> {
  const parsed = await parse(context);
  if (!parsed) return runtimeNotFound();
  const authorization = await authorizeRuntimeProject(parsed.projectId);
  if (authorization.ok === false) return authorization.response;

  try {
    if (parsed.action === "env" && parsed.rest.length === 1) {
      return runtimeOk({ deleted: await removeRuntimeEnvironmentValue({
        projectId: parsed.projectId,
        envId: parsed.rest[0],
      }) });
    }
    if (parsed.action === "webhooks" && parsed.rest.length === 1) {
      return runtimeOk({ deleted: await removeWebhook({
        projectId: parsed.projectId,
        webhookId: parsed.rest[0],
      }) });
    }
    if (parsed.rest.length === 0) {
      throw new BackendRuntimeError(
        "RUNTIME_DELETE_USE_PROJECT",
        "Runtime deletion runs through project deletion, which enqueues the durable Railway cleanup job. There is no separate destructive runtime endpoint.",
        409,
      );
    }
    return runtimeNotFound("Unknown runtime action.");
  } catch (error) {
    return runtimeFailure(error);
  }
}
