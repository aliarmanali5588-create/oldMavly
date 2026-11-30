/**
 * ═══ MAVLY MCP — SERVER ═════════════════════════════════════════════════════
 *
 * Binds the catalog to the official MCP TypeScript SDK server.
 *
 * ── PROTOCOL AND SDK, STATED EXACTLY ────────────────────────────────────────
 *
 * SDK:      @modelcontextprotocol/sdk 1.32.2 (pinned exact)
 * Revision: 2025-11-25 — the SDK's LATEST_PROTOCOL_VERSION.
 *           Also accepted: 2025-06-18, 2025-03-26, 2024-11-05, 2024-10-07.
 * Transport: Streamable HTTP, via WebStandardStreamableHTTPServerTransport.
 *           ⚠️ NOT the deprecated HTTP+SSE transport.
 * Mode:     Stateless. No session id is generated, so no per-session state exists to
 *           leak between principals and the endpoint scales horizontally without a
 *           shared session store.
 *
 * ── WHY STATELESS ───────────────────────────────────────────────────────────
 *
 * A session would have to be keyed to a principal and stored somewhere shared. The
 * tool surface is request/response with no server-initiated notifications, so a
 * session buys nothing and costs a state store plus a whole class of
 * cross-principal-confusion bugs. The principal is re-derived from the session cookie
 * on every request instead.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

import { MCP_SERVER_NAME, MCP_SERVER_VERSION, type McpConfig } from "./config";
import type { McpCatalog } from "./catalog";
import type { McpPrincipal } from "./auth";
import type { RegisteredTool } from "./tool-registry";

export const MCP_PROTOCOL_REVISION = LATEST_PROTOCOL_VERSION;
export const MCP_SDK_VERSION = "1.32.2";

// ── Server construction ─────────────────────────────────────────────────────

export interface McpServerContext {
  catalog: McpCatalog;
  principal: McpPrincipal;
  caller: "internal" | "external";
  config: McpConfig;
}

/**
 * Build an MCP server bound to one principal.
 *
 * ⚠️ ONE SERVER PER REQUEST, NOT ONE PER PROCESS. The tool handlers close over the
 * principal, so a shared server would let one caller's identity leak into another's
 * invocation. Constructing per request is cheap; the catalog, which holds the
 * expensive parts, is shared.
 */
export function createMcpServer(context: McpServerContext): McpServer {
  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    {
      capabilities: {
        // ⚠️ TOOLS ONLY. No resources, no prompts, no sampling, no logging.
        // Declaring a capability the server does not implement would make a client
        // plan around something that is not there.
        tools: {},
      },
      instructions: [
        "Mavly project, deployment and documentation tools.",
        "Every tool is scoped to the authenticated user; a project you do not own is not readable.",
        `This session holds: ${context.principal.scopes.join(", ")}.`,
        context.config.allowMutations
          ? "Mutating tools require explicit confirmation and are refused without it."
          : "This deployment is read-only: mutating tools are refused.",
      ].join(" "),
    },
  );

  for (const tool of context.catalog.listTools(context.caller)) {
    registerTool(server, context, tool);
  }

  return server;
}

/**
 * Register one tool with the SDK.
 *
 * ⚠️ THE HANDLER DOES NOT DECIDE ANYTHING. It calls the executor, which performs the
 * scope check, the ownership check, the confirmation gate and the audit. If this
 * function contained a permission check, there would be two places to get it wrong.
 */
function registerTool(server: McpServer, context: McpServerContext, tool: RegisteredTool): void {
  server.registerTool(
    tool.name,
    {
      title: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        // ⚠️ These annotations are advisory metadata for clients, not enforcement.
        // The executor enforces. A client that ignores them changes nothing.
        readOnlyHint: tool.effect === "read-only",
        destructiveHint: tool.scope === "destructive",
        idempotentHint: tool.idempotent,
        openWorldHint: tool.usageCategory === "documentation",
      },
    },
    async (args: unknown) => {
      const result = await context.catalog.execute({
        toolName: tool.name,
        args,
        principal: context.principal,
        caller: context.caller,
        config: context.config,
      });

      if (result.ok === false) {
        // ⚠️ A TOOL-LEVEL REFUSAL IS A SUCCESSFUL JSON-RPC CALL WITH isError.
        // Returning a protocol error instead would make a permission denial
        // indistinguishable from a transport failure, and clients handle those very
        // differently — some retry a protocol error.
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                error: result.code,
                message: result.message,
                retryable: result.retryable,
                ...(result.retryAfterSeconds ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
              }),
            },
          ],
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(result.data),
          },
        ],
        ...(result.truncated ? { _meta: { truncated: true } } : {}),
      };
    },
  );
}

// ── Transport ───────────────────────────────────────────────────────────────

/**
 * Build a stateless Streamable HTTP transport.
 *
 * ⚠️ `sessionIdGenerator: undefined` IS THE STATELESS SWITCH. Passing a generator
 * would silently enable session validation, and every request without the session
 * header would then be rejected with a 400 that looks like a client bug.
 */
export function createTransport(): WebStandardStreamableHTTPServerTransport {
  return new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    // ⚠️ JSON responses rather than an SSE stream. A tool call is request/response;
    // streaming adds a connection to hold open and a class of half-closed-stream
    // failures without adding anything.
    enableJsonResponse: true,
    // Origin and Host are validated in transport-security.ts before this runs, so the
    // SDK's own (deprecated) checks stay off rather than duplicating the decision.
    enableDnsRebindingProtection: false,
    maxRequestBodySize: 1024 * 1024,
  });
}
