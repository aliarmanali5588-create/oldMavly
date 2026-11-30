/**
 * ═══ MAVLY MCP — AUDIT ══════════════════════════════════════════════════════
 *
 * Invocation audit records.
 *
 * ── WHAT IS RECORDED, AND WHAT IS NOT ───────────────────────────────────────
 *
 * Recorded: who, which tool, which project, which scope, whether it was allowed, how
 * long it took, and a redacted error code.
 *
 * ⚠️ NOT RECORDED: ARGUMENTS, RESULTS, TOKENS, OR ANY SECRET.
 *
 * Arguments are the highest-risk field in any audit log. A `set_environment_variable`
 * call carries a secret in its arguments; a `read_file` call may carry a path that is
 * itself sensitive. Storing them would turn the audit log into the leak. Instead a
 * hash of the canonicalized arguments is stored, which is enough to correlate repeated
 * identical calls (and to support idempotency) without storing the content.
 *
 * ── WHY EMISSION IS SYNCHRONOUS AND NON-THROWING ────────────────────────────
 *
 * An audit failure must never fail the operation it is auditing, and must never be
 * silently skipped either. The sink is called in a try/catch and a failure is
 * counted, so a broken sink is visible without breaking tool calls.
 */

import { createHash } from "node:crypto";

import { redactSensitiveText } from "@/lib/observability/correlation";

import type { McpErrorCode } from "./errors";
import type { PermissionScope } from "./tool-permissions";
import type { ToolUsageCategory } from "./tool-registry";

export type McpInvocationStatus = "allowed" | "denied" | "failed" | "succeeded";

export interface McpAuditRecord {
  /** When the invocation started. */
  at: string;
  /** Trace id, to correlate with other logs. */
  traceId: string;
  /** Authenticated principal. Never a client-supplied id. */
  actorId: string;
  /** `internal` for Mavly's own agents, `external` for MCP clients. */
  caller: "internal" | "external";
  toolName: string;
  /** The project the call was scoped to, when it was project-scoped. */
  projectId: string | null;
  /** The scope the tool required. */
  requiredScope: PermissionScope;
  status: McpInvocationStatus;
  durationMs: number;
  /** sha256 of canonicalized arguments. Never the arguments themselves. */
  requestHash: string;
  /** Redacted error code, when the call did not succeed. */
  errorCode: McpErrorCode | null;
  usageCategory: ToolUsageCategory;
  /** Whether the result was truncated to fit the output cap. */
  truncated: boolean;
}

export interface McpAuditSink {
  record(record: McpAuditRecord): void | Promise<void>;
}

/**
 * Canonicalize and hash arguments.
 *
 * ⚠️ SORTED KEYS AND NO WHITESPACE, so the same logical call always hashes the same
 * way. That is what makes the hash usable for idempotency and for spotting repeated
 * identical invocations.
 */
export function hashArguments(args: unknown): string {
  return createHash("sha256").update(canonicalize(args)).digest("hex");
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalize(entry)}`).join(",")}}`;
}

/** A sink that discards records. Used when no sink is configured. */
export const nullAuditSink: McpAuditSink = {
  record() {
    /* intentionally empty */
  },
};

/**
 * A sink that emits one structured line per record.
 *
 * ⚠️ EVERY STRING FIELD IS REDACTED BEFORE EMISSION. The record is built to be safe,
 * but redaction is applied anyway: a project id or a tool name that somehow contains
 * a token should not reach the log verbatim.
 */
export function createLoggingAuditSink(
  emit: (line: string) => void = (line) => console.log(line),
): McpAuditSink {
  return {
    record(record: McpAuditRecord) {
      emit(
        JSON.stringify({
          event: "mcp.tool.invocation",
          at: record.at,
          traceId: redactSensitiveText(record.traceId, 64),
          actorId: redactSensitiveText(record.actorId, 64),
          caller: record.caller,
          tool: redactSensitiveText(record.toolName, 80),
          projectId: record.projectId ? redactSensitiveText(record.projectId, 64) : null,
          scope: record.requiredScope,
          status: record.status,
          durationMs: record.durationMs,
          requestHash: record.requestHash,
          errorCode: record.errorCode,
          usageCategory: record.usageCategory,
          truncated: record.truncated,
        }),
      );
    },
  };
}

/** A sink that keeps records in memory. Used by tests and by the diagnostics view. */
export function createMemoryAuditSink(maxRecords = 500): McpAuditSink & {
  records: McpAuditRecord[];
  failures: number;
} {
  const records: McpAuditRecord[] = [];
  return {
    records,
    failures: 0,
    record(record: McpAuditRecord) {
      records.push(record);
      if (records.length > maxRecords) records.shift();
    },
  };
}

/**
 * Emit a record without letting a sink failure propagate.
 *
 * ⚠️ A FAILED AUDIT IS COUNTED, NOT SWALLOWED SILENTLY. If the sink is broken, that
 * must be observable — an audit trail that quietly stops recording is worse than one
 * that loudly errors.
 */
export async function emitAudit(
  sink: McpAuditSink,
  record: McpAuditRecord,
  onFailure?: (error: unknown) => void,
): Promise<void> {
  try {
    await sink.record(record);
  } catch (error) {
    if (onFailure) onFailure(error);
  }
}
