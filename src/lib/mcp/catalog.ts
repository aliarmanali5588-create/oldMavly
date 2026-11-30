/**
 * ═══ MAVLY MCP — TOOL CATALOG ═══════════════════════════════════════════════
 *
 * Assembles the declarations, the handlers and the executor into one object the
 * transport can call.
 *
 * ── WHY ONE ASSEMBLY POINT ──────────────────────────────────────────────────
 *
 * The registry refuses an unsafe declaration at construction. That guarantee only
 * holds if construction happens once, here, over the complete catalog — not per
 * request and not per route. A tool added to a declaration list without a handler, or
 * a handler registered without a declaration, is caught at startup rather than by a
 * client at three in the morning.
 */

import { z } from "zod";

import { getProject } from "@/lib/mavly/store";

import { createMemoryAuditSink, createLoggingAuditSink, type McpAuditSink } from "./audit";
import { createMcpRateLimiter, type McpRateLimiter } from "./rate-limit";
import {
  buildToolRegistry,
  type RegisteredTool,
  type ToolDeclaration,
  type ToolRegistry,
} from "./tool-registry";
import {
  executeToolCall,
  type ExecutorDependencies,
  type ToolHandler,
  type ToolResult,
} from "./executor";
import type { McpPrincipal } from "./auth";
import { createConfirmationProvider } from "@/lib/orchestration/mcp-confirmation";
import type { McpConfig } from "./config";

import {
  PROJECT_TOOL_DECLARATIONS,
  buildProjectToolHandlers,
  type ProjectToolDependencies,
} from "./tools/projects";
import {
  DOCUMENTATION_TOOL_DECLARATIONS,
  buildDocumentationToolHandlers,
  type DocumentationToolDependencies,
} from "./tools/documentation";
import {
  DEPLOYMENT_TOOL_DECLARATIONS,
  buildDeploymentToolHandlers,
  type DeploymentToolDependencies,
} from "./tools/deployment";

// ── Catalog ─────────────────────────────────────────────────────────────────

export const ALL_TOOL_DECLARATIONS: readonly ToolDeclaration[] = [
  ...PROJECT_TOOL_DECLARATIONS,
  ...DOCUMENTATION_TOOL_DECLARATIONS,
  ...DEPLOYMENT_TOOL_DECLARATIONS,
];

export interface McpCatalogDependencies {
  project?: ProjectToolDependencies;
  documentation?: DocumentationToolDependencies;
  deployment?: DeploymentToolDependencies;
  audit?: McpAuditSink;
  rateLimiter?: McpRateLimiter;
  /** Injected for tests. Production reads `project_files` through the store. */
  authorizeProject?: (principal: McpPrincipal, projectId: string) => Promise<boolean>;
  /** Injected for tests. */
  confirm?: ExecutorDependencies["confirm"];
  onAuditFailure?: (error: unknown) => void;
}

export interface McpCatalog {
  registry: ToolRegistry;
  handlers: Map<string, ToolHandler>;
  execute(input: {
    toolName: string;
    args: unknown;
    principal: McpPrincipal;
    caller: "internal" | "external";
    config: McpConfig;
  }): Promise<ToolResult>;
  /** Tools this caller may see, in schema form for `tools/list`. */
  listTools(caller: "internal" | "external"): RegisteredTool[];
  /** The tool's declared shape, converted for JSON Schema emission. */
  schemaFor(tool: RegisteredTool): z.ZodRawShape;
}

/**
 * Build the catalog.
 *
 * ⚠️ A DECLARED TOOL WITHOUT A HANDLER THROWS HERE. That is deliberate: a tool that
 * appears in `tools/list` but fails on invocation is worse than one that never
 * appears, because a client will plan around it.
 */
export function buildMcpCatalog(deps: McpCatalogDependencies = {}): McpCatalog {
  const registry = buildToolRegistry(ALL_TOOL_DECLARATIONS);

  const handlers = new Map<string, ToolHandler>([
    ...buildProjectToolHandlers(deps.project),
    ...buildDocumentationToolHandlers(deps.documentation),
    ...buildDeploymentToolHandlers(deps.deployment),
  ]);

  for (const tool of registry.list()) {
    if (!handlers.has(tool.name)) {
      throw new Error(`Tool "${tool.name}" is declared but has no handler.`);
    }
  }
  for (const name of handlers.keys()) {
    if (!registry.has(name)) {
      throw new Error(`Handler "${name}" has no declaration, so it cannot be authorized.`);
    }
  }

  const audit = deps.audit ?? defaultAuditSink();
  const rateLimiter = deps.rateLimiter ?? createMcpRateLimiter();
  const authorizeProject = deps.authorizeProject ?? defaultAuthorizeProject;
  /**
   * ⚠️ THE REAL CONFIRMATION PROVIDER IS THE DEFAULT. It records a pending approval
   * in `mcp_tool_confirmations` and consumes an approved one atomically. A caller
   * may inject a different provider in tests, but production never runs with the
   * seam unwired — an unwired seam would deny every mutating tool, which is safe
   * but useless, and would hide a missing integration.
   */
  const confirm = deps.confirm ?? createConfirmationProvider();

  return {
    registry,
    handlers,
    async execute(input) {
      return executeToolCall(
        {
          registry,
          implementations: handlers,
          audit,
          rateLimiter,
          authorizeProject,
          validate: validateArguments,
          confirm,
          limits: {
            rateLimitPerWindow: input.config.rateLimitPerWindow,
            rateLimitWindowSeconds: input.config.rateLimitWindowSeconds,
            toolTimeoutMs: input.config.toolTimeoutMs,
            maxOutputBytes: input.config.maxOutputBytes,
            allowMutations: input.config.allowMutations,
            allowProductionOperations: input.config.allowProductionOperations,
          },
          onAuditFailure: deps.onAuditFailure,
        },
        {
          toolName: input.toolName,
          args: input.args,
          principal: input.principal,
          caller: input.caller,
        },
      );
    },
    listTools(caller) {
      return registry.listForAudience(caller);
    },
    schemaFor(tool) {
      return tool.inputSchema;
    },
  };
}

// ── Argument validation ─────────────────────────────────────────────────────

/**
 * Validate arguments against a tool's declared shape.
 *
 * ⚠️ UNKNOWN KEYS ARE STRIPPED, NOT REJECTED. A client that sends an extra field is
 * not attacking; it is guessing. Stripping keeps the handler's input exactly the
 * declared shape, which is what the ownership and scope checks were written against.
 * A *missing required* field or a wrong type is still a hard error.
 */
export function validateArguments(
  tool: RegisteredTool,
  args: unknown,
): { ok: true; value: Record<string, unknown> } | { ok: false; message: string } {
  const shape = tool.inputSchema;
  const input = args === null || args === undefined ? {} : args;

  if (typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, message: "arguments must be an object" };
  }

  const schema = z.object(shape);
  const parsed = schema.safeParse(input);

  if (parsed.success) {
    return { ok: true, value: parsed.data as Record<string, unknown> };
  }

  // ⚠️ THE MESSAGE NAMES THE FIELD AND THE EXPECTED TYPE, NEVER THE VALUE. A value
  // could be a secret the caller put in the wrong field.
  const first = parsed.error.issues[0];
  const path = first?.path.join(".") || "(root)";
  return { ok: false, message: `${path}: ${first?.message ?? "invalid"}` };
}

// ── Defaults ────────────────────────────────────────────────────────────────

/**
 * Verify project ownership.
 *
 * ⚠️ THIS IS THE ONLY PLACE A PROJECT ID BECOMES TRUSTED. `getProject` filters on
 * `user_id`, so a project belonging to someone else comes back as `null` — the same
 * answer as a project that does not exist. That equivalence is the point.
 */
async function defaultAuthorizeProject(
  principal: McpPrincipal,
  projectId: string,
): Promise<boolean> {
  const result = await getProject(principal.userId, projectId);
  if (result.ok === false) return false;
  return result.data !== null;
}

function defaultAuditSink(): McpAuditSink {
  // ⚠️ Structured lines in production; an in-memory ring buffer when explicitly
  // requested for diagnostics. Never silent.
  if (process.env.MAVLY_MCP_AUDIT === "memory") return createMemoryAuditSink();
  return createLoggingAuditSink();
}

// ── Re-exports ──────────────────────────────────────────────────────────────

export { PROJECT_TOOL_DECLARATIONS, DOCUMENTATION_TOOL_DECLARATIONS, DEPLOYMENT_TOOL_DECLARATIONS };
export type { ToolDeclaration, RegisteredTool, ToolRegistry, ToolHandler, ToolResult };
