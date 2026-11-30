import { NextResponse } from "next/server";

import { authorizeProjectRequest } from "@/app/api/vcaas/_shared";
import { BackendRuntimeError } from "@/lib/backend-runtime/errors";

export const RUNTIME_NO_STORE = {
  "cache-control": "private, no-store, max-age=0",
} as const;

export function runtimeOk(data: unknown, status = 200): NextResponse {
  return NextResponse.json({ ok: true, data }, { status, headers: RUNTIME_NO_STORE });
}

export function runtimeFailure(error: unknown): NextResponse {
  const mapped =
    error instanceof BackendRuntimeError
      ? error
      : new BackendRuntimeError(
          "RUNTIME_INTERNAL",
          "The runtime operation could not be completed.",
          500,
        );

  return NextResponse.json(
    {
      ok: false,
      error: mapped.message,
      code: mapped.code,
      data: null,
      ...(mapped.details ? { details: mapped.details } : {}),
    },
    { status: mapped.status, headers: RUNTIME_NO_STORE },
  );
}

export function runtimeNotFound(message = "Unknown runtime action."): NextResponse {
  return NextResponse.json(
    { ok: false, error: message, code: "RUNTIME_NOT_FOUND", data: null },
    { status: 404, headers: RUNTIME_NO_STORE },
  );
}

export type RuntimeAuthorization =
  | { ok: true; userId: string }
  | { ok: false; response: NextResponse };

export async function authorizeRuntimeProject(projectId: string): Promise<RuntimeAuthorization> {
  const authorization = await authorizeProjectRequest(projectId);
  if (authorization.ok === false) {
    return { ok: false, response: authorization.response };
  }
  return { ok: true, userId: authorization.team.userId };
}

/** Read a bounded JSON object; a body that is not an object is refused. */
export async function readRuntimeJson(
  request: Request,
  maxBytes = 32 * 1024,
): Promise<Record<string, unknown>> {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new BackendRuntimeError("RUNTIME_ENV_VALUE_INVALID", "The request body is too large.", 413);
  }
  const text = await request.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new BackendRuntimeError("RUNTIME_ENV_VALUE_INVALID", "The request body is too large.", 413);
  }
  if (!text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BackendRuntimeError("RUNTIME_INTERNAL", "The request body is not valid JSON.", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BackendRuntimeError("RUNTIME_INTERNAL", "The request body must be a JSON object.", 400);
  }
  return parsed as Record<string, unknown>;
}

export function runtimeString(value: unknown, field: string, max = 300): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw new BackendRuntimeError("RUNTIME_INTERNAL", `${field} is required and must be at most ${max} characters.`, 400);
  }
  return value;
}
