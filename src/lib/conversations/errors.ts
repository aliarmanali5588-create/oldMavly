/**
 * Safe classification of conversation persistence failures.
 *
 * Raw PostgREST/Postgres text stays in server logs. The browser receives only a
 * stable public code and a localized-safe message; no SQL, table name, stack
 * trace or credential can cross this boundary.
 */

export type ConversationErrorCode =
  | "UNAVAILABLE"
  | "NOT_FOUND"
  | "MIGRATION_REQUIRED"
  | "AUTHENTICATION"
  | "FORBIDDEN"
  | "VALIDATION"
  | "CONFLICT"
  | "CONNECTIVITY"
  | "UNKNOWN";

export interface ConversationFailure {
  code: ConversationErrorCode;
  error: string;
  /** Server-log-only classification reason. Never returned to the browser. */
  reason: string;
  correlationId: string;
}

interface PostgrestLikeError {
  code?: string | null;
  message?: string | null;
  details?: string | null;
  hint?: string | null;
}

const PUBLIC_MESSAGES: Record<ConversationErrorCode, string> = {
  UNAVAILABLE: "Mavly's conversation storage is not configured. Please try again later.",
  NOT_FOUND: "This conversation could not be found.",
  MIGRATION_REQUIRED: "Conversation storage is not ready yet. Please contact support.",
  AUTHENTICATION: "Your session expired. Please sign in again.",
  FORBIDDEN: "You do not have access to this conversation.",
  VALIDATION: "That message could not be saved. Please check it and try again.",
  CONFLICT: "This message was already saved. Refresh to see the latest reply.",
  CONNECTIVITY: "Mavly could not reach the database. Your message was not lost; please retry.",
  UNKNOWN: "Could not save the conversation. Please try again.",
};

/**
 * Classification uses the SQLSTATE plus bounded internal message patterns.
 * Raw database text is never returned to the browser; it only selects a safe
 * internal reason that stays in server logs.
 */
export function classifyConversationError(
  error: PostgrestLikeError | null | undefined,
  correlationId: string,
  fallbackCode: ConversationErrorCode = "UNKNOWN",
): ConversationFailure {
  const code = (error?.code ?? "").toUpperCase();
  const reason = error?.message ?? "";

  let classified: ConversationErrorCode = fallbackCode;
  let category = "write_failed";

  // SQLSTATE 42703 (undefined_column) also covers invalid SQL such as an
  // alias-qualified UPDATE SET target: `column "c" of relation "conversations"
  // does not exist`. That is a query defect, not a missing migration. Match
  // that distinctive shape first; a plain `column "x" does not exist` remains
  // genuine schema drift and is still classified as MIGRATION_REQUIRED below.
  const invalidAliasAssignment =
    code === "42703" &&
    /column\s+"?\w+"?\s+of relation\s+"?[\w.]+"?\s+does not exist/i.test(reason);

  if (invalidAliasAssignment) {
    classified = "UNKNOWN";
    category = "database_query_error";
  } else if (code === "PGRST202" || code === "42883" || code === "42P01" || code === "42703" ||
      code === "PGRST204" || code === "PGRST205" || code === "PGRST301" || code === "PGRST302" ||
      /schema cache|could not find the function|relation .* does not exist|column .* does not exist|failed to create function/i.test(reason)) {
    classified = "MIGRATION_REQUIRED";
    category = "migration_required";
  } else if (code === "42702" || /column reference .* is ambiguous/i.test(reason)) {
    classified = "UNKNOWN";
    category = "ambiguous_column";
  } else if (code === "42501" || /permission denied|row-level security|RLS/i.test(reason)) {
    classified = "FORBIDDEN";
    category = "authorization_failed";
  } else if (/UNAUTHENTICATED|jwt|invalid claim/i.test(reason)) {
    classified = "AUTHENTICATION";
    category = "authentication_failed";
  } else if (code === "23514" || code === "23503" || code === "23505" || code === "22001" ||
      /INVALID_|FORBIDDEN|unique violation|foreign key violation|check violation/i.test(reason)) {
    classified = code === "23505" ? "CONFLICT" : "VALIDATION";
    category = "validation_failed";
  } else if (code === "PGRST000" || code === "08000" || code === "08003" || code === "08006" ||
      /fetch failed|network|timeout|connection/i.test(reason)) {
    classified = "CONNECTIVITY";
    category = "connectivity_failed";
  }

  return { code: classified, error: PUBLIC_MESSAGES[classified], reason: category, correlationId };
}

export function publicConversationMessage(code: ConversationErrorCode): string {
  return PUBLIC_MESSAGES[code];
}

/** One status map for every conversation route; never leaks the raw DB error. */
export function conversationHttpStatus(code: ConversationErrorCode): number {
  switch (code) {
    case "UNAVAILABLE":
    case "MIGRATION_REQUIRED":
    case "CONNECTIVITY":
      return 503;
    case "AUTHENTICATION":
      return 401;
    case "FORBIDDEN":
      return 403;
    case "VALIDATION":
      return 400;
    case "CONFLICT":
      return 409;
    case "NOT_FOUND":
      return 404;
    default:
      return 500;
  }
}


/** Narrows a store result failure even when `ok` is optional in the union. */
export function conversationFailure<T>(
  result: { ok?: boolean; error?: string; code?: ConversationErrorCode; data?: T },
): { error: string; code: ConversationErrorCode } {
  return {
    error: typeof result.error === "string" ? result.error : PUBLIC_MESSAGES.UNKNOWN,
    code: result.code ?? "UNKNOWN",
  };
}
