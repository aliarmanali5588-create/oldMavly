/**
 * ═══ MAVLY MCP — ERRORS ═════════════════════════════════════════════════════
 *
 * Structured MCP error responses.
 *
 * ⚠️ ERROR MESSAGES ARE SAFE BY CONSTRUCTION. They are built from a fixed catalogue
 * plus a redacted detail string. A raw provider error, a database message or a stack
 * trace never reaches a client, because those routinely contain connection strings,
 * table names and occasionally row data.
 */

export const MCP_ERROR_CODES = [
  "invalid_request",
  "unauthorized",
  "forbidden",
  "unknown_tool",
  "invalid_arguments",
  "not_found",
  "conflict",
  "rate_limited",
  "timeout",
  "output_too_large",
  "confirmation_required",
  "feature_disabled",
  "upstream_error",
  "internal_error",
] as const;

export type McpErrorCode = (typeof MCP_ERROR_CODES)[number];

export interface McpToolError {
  ok: false;
  code: McpErrorCode;
  message: string;
  /** Whether retrying the identical call could succeed. */
  retryable: boolean;
  /** Seconds to wait, when known. */
  retryAfterSeconds?: number;
  /**
   * Structured, server-built context for the caller.
   *
   * ⚠️ ONLY EVER BUILT FROM SERVER STATE. The one current use is a pending
   * confirmation's id and expiry, which the caller needs in order to retry. Nothing
   * client-supplied is echoed here, so it cannot become a reflection channel.
   */
  details?: Record<string, unknown>;
}

export function mcpError(
  code: McpErrorCode,
  message: string,
  retryable = false,
  retryAfterSeconds?: number,
  details?: Record<string, unknown>,
): McpToolError {
  return details
    ? { ok: false, code, message, retryable, retryAfterSeconds, details }
    : { ok: false, code, message, retryable, retryAfterSeconds };
}

export function isMcpToolError(value: unknown): value is McpToolError {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { ok?: unknown }).ok === false &&
    typeof (value as { code?: unknown }).code === "string"
  );
}

/** HTTP status for a transport-level failure. */
export function statusForCode(code: McpErrorCode): number {
  switch (code) {
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
    case "unknown_tool":
      return 404;
    case "invalid_request":
    case "invalid_arguments":
      return 400;
    case "conflict":
    case "confirmation_required":
      return 409;
    case "rate_limited":
      return 429;
    case "timeout":
      return 504;
    case "output_too_large":
      return 413;
    case "feature_disabled":
      return 503;
    case "upstream_error":
      return 502;
    case "internal_error":
      return 500;
  }
}

/**
 * The user-facing message for a code, when no specific detail is safe to add.
 *
 * ⚠️ THESE ARE DELIBERATELY VAGUE ABOUT CAUSE. "The project could not be read" is
 * correct whether the project is missing or belongs to someone else — telling a
 * caller which one it was is an enumeration oracle.
 */
export const SAFE_MESSAGES: Record<McpErrorCode, string> = {
  invalid_request: "The request was malformed.",
  unauthorized: "Authentication is required.",
  forbidden: "You do not have access to that resource.",
  unknown_tool: "No such tool.",
  invalid_arguments: "The tool arguments were invalid.",
  not_found: "The requested resource was not found.",
  conflict: "The request conflicted with the current state.",
  rate_limited: "Too many requests. Try again shortly.",
  timeout: "The operation took too long and was stopped.",
  output_too_large: "The result was too large to return.",
  confirmation_required: "This operation requires explicit confirmation.",
  feature_disabled: "This capability is not enabled.",
  upstream_error: "An upstream service failed.",
  internal_error: "Something went wrong.",
};
