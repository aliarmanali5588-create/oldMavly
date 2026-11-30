/**
 * ═══ MCP CONFIRMATION PROVIDER ══════════════════════════════════════════════
 *
 * The adapter between the MCP executor's confirmation seam and Mavly's existing
 * owner-approval infrastructure (migration 98's `mcp_tool_confirmations`).
 *
 * ── WHY THIS IS A TWO-STEP FLOW ─────────────────────────────────────────────
 *
 * Approval is a HUMAN act, and it cannot happen inside a tool call: the agent is
 * the one holding the connection, and the human is not. So a mutating call has two
 * legs:
 *
 *   1. The agent calls the tool with no `confirmationId`. This records a PENDING
 *      confirmation bound to (actor, project, tool, argument hash, scope,
 *      environment) and returns its id. Nothing executes.
 *   2. The human approves it in Mavly. Then the agent retries the IDENTICAL call
 *      with `confirmationId` set. This atomically consumes the approval and runs.
 *
 * ── THE ARGUMENT HASH EXCLUDES `confirmationId` ─────────────────────────────
 *
 * ⚠️ THIS IS THE SUBTLE PART. The hash binds the approval to the operation. If it
 * included `confirmationId`, the hash at request time (no id) would never equal the
 * hash at consume time (with id), and every approval would be unusable. So the
 * hash is computed over the operation arguments with `confirmationId` removed —
 * the same function on both legs, so the two hashes are identical by construction.
 *
 * ── WHAT AN APPROVAL IS NOT ─────────────────────────────────────────────────
 *
 * It is not a credential. It does not authenticate anything. The executor has
 * already derived the principal from the verified session before this module is
 * reached, and the consume RPC re-checks ownership. An approval only answers: did
 * this human, just now, agree to this exact operation?
 */

import { hashArguments, type McpAuditSink } from "@/lib/mcp/audit";
import type { McpPrincipal } from "@/lib/mcp/auth";
import type { McpErrorCode } from "@/lib/mcp/errors";
import type { RegisteredTool } from "@/lib/mcp/tool-registry";
import type { PermissionScope } from "@/lib/mcp/tool-permissions";
import {
  consumeToolConfirmation,
  decideToolConfirmation,
  isConfirmationStoreFailure,
  requestToolConfirmation,
  type ConfirmationEnvironment,
  type ConfirmationStoreCode,
} from "./mcp-confirmation-store";

/** The argument field a client uses to present an approval. */
export const CONFIRMATION_FIELD = "confirmationId";

/**
 * The confirmation lifecycle events.
 *
 * ⚠️ THESE ARE SEPARATE FROM `mcp.tool.*`. A tool invocation record says whether a
 * call ran; these say whether a human was asked, and what they answered. Collapsing
 * them would make "the agent was blocked pending approval" indistinguishable from
 * "the agent was refused", which is exactly the distinction an incident review needs.
 */
export const CONFIRMATION_AUDIT_EVENTS = {
  requested: "mcp.confirmation.requested",
  approved: "mcp.confirmation.approved",
  rejected: "mcp.confirmation.rejected",
  expired: "mcp.confirmation.expired",
  replayed: "mcp.confirmation.replayed",
} as const;

export type ConfirmationAuditEvent =
  (typeof CONFIRMATION_AUDIT_EVENTS)[keyof typeof CONFIRMATION_AUDIT_EVENTS];

/**
 * A confirmation audit record.
 *
 * ⚠️ NO ARGUMENT VALUES. The hash identifies the operation; the arguments do not
 * belong in an audit log, because they can contain file contents and secret names.
 */
export interface ConfirmationAuditRecord {
  event: ConfirmationAuditEvent;
  at: string;
  /** Authenticated actor. Never a client-supplied id. */
  actorId: string;
  projectId: string;
  toolName: string;
  /** sha256 of the operation arguments, excluding `confirmationId`. */
  argumentsHash: string;
  /** The confirmation this event is about, when one exists. */
  confirmationId: string | null;
  /** The store code that produced the event, when it came from a failure. */
  reason: string | null;
}

/** Where confirmation audit records go. Same sink contract as tool invocations. */
export interface ConfirmationAuditSink {
  record(record: ConfirmationAuditRecord): void | Promise<void>;
}

/** Emit one confirmation audit record, never letting an audit failure change the outcome. */
async function emitConfirmationAudit(
  sink: ConfirmationAuditSink | undefined,
  record: ConfirmationAuditRecord,
): Promise<void> {
  if (!sink) return;
  try {
    await sink.record(record);
  } catch {
    // An audit sink outage must not turn a denial into an execution, or an
    // execution into a denial. The outcome is already decided; this is a record.
  }
}

/**
 * Map a store failure to the confirmation event it represents.
 *
 * ⚠️ `consumed` IS A REPLAY. The store's atomic claim already succeeded once; a
 * second consume of the same id is either a retry or an attacker replaying a
 * captured approval. Both are worth recording as the same event.
 */
function failureEvent(code: string): ConfirmationAuditEvent | null {
  switch (code) {
    case "denied":
      return CONFIRMATION_AUDIT_EVENTS.rejected;
    case "expired":
      return CONFIRMATION_AUDIT_EVENTS.expired;
    case "consumed":
      return CONFIRMATION_AUDIT_EVENTS.replayed;
    default:
      return null;
  }
}

/** The shape a confirmation id must have. Mirrors the store's own guard. */
const CONFIRMATION_ID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Default lifetime of a pending confirmation. */
export const DEFAULT_CONFIRMATION_TTL_MINUTES = 30;
export const MIN_CONFIRMATION_TTL_MINUTES = 1;
export const MAX_CONFIRMATION_TTL_MINUTES = 1_440;

/**
 * The operation arguments an approval is bound to.
 *
 * ⚠️ `confirmationId` IS REMOVED. See the module comment: including it would make
 * the request-time and consume-time hashes differ, and no approval could ever be
 * consumed.
 */
export function operationArguments(args: Record<string, unknown>): Record<string, unknown> {
  const { [CONFIRMATION_FIELD]: _ignored, ...rest } = args;
  return rest;
}

/** The canonical hash an approval is bound to. */
export function operationHash(args: Record<string, unknown>): string {
  return hashArguments(operationArguments(args));
}

/**
 * The environment an operation affects.
 *
 * Deploy tools act on production by definition in this phase; everything else is
 * a project-state change with no environment of its own. Kept explicit so a future
 * preview-deploy tool cannot silently inherit "production".
 */
export function confirmationEnvironment(tool: RegisteredTool): ConfirmationEnvironment {
  if (tool.productionAffecting) return "production";
  return "production";
}

/** A bounded, human-readable description of what approving will do. */
export function confirmationImpact(
  tool: RegisteredTool,
  projectId: string,
): Record<string, unknown> {
  return {
    tool: tool.name,
    scope: tool.scope,
    effect: tool.effect,
    productionAffecting: tool.productionAffecting,
    idempotent: tool.idempotent,
    projectId,
    summary: tool.confirmation.reason,
  };
}

// ── The decision the executor consumes ──────────────────────────────────────

/**
 * What the confirmation gate decided.
 *
 * ⚠️ NOT A BOOLEAN. A bare `false` cannot tell the agent that a confirmation is
 * pending and hand it the id it needs to retry with, which would make the flow
 * unusable in practice and push callers toward bypassing it.
 */
export type ConfirmationDecision =
  | { ok: true }
  | {
      ok: false;
      code: McpErrorCode;
      message: string;
      details?: Record<string, unknown>;
    };

/** Map the store's closed code set onto the MCP error catalogue. */
function toDecision(
  code: ConfirmationStoreCode,
  message: string,
  details?: Record<string, unknown>,
): ConfirmationDecision {
  switch (code) {
    case "migration_required":
    case "unavailable":
      return {
        ok: false,
        code: "feature_disabled",
        message:
          "MCP confirmations are not available in this deployment, so this operation cannot be approved. It was not performed.",
      };
    case "unauthorized":
      return { ok: false, code: "forbidden", message: "You do not have access to that project." };
    case "not_found":
      return {
        ok: false,
        code: "not_found",
        message: "No such confirmation exists for this project.",
      };
    case "expired":
      return {
        ok: false,
        code: "conflict",
        message: `${message} Request a fresh confirmation and retry.`,
      };
    case "denied":
      return { ok: false, code: "forbidden", message: `${message} The operation was not performed.` };
    case "consumed":
      return {
        ok: false,
        code: "conflict",
        message: `${message} An approval authorizes exactly one operation; request a fresh one.`,
      };
    case "mismatch":
      return {
        ok: false,
        code: "conflict",
        message: `${message} The operation was not performed.`,
      };
    case "validation":
      return { ok: false, code: "invalid_arguments", message };
    default:
      return {
        ok: false,
        code: "internal_error",
        message: "The confirmation could not be completed, so the operation was not performed.",
        details,
      };
  }
}

// ── Provider ────────────────────────────────────────────────────────────────

export interface ConfirmationProviderOptions {
  /** Injectable clock, for deterministic tests. */
  now?: () => number;
  /** Injectable TTL, in minutes. */
  ttlMinutes?: number;
  /** Injectable client, for tests. */
  client?: Parameters<typeof requestToolConfirmation>[1];
  /** Where confirmation lifecycle events are recorded. */
  audit?: ConfirmationAuditSink;
}

export interface ConfirmationRequestInput {
  tool: RegisteredTool;
  principal: McpPrincipal;
  projectId: string | null;
  /** The VALIDATED arguments, including `confirmationId` when present. */
  args: Record<string, unknown>;
}

/**
 * Build the confirmation provider the executor calls.
 *
 * ⚠️ FAILS CLOSED. Any store failure that is not a clean "approved and consumed"
 * returns a denial. There is no path where an error is read as permission.
 */
export function createConfirmationProvider(
  options: ConfirmationProviderOptions = {},
): (input: ConfirmationRequestInput) => Promise<ConfirmationDecision> {
  const now = options.now ?? Date.now;
  const ttlMinutes = clampTtl(options.ttlMinutes);
  const audit = options.audit;

  return async function confirm(input: ConfirmationRequestInput): Promise<ConfirmationDecision> {
    const { tool, principal, projectId, args } = input;

    // A confirmation is meaningless without a project: it is bound to one.
    if (!projectId) {
      return {
        ok: false,
        code: "forbidden",
        message: "This operation requires a project scope and cannot be confirmed.",
      };
    }

    const hash = operationHash(args);
    const presented = args[CONFIRMATION_FIELD];

    // ── Leg 2: an approval was presented. Consume it atomically. ────────────
    if (presented !== undefined && presented !== null) {
      // ⚠️ SHAPE IS CHECKED HERE, NOT ONLY IN THE SCHEMA. The tool schema declares
      // `.uuid()`, so the executor rejects a malformed id before this point; but the
      // provider is also called directly in tests and must not depend on a caller
      // having validated first.
      if (typeof presented !== "string" || !CONFIRMATION_ID_SHAPE.test(presented.trim())) {
        return {
          ok: false,
          code: "invalid_arguments",
          message: "Invalid arguments: confirmationId must be a confirmation id.",
        };
      }

      const consumed = await consumeToolConfirmation(
        {
          confirmationId: presented.trim(),
          projectId,
          toolName: tool.name,
          argumentsHash: hash,
        },
        options.client,
      );

      if (isConfirmationStoreFailure(consumed)) {
        // ⚠️ THE FAILURE IS AUDITED BEFORE IT IS RETURNED. A denied, expired or
        // replayed approval is the security-relevant event; if the sink is down the
        // call still denies, but a working sink must not miss it.
        const event = failureEvent(consumed.code);
        if (event) {
          await emitConfirmationAudit(audit, {
            event,
            at: new Date(now()).toISOString(),
            actorId: principal.userId,
            projectId,
            toolName: tool.name,
            argumentsHash: hash,
            confirmationId: presented.trim(),
            reason: consumed.code,
          });
        }
        return toDecision(consumed.code, consumed.error);
      }
      await emitConfirmationAudit(audit, {
        event: CONFIRMATION_AUDIT_EVENTS.approved,
        at: new Date(now()).toISOString(),
        actorId: principal.userId,
        projectId,
        toolName: tool.name,
        argumentsHash: hash,
        confirmationId: presented.trim(),
        reason: null,
      });
      return { ok: true };
    }

    // ── Leg 1: no approval presented. Record a pending request. ─────────────
    const expiresAt = new Date(now() + ttlMinutes * 60_000).toISOString();
    const requested = await requestToolConfirmation(
      {
        projectId,
        toolName: tool.name,
        argumentsHash: hash,
        scope: tool.scope as PermissionScope,
        environment: confirmationEnvironment(tool),
        impact: confirmationImpact(tool, projectId),
        expiresAt,
      },
      options.client,
    );

    if (isConfirmationStoreFailure(requested)) {
      return toDecision(requested.code, requested.error);
    }

    const row = requested.data;
    await emitConfirmationAudit(audit, {
      event: CONFIRMATION_AUDIT_EVENTS.requested,
      at: new Date(now()).toISOString(),
      actorId: principal.userId,
      projectId,
      toolName: tool.name,
      argumentsHash: hash,
      confirmationId: row.id,
      reason: null,
    });
    return {
      ok: false,
      code: "confirmation_required",
      message:
        `${tool.confirmation.reason} A confirmation request was created and is waiting for the ` +
        `project owner to approve it in Mavly. Approve it, then retry this exact call with ` +
        `confirmationId set to the id below. Nothing has been changed yet.`,
      details: {
        confirmationId: row.id,
        tool: row.tool_name,
        projectId: row.project_id,
        scope: row.scope,
        environment: row.environment,
        argumentsHash: row.arguments_hash,
        expiresAt: row.expires_at,
        status: row.status,
        approvalUrl: `/project/${encodeURIComponent(row.project_id)}?confirmation=${row.id}`,
      },
    };
  };
}

function clampTtl(raw: number | undefined): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_CONFIRMATION_TTL_MINUTES;
  return Math.max(
    MIN_CONFIRMATION_TTL_MINUTES,
    Math.min(MAX_CONFIRMATION_TTL_MINUTES, Math.floor(raw)),
  );
}

/**
 * Approve or deny a pending confirmation as the project owner.
 *
 * This is the human leg. It is called from Mavly's own authenticated surface, not
 * from the MCP transport: an agent must not be able to approve its own request.
 */
export async function decideConfirmation(
  confirmationId: string,
  approve: boolean,
  client?: Parameters<typeof decideToolConfirmation>[2],
): Promise<{ ok: true; status: string } | { ok: false; code: string; error: string }> {
  const decided = await decideToolConfirmation(confirmationId, approve, client);
  if (isConfirmationStoreFailure(decided)) {
    return { ok: false, code: decided.code, error: decided.error };
  }
  return { ok: true, status: decided.data.status };
}
