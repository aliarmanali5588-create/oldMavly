/**
 * `/api/mcp` — the Mavly MCP server endpoint.
 *
 * ── THE ORDER, AND WHY ──────────────────────────────────────────────────────
 *
 *   1. FEATURE FLAG   — a disabled deployment answers 404, as if the route did not
 *                       exist. An MCP surface that says "disabled" still tells an
 *                       attacker the surface is real.
 *   2. TRANSPORT      — method, Origin, Host, content type. Before any parsing, and
 *                       before authentication, because a cross-origin request must
 *                       not be able to probe whether a session exists.
 *   3. AUTHENTICATION — a verified Supabase session. No session, no principal.
 *   4. AUDIENCE       — internal only with a server-held secret.
 *   5. SERVER         — one MCP server per request, bound to that principal.
 *
 * ⚠️ THIS ROUTE IS NOT IN `PUBLIC_API_PATHS` OR `PUBLIC_API_PREFIXES`. The session
 * gate in `src/proxy.ts` therefore also refuses an unauthenticated request before it
 * reaches this file. That is deliberate redundancy: the proxy is the app-wide gate,
 * and this route re-checks because it is the one that hands authority to a model.
 *
 * Transport: Streamable HTTP (MCP revision 2025-11-25), stateless, JSON responses.
 * The deprecated HTTP+SSE transport is not implemented.
 */

import { NextResponse } from "next/server";

import { readMcpConfig } from "@/lib/mcp/config";
import { resolveAudience, resolveMcpPrincipal } from "@/lib/mcp/auth";
import { buildMcpCatalog } from "@/lib/mcp/catalog";
import { createMcpServer, createTransport } from "@/lib/mcp/server";
import {
  checkTransport,
  selfOriginFromRequest,
} from "@/lib/mcp/transport-security";

export const runtime = "nodejs";
// A tool call may wait on a provider; the executor's own timeout is the real bound.
export const maxDuration = 60;
// ⚠️ NEVER CACHED. Every response depends on the caller's identity.
export const dynamic = "force-dynamic";

/** The internal-caller secret. Server-only; never sent to a browser. */
const INTERNAL_SECRET_ENV = "MAVLY_MCP_INTERNAL_SECRET";

function jsonError(status: number, code: string, message: string, headers?: HeadersInit): NextResponse {
  return NextResponse.json(
    { ok: false, code, error: message },
    {
      status,
      headers: {
        "cache-control": "private, no-store, max-age=0",
        ...(headers ?? {}),
      },
    },
  );
}

async function handle(req: Request): Promise<Response> {
  // ── 1. Feature flag ──────────────────────────────────────────────────────
  const config = readMcpConfig();
  if (!config.enabled) {
    // ⚠️ 404, NOT 503. A disabled surface should not advertise its existence.
    return jsonError(404, "NOT_FOUND", "Not found.");
  }

  const url = new URL(req.url);
  const selfOrigin = selfOriginFromRequest(url, req.headers);

  // ── 2. Transport ─────────────────────────────────────────────────────────
  const transportCheck = checkTransport({
    method: req.method,
    headers: req.headers,
    allowedOrigins: config.allowedOrigins,
    selfOrigin,
    // ⚠️ A NON-BROWSER CLIENT MAY OMIT ORIGIN. MCP clients are frequently CLI tools
    // that send no Origin at all. The session check below is what protects them; the
    // Origin check exists to stop a browser, which always sends one.
    allowMissingOrigin: true,
  });

  if (transportCheck.ok === false) {
    return jsonError(transportCheck.status, transportCheck.reason.toUpperCase(), transportCheck.message);
  }

  // ── 3. Authentication ────────────────────────────────────────────────────
  const auth = await resolveMcpPrincipal();
  if (auth.ok === false) {
    return jsonError(auth.status, auth.code.toUpperCase(), auth.message, {
      ...(auth.status === 401 ? { "www-authenticate": 'Bearer realm="mavly-mcp"' } : {}),
    });
  }

  // ── 4. Audience ──────────────────────────────────────────────────────────
  const caller = resolveAudience({
    headers: req.headers,
    internalSecret: process.env[INTERNAL_SECRET_ENV] ?? null,
  });

  // ── 5. Server ────────────────────────────────────────────────────────────
  let server;
  let transport;
  try {
    const catalog = buildMcpCatalog();
    server = createMcpServer({
      catalog,
      principal: auth.principal,
      caller,
      config,
    });
    transport = createTransport();
    await server.connect(transport);
  } catch {
    // ⚠️ A construction failure is a wiring bug. It is reported as a generic 500 so
    // the internal detail stays in the server log.
    return jsonError(500, "INTERNAL_ERROR", "The MCP server could not be started.");
  }

  try {
    return await transport.handleRequest(req);
  } catch {
    return jsonError(500, "INTERNAL_ERROR", "The request could not be handled.");
  } finally {
    // ⚠️ THE TRANSPORT IS CLOSED, THE SERVER IS NOT. `server.close()` would also tear
    // down the catalog's shared cache, which is process-wide. The per-request server
    // holds no other state, so letting it fall out of scope is correct.
    void transport.close().catch(() => undefined);
  }
}

export async function POST(req: Request): Promise<Response> {
  return handle(req);
}

export async function GET(req: Request): Promise<Response> {
  return handle(req);
}

export async function DELETE(req: Request): Promise<Response> {
  return handle(req);
}
