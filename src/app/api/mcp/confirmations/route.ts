/**
 * `/api/mcp/confirmations` — the HUMAN leg of MCP tool confirmation.
 *
 * ── WHY THIS IS A SEPARATE ROUTE FROM `/api/mcp` ────────────────────────────
 *
 * `/api/mcp` is the agent's surface. This is the person's. They must not be the
 * same endpoint, because the whole point of the gate is that the caller who wants
 * the operation cannot be the caller who approves it.
 *
 *   GET  /api/mcp/confirmations?projectId=…        list pending for a project
 *   POST /api/mcp/confirmations                     { confirmationId, approve }
 *
 * ⚠️ THE APPROVER IS ALWAYS THE SESSION OWNER. `decide_mcp_tool_confirmation`
 * filters on `auth.uid()`, so a confirmation belonging to another user is
 * indistinguishable from one that does not exist. There is no way to approve on
 * someone else's behalf, and no parameter that would let a caller try.
 *
 * ⚠️ THIS ROUTE CANNOT EXECUTE THE OPERATION. It only records a decision. The agent
 * still has to retry with the id, and the consume RPC is what turns an approval into
 * a single permitted invocation.
 */

import { NextResponse } from "next/server";

import { readMcpConfig } from "@/lib/mcp/config";
import { resolveMcpPrincipal } from "@/lib/mcp/auth";
import { decideConfirmation } from "@/lib/orchestration/mcp-confirmation";
import {
  isConfirmationStoreFailure,
  listToolConfirmations,
} from "@/lib/orchestration/mcp-confirmation-store";

export const runtime = "nodejs";
export const maxDuration = 30;
export const dynamic = "force-dynamic";

function json(
  status: number,
  body: Record<string, unknown>,
): NextResponse {
  return NextResponse.json(body, {
    status,
    headers: { "cache-control": "private, no-store, max-age=0" },
  });
}

function failure(status: number, code: string, error: string): NextResponse {
  return json(status, { ok: false, code, error });
}

/** Map a store code onto an HTTP status. */
function statusForStoreCode(code: string): number {
  switch (code) {
    case "unauthorized":
      return 403;
    case "not_found":
      return 404;
    case "expired":
    case "denied":
    case "consumed":
    case "mismatch":
      return 409;
    case "validation":
      return 400;
    case "migration_required":
    case "unavailable":
      return 503;
    default:
      return 500;
  }
}

export async function GET(req: Request): Promise<Response> {
  // ⚠️ A disabled MCP surface has no confirmations to show. Answering 404 keeps the
  // disabled deployment indistinguishable from one that never had the feature.
  const config = readMcpConfig();
  if (!config.enabled) return failure(404, "NOT_FOUND", "Not found.");

  const principal = await resolveMcpPrincipal();
  if (!principal) return failure(401, "UNAUTHORIZED", "Sign in to continue.");

  const projectId = new URL(req.url).searchParams.get("projectId")?.trim() ?? "";
  if (!projectId) return failure(400, "VALIDATION", "projectId is required.");

  const listed = await listToolConfirmations(projectId);
  if (isConfirmationStoreFailure(listed)) {
    return failure(statusForStoreCode(listed.code), listed.code.toUpperCase(), listed.error);
  }

  // ⚠️ Only the fields a human needs to decide. The argument hash is included so the
  // UI can show that the approval is bound to specific arguments; the arguments
  // themselves are never stored, so there is nothing else to show.
  return json(200, {
    ok: true,
    confirmations: listed.data.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      tool: row.tool_name,
      scope: row.scope,
      environment: row.environment,
      status: row.status,
      impact: row.impact,
      argumentsHash: row.arguments_hash,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      decidedAt: row.decided_at,
      consumedAt: row.consumed_at,
    })),
  });
}

export async function POST(req: Request): Promise<Response> {
  const config = readMcpConfig();
  if (!config.enabled) return failure(404, "NOT_FOUND", "Not found.");

  const principal = await resolveMcpPrincipal();
  if (!principal) return failure(401, "UNAUTHORIZED", "Sign in to continue.");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return failure(400, "VALIDATION", "The request body must be JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return failure(400, "VALIDATION", "The request body must be an object.");
  }

  const record = body as Record<string, unknown>;
  const confirmationId = typeof record.confirmationId === "string" ? record.confirmationId.trim() : "";
  if (!confirmationId) return failure(400, "VALIDATION", "confirmationId is required.");

  // ⚠️ `approve` MUST BE A BOOLEAN. A truthy string like "false" would otherwise
  // approve an operation the human meant to deny, which is the worst possible
  // failure mode for a confirmation gate.
  if (typeof record.approve !== "boolean") {
    return failure(400, "VALIDATION", "approve must be true or false.");
  }

  const decided = await decideConfirmation(confirmationId, record.approve);
  if (decided.ok === false) {
    return failure(statusForStoreCode(decided.code), decided.code.toUpperCase(), decided.error);
  }

  return json(200, { ok: true, confirmationId, status: decided.status });
}
