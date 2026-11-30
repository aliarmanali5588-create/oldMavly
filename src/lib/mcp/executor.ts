/**
 * ═══ MAVLY MCP — INVOCATION EXECUTOR ════════════════════════════════════════
 *
 * The one path from a tool call to a tool handler.
 *
 * ── THE ORDER, AND WHY IT IS THIS ORDER ─────────────────────────────────────
 *
 *   1. RATE LIMIT      — cheapest rejection, before any work.
 *   2. LOOKUP + AUTHZ  — registry lookup, audience, deployment flags, scope.
 *   3. VALIDATE        — schema validation against the declared shape.
 *   4. PROJECT SCOPE   — ownership, verified against the database, not the argument.
 *   5. CONFIRMATION    — refuse mutating calls that have not been approved.
 *   6. EXECUTE         — with a timeout and an abort signal.
 *   7. BOUND + REDACT  — cap the output, strip secrets.
 *   8. AUDIT           — record the outcome either way.
 *
 * ⚠️ AUTHORIZATION BEFORE VALIDATION. Validating first would let an unauthorized
 * caller probe the schema by observing which arguments produce a validation error
 * rather than a permission error.
 *
 * ⚠️ PROJECT SCOPE IS CHECKED AGAINST THE DATABASE. A project id in the arguments is
 * a claim. `authorizeProject` is the only thing that turns it into a fact.
 */

import { newTraceId } from "@/lib/observability/correlation";

import { redactDeep } from "./redaction";

import {
  emitAudit,
  hashArguments,
  nullAuditSink,
  type McpAuditRecord,
  type McpAuditSink,
} from "./audit";
import { mcpError, type McpErrorCode, type McpToolError } from "./errors";
import type { ConfirmationDecision } from "@/lib/orchestration/mcp-confirmation";
import type { McpRateLimiter } from "./rate-limit";
import type { McpPrincipal } from "./auth";
import {
  authorizeToolCall,
  type RegisteredTool,
  type ToolRegistry,
} from "./tool-registry";

// ── Handler contract ────────────────────────────────────────────────────────

export interface ToolExecutionContext {
  principal: McpPrincipal;
  caller: "internal" | "external";
  traceId: string;
  /** Aborted when the invocation times out. */
  signal: AbortSignal;
  /** The verified project id, when the tool is project-scoped. */
  projectId: string | null;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  context: ToolExecutionContext,
) => Promise<unknown>;

export interface ToolImplementation {
  name: string;
  handler: ToolHandler;
}

// ── Result ──────────────────────────────────────────────────────────────────

export interface ToolSuccess {
  ok: true;
  data: unknown;
  /** Whether the payload was cut to fit the output cap. */
  truncated: boolean;
  durationMs: number;
}

export type ToolResult = ToolSuccess | McpToolError;

// ── Executor ────────────────────────────────────────────────────────────────

export interface ExecutorDependencies {
  registry: ToolRegistry;
  implementations: Map<string, ToolHandler>;
  audit: McpAuditSink;
  rateLimiter: McpRateLimiter;
  /**
   * Verifies project ownership.
   *
   * ⚠️ RETURNS A BOOLEAN, NOT AN ERROR, so this module cannot accidentally leak
   * whether a project exists but belongs to someone else.
   */
  authorizeProject: (principal: McpPrincipal, projectId: string) => Promise<boolean>;
  /** Validates arguments against a tool's declared shape. */
  validate: (
    tool: RegisteredTool,
    args: unknown,
  ) => { ok: true; value: Record<string, unknown> } | { ok: false; message: string };
  /**
   * Confirmation gate for mutating tools.
   *
   * ⚠️ DEFAULT DENIES. When no confirmation provider is wired, a mutating tool is
   * refused rather than run unapproved.
   *
   * ⚠️ RETURNS A DECISION, NOT A BOOLEAN. A bare `false` cannot tell the caller that
   * a confirmation is pending or hand back the id needed to retry with, which would
   * make the flow unusable and push callers toward bypassing it. `args` is the
   * VALIDATED argument set, because the approval is bound to a hash of it.
   */
  confirm?: (input: {
    tool: RegisteredTool;
    principal: McpPrincipal;
    projectId: string | null;
    args: Record<string, unknown>;
  }) => Promise<ConfirmationDecision>;
  limits: {
    rateLimitPerWindow: number;
    rateLimitWindowSeconds: number;
    toolTimeoutMs: number;
    maxOutputBytes: number;
    allowMutations: boolean;
    allowProductionOperations: boolean;
  };
  onAuditFailure?: (error: unknown) => void;
}

export interface ExecuteInput {
  toolName: string;
  args: unknown;
  principal: McpPrincipal;
  caller: "internal" | "external";
}

/**
 * Execute one tool call.
 *
 * ⚠️ THIS FUNCTION NEVER THROWS. Every failure path returns a structured error, so a
 * transport cannot be crashed by a tool.
 */
export async function executeToolCall(
  deps: ExecutorDependencies,
  input: ExecuteInput,
): Promise<ToolResult> {
  const startedAt = Date.now();
  const traceId = newTraceId();
  const at = new Date(startedAt).toISOString();

  // ── 1. Rate limit ────────────────────────────────────────────────────────
  const limit = deps.rateLimiter.consume({
    principalId: input.principal.userId,
    toolName: input.toolName,
    limit: deps.limits.rateLimitPerWindow,
    windowSeconds: deps.limits.rateLimitWindowSeconds,
  });
  if (limit.ok === false) {
    await audit(deps, {
      at,
      traceId,
      actorId: input.principal.userId,
      caller: input.caller,
      toolName: input.toolName,
      projectId: null,
      requiredScope: "read",
      status: "denied",
      durationMs: Date.now() - startedAt,
      requestHash: hashArguments(input.args),
      errorCode: "rate_limited",
      usageCategory: "none",
      truncated: false,
    });
    return mcpError(
      "rate_limited",
      "Too many requests for this tool. Try again shortly.",
      true,
      limit.retryAfterSeconds,
    );
  }

  // ── 2. Authorization ─────────────────────────────────────────────────────
  const authorization = authorizeToolCall(deps.registry, {
    toolName: input.toolName,
    heldScopes: input.principal.scopes,
    caller: input.caller,
    allowMutations: deps.limits.allowMutations,
    allowProductionOperations: deps.limits.allowProductionOperations,
  });

  if (authorization.ok === false) {
    const code = denialToErrorCode(authorization.code);
    await audit(deps, {
      at,
      traceId,
      actorId: input.principal.userId,
      caller: input.caller,
      toolName: input.toolName,
      projectId: null,
      requiredScope: "read",
      status: "denied",
      durationMs: Date.now() - startedAt,
      requestHash: hashArguments(input.args),
      errorCode: code,
      usageCategory: "none",
      truncated: false,
    });
    return mcpError(code, authorization.message);
  }

  const tool = authorization.tool;

  // ── 3. Validation ────────────────────────────────────────────────────────
  const validated = deps.validate(tool, input.args);
  if (validated.ok === false) {
    await audit(deps, {
      at,
      traceId,
      actorId: input.principal.userId,
      caller: input.caller,
      toolName: tool.name,
      projectId: null,
      requiredScope: tool.scope,
      status: "failed",
      durationMs: Date.now() - startedAt,
      requestHash: hashArguments(input.args),
      errorCode: "invalid_arguments",
      usageCategory: tool.usageCategory,
      truncated: false,
    });
    // ⚠️ The validation message names the field, never the value: a value could be a
    // secret the caller mistyped into the wrong field.
    return mcpError("invalid_arguments", `Invalid arguments: ${validated.message}`);
  }

  const args = validated.value;

  // ── 4. Project scope ─────────────────────────────────────────────────────
  let projectId: string | null = null;
  if (tool.projectScoped) {
    const claimed = args.projectId;
    if (typeof claimed !== "string" || claimed.trim() === "") {
      return mcpError("invalid_arguments", "Invalid arguments: projectId is required.");
    }
    const owned = await deps.authorizeProject(input.principal, claimed);
    if (!owned) {
      await audit(deps, {
        at,
        traceId,
        actorId: input.principal.userId,
        caller: input.caller,
        toolName: tool.name,
        projectId: claimed,
        requiredScope: tool.scope,
        status: "denied",
        durationMs: Date.now() - startedAt,
        requestHash: hashArguments(input.args),
        errorCode: "forbidden",
        usageCategory: tool.usageCategory,
        truncated: false,
      });
      // ⚠️ "Not found" and "not yours" produce the SAME response. Distinguishing them
      // would let a caller enumerate other users' project ids.
      return mcpError("forbidden", "You do not have access to that project.");
    }
    projectId = claimed;
  }

  // ── 5. Confirmation ──────────────────────────────────────────────────────
  //
  // ⚠️ THE APPROVAL IS BOUND TO THE VALIDATED ARGUMENTS, not to the raw ones. The
  // validated set is what the handler will actually run with, so binding the
  // approval to anything else would let a stripped or coerced field change after
  // the human approved it.
  if (tool.confirmation.required) {
    /**
     * ⚠️ A THROWING PROVIDER IS A DENIAL, NOT A CRASH. The confirmation store is a
     * network dependency; an outage must refuse the operation, never propagate out of
     * this function and never be read as permission.
     */
    let decision: ConfirmationDecision;
    try {
      decision = deps.confirm
        ? await deps.confirm({
            tool,
            principal: input.principal,
            projectId,
            args,
          })
        : {
            ok: false,
            code: "confirmation_required",
            message: `${tool.confirmation.reason} Approve this operation in Mavly and retry.`,
          };
    } catch {
      decision = {
        ok: false,
        code: "internal_error",
        message:
          "The confirmation could not be completed, so the operation was not performed.",
      };
    }

    if (decision.ok === false) {
      await audit(deps, {
        at,
        traceId,
        actorId: input.principal.userId,
        caller: input.caller,
        toolName: tool.name,
        projectId,
        requiredScope: tool.scope,
        status: "denied",
        durationMs: Date.now() - startedAt,
        requestHash: hashArguments(input.args),
        errorCode: decision.code,
        usageCategory: tool.usageCategory,
        truncated: false,
      });
      // ⚠️ The decision's details are attached so a pending confirmation can hand
      // back its id. They are built from server state, never from client input.
      return decision.details
        ? { ...mcpError(decision.code, decision.message), details: decision.details }
        : mcpError(decision.code, decision.message);
    }
  }

  // ── 6. Execute ───────────────────────────────────────────────────────────
  const handler = deps.implementations.get(tool.name);
  if (!handler) {
    // A declared tool with no implementation is a wiring bug, not a client error.
    await audit(deps, {
      at,
      traceId,
      actorId: input.principal.userId,
      caller: input.caller,
      toolName: tool.name,
      projectId,
      requiredScope: tool.scope,
      status: "failed",
      durationMs: Date.now() - startedAt,
      requestHash: hashArguments(input.args),
      errorCode: "internal_error",
      usageCategory: tool.usageCategory,
      truncated: false,
    });
    return mcpError("internal_error", "That tool is not available.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.limits.toolTimeoutMs);

  let raw: unknown;
  try {
    raw = await Promise.race([
      handler(args, {
        principal: input.principal,
        caller: input.caller,
        traceId,
        signal: controller.signal,
        projectId,
      }),
      new Promise((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => {
          reject(new Error("__timeout__"));
        });
      }),
    ]);
  } catch (error) {
    clearTimeout(timer);
    const timedOut = error instanceof Error && error.message === "__timeout__";
    await audit(deps, {
      at,
      traceId,
      actorId: input.principal.userId,
      caller: input.caller,
      toolName: tool.name,
      projectId,
      requiredScope: tool.scope,
      status: "failed",
      durationMs: Date.now() - startedAt,
      requestHash: hashArguments(input.args),
      errorCode: timedOut ? "timeout" : "internal_error",
      usageCategory: tool.usageCategory,
      truncated: false,
    });
    return timedOut
      ? mcpError("timeout", "The operation took too long and was stopped.", true)
      : mcpError("internal_error", "The tool failed. The failure was recorded.");
  } finally {
    clearTimeout(timer);
  }

  // ── 7. Bound and redact ──────────────────────────────────────────────────
  const bounded = boundAndRedact(raw, deps.limits.maxOutputBytes);

  // ── 8. Audit ─────────────────────────────────────────────────────────────
  await audit(deps, {
    at,
    traceId,
    actorId: input.principal.userId,
    caller: input.caller,
    toolName: tool.name,
    projectId,
    requiredScope: tool.scope,
    status: "succeeded",
    durationMs: Date.now() - startedAt,
    requestHash: hashArguments(input.args),
    errorCode: null,
    usageCategory: tool.usageCategory,
    truncated: bounded.truncated,
  });

  return {
    ok: true,
    data: bounded.value,
    truncated: bounded.truncated,
    durationMs: Date.now() - startedAt,
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function denialToErrorCode(code: string): McpErrorCode {
  switch (code) {
    case "unknown_tool":
      return "unknown_tool";
    case "audience_denied":
    case "scope_denied":
    case "project_scope_required":
      return "forbidden";
    case "mutations_disabled":
    case "production_disabled":
      return "feature_disabled";
    default:
      return "forbidden";
  }
}

async function audit(deps: ExecutorDependencies, record: McpAuditRecord): Promise<void> {
  await emitAudit(deps.audit ?? nullAuditSink, record, deps.onAuditFailure);
}

/**
 * Cap the output and strip secrets.
 *
 * ⚠️ REDACTION WALKS THE STRUCTURE, NOT THE SERIALIZED STRING. That catches a secret
 * in a nested value or an array, and it leaves URLs intact — which matters because a
 * documentation result's canonical URL is the citation.
 *
 * ⚠️ WHEN THE CAP IS HIT, THE RESULT IS REPLACED, NOT TRUNCATED MID-JSON. A truncated
 * JSON document is unparseable, which turns a size problem into a client crash.
 */
export function boundAndRedact(
  value: unknown,
  maxBytes: number,
): { value: unknown; truncated: boolean } {
  const redacted = redactDeep(value);

  let serialized: string;
  try {
    serialized = JSON.stringify(redacted) ?? "null";
  } catch {
    return { value: { error: "The result could not be serialized." }, truncated: false };
  }

  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
    return { value: redacted, truncated: false };
  }

  return {
    value: {
      truncated: true,
      message: `The result exceeded ${maxBytes} bytes and was not returned. Narrow the request (fewer items, a shorter range) and retry.`,
      bytes: Buffer.byteLength(serialized, "utf8"),
    },
    truncated: true,
  };
}
