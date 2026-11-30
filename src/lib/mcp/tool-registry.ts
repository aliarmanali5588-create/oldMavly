/**
 * ═══ MAVLY MCP — TOOL REGISTRY ══════════════════════════════════════════════
 *
 * The single place a tool is declared, and the single place its permissions are
 * enforced.
 *
 * ── WHY A REGISTRY AND NOT PER-TOOL CHECKS ──────────────────────────────────
 *
 * If each tool handler checked its own permissions, the security posture would be
 * the union of every handler's diligence. Here the declaration is data, the check
 * runs once before any handler is called, and a tool that is not declared cannot be
 * invoked at all — there is no path from the transport to a handler that skips this
 * file.
 *
 * ⚠️ THE REGISTRY REFUSES TO REGISTER AN UNSAFE DECLARATION. A mutating tool that
 * claims not to need confirmation, or a tool with no declared scope, is a bug in the
 * declaration and is rejected at construction rather than at invocation time in
 * production.
 */

import type { ZodRawShape } from "zod";

import {
  audienceAllows,
  requiresConfirmation,
  scopeCovers,
  type ConfirmationPolicy,
  type McpAudience,
  type PermissionScope,
} from "./tool-permissions";

// ── Types ───────────────────────────────────────────────────────────────────

/** What the tool does to state. */
export type ToolEffect = "read-only" | "mutating";

/** Usage category, for accounting and observability. */
export type ToolUsageCategory =
  | "project-read"
  | "project-write"
  | "runtime-read"
  | "runtime-write"
  | "deployment-read"
  | "deployment-write"
  | "documentation"
  | "none";

/** The audit event type recorded for an invocation. */
export type ToolAuditEvent =
  | "mcp.tool.read"
  | "mcp.tool.write"
  | "mcp.tool.deploy"
  | "mcp.tool.destructive"
  | "mcp.tool.denied"
  | "mcp.tool.failed";

export interface ToolDeclaration {
  /** Stable, namespaced tool name, e.g. `mavly_get_project`. */
  name: string;
  /** Shown to MCP clients. Must be specific enough to choose between tools. */
  description: string;
  /** Zod shape for input validation. */
  inputSchema: ZodRawShape;
  /** Minimum permission required. */
  scope: PermissionScope;
  /** Read-only or mutating. */
  effect: ToolEffect;
  /** Who may call it. */
  audience: McpAudience;
  /** Whether it affects a production environment. */
  productionAffecting: boolean;
  /** Whether repeating an identical call is safe. */
  idempotent: boolean;
  usageCategory: ToolUsageCategory;
  auditEvent: ToolAuditEvent;
  /** True when the tool operates on a specific project and must be scoped to it. */
  projectScoped: boolean;
}

export interface RegisteredTool extends ToolDeclaration {
  confirmation: ConfirmationPolicy;
}

// ── Registry ────────────────────────────────────────────────────────────────

export class ToolDeclarationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolDeclarationError";
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  /**
   * Register one tool.
   *
   * ⚠️ VALIDATION IS NOT OPTIONAL. Each check below corresponds to a way a tool
   * declaration could quietly weaken the surface.
   */
  register(declaration: ToolDeclaration): void {
    if (!/^mavly_[a-z0-9_]+$/.test(declaration.name)) {
      throw new ToolDeclarationError(
        `Tool name "${declaration.name}" must be namespaced as mavly_<snake_case>.`,
      );
    }
    if (this.tools.has(declaration.name)) {
      throw new ToolDeclarationError(`Tool "${declaration.name}" is already registered.`);
    }
    if (declaration.description.trim().length < 20) {
      throw new ToolDeclarationError(
        `Tool "${declaration.name}" needs a description a caller can choose from.`,
      );
    }

    const confirmation = requiresConfirmation({
      mutating: declaration.effect === "mutating",
      scope: declaration.scope,
      productionAffecting: declaration.productionAffecting,
    });

    // ⚠️ A mutating tool may not opt out of confirmation. Reaching this branch means
    // a declaration tried to make a state change silent.
    if (declaration.effect === "mutating" && !confirmation.required) {
      throw new ToolDeclarationError(
        `Mutating tool "${declaration.name}" must require confirmation.`,
      );
    }
    // ⚠️ A read-only tool must not claim a write scope; that would let a read token
    // be issued for something that mutates.
    if (declaration.effect === "read-only" && declaration.scope !== "read") {
      throw new ToolDeclarationError(
        `Read-only tool "${declaration.name}" must declare the read scope, not ${declaration.scope}.`,
      );
    }
    // ⚠️ AND THE CONVERSE: a mutating tool must not declare the read scope. Without
    // this, a mutating tool would be invocable by a read-only token, which is the
    // exact escalation the scope model exists to prevent.
    if (declaration.effect === "mutating" && declaration.scope === "read") {
      throw new ToolDeclarationError(
        `Mutating tool "${declaration.name}" must declare at least the write scope, not read.`,
      );
    }
    if (declaration.productionAffecting && declaration.scope === "read") {
      throw new ToolDeclarationError(
        `Tool "${declaration.name}" affects production and cannot be read-scoped.`,
      );
    }

    this.tools.set(declaration.name, { ...declaration, confirmation });
  }

  registerAll(declarations: readonly ToolDeclaration[]): void {
    for (const declaration of declarations) this.register(declaration);
  }

  get(name: string): RegisteredTool | null {
    return this.tools.get(name) ?? null;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): RegisteredTool[] {
    return [...this.tools.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Tools a given caller may see. Hiding is not authorization, but it avoids noise. */
  listForAudience(caller: "internal" | "external"): RegisteredTool[] {
    return this.list().filter((tool) => audienceAllows(tool.audience, caller));
  }
}

// ── Authorization ───────────────────────────────────────────────────────────

export type ToolDenialCode =
  | "unknown_tool"
  | "audience_denied"
  | "scope_denied"
  | "mutations_disabled"
  | "production_disabled"
  | "project_scope_required";

export interface ToolDenial {
  ok: false;
  code: ToolDenialCode;
  message: string;
}

export type ToolAuthorization = { ok: true; tool: RegisteredTool } | ToolDenial;

export interface AuthorizationInput {
  toolName: string;
  /** Scopes the principal actually holds. */
  heldScopes: readonly PermissionScope[];
  caller: "internal" | "external";
  /** Whether the deployment permits mutations at all. */
  allowMutations: boolean;
  /** Whether the deployment permits production-affecting operations. */
  allowProductionOperations: boolean;
}

/**
 * The single authorization gate.
 *
 * ⚠️ ORDER MATTERS FOR THE MESSAGE, NOT FOR THE OUTCOME. Every branch denies; the
 * order only decides which honest reason the caller is told.
 */
export function authorizeToolCall(
  registry: ToolRegistry,
  input: AuthorizationInput,
): ToolAuthorization {
  const tool = registry.get(input.toolName);
  if (!tool) {
    return { ok: false, code: "unknown_tool", message: `No tool named "${input.toolName}".` };
  }

  if (!audienceAllows(tool.audience, input.caller)) {
    return {
      ok: false,
      code: "audience_denied",
      message: `"${tool.name}" is not available to ${input.caller} clients.`,
    };
  }

  // Deployment-level switches, checked before the principal's own scopes so the
  // message reflects the actual blocker.
  if (tool.effect === "mutating" && !input.allowMutations) {
    return {
      ok: false,
      code: "mutations_disabled",
      message: "This deployment allows read-only MCP tools. Set MAVLY_MCP_ALLOW_MUTATIONS=1 to permit changes.",
    };
  }
  if (tool.productionAffecting && !input.allowProductionOperations) {
    return {
      ok: false,
      code: "production_disabled",
      message: "Production operations are not enabled for MCP. Set MAVLY_MCP_ALLOW_PRODUCTION=1 to permit them.",
    };
  }

  // ⚠️ THE SCOPE CHECK. A principal holding `read` cannot reach a `write` tool even
  // if it knows the name and the arguments.
  const covered = input.heldScopes.some((scope) => scopeCovers(scope, tool.scope));
  if (!covered) {
    return {
      ok: false,
      code: "scope_denied",
      message: `"${tool.name}" requires the ${tool.scope} scope.`,
    };
  }

  return { ok: true, tool };
}

// ── Default registry ────────────────────────────────────────────────────────

/**
 * Build the registry from the tool declarations.
 *
 * Kept as a function rather than a module-level singleton so tests can build an
 * isolated registry and a future caller can register a subset.
 */
export function buildToolRegistry(declarations: readonly ToolDeclaration[]): ToolRegistry {
  const registry = new ToolRegistry();
  registry.registerAll(declarations);
  return registry;
}
