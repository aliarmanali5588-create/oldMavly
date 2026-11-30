/**
 * ═══ RUNTIME ERROR VOCABULARY ═══════════════════════════════════════════════
 *
 * The route layer maps these to stable JSON envelopes. Provider and database
 * messages are never returned verbatim; only a code, a bounded summary and an
 * HTTP status leave the server.
 */

export type RuntimeErrorCode =
  | "RUNTIME_DISABLED"
  | "MIGRATION_REQUIRED"
  | "RUNTIME_NOT_CONFIGURED"
  | "PROJECT_FORBIDDEN"
  | "RUNTIME_NOT_FOUND"
  | "RUNTIME_NOT_DEPLOYED"
  | "RUNTIME_MANIFEST_INVALID"
  | "RUNTIME_MANIFEST_UNSUPPORTED"
  | "RUNTIME_GENERATION_INCOMPLETE"
  | "RUNTIME_ENV_KEY_INVALID"
  | "RUNTIME_ENV_RESERVED"
  | "RUNTIME_ENV_VALUE_INVALID"
  | "RUNTIME_ENV_LIMIT"
  | "RUNTIME_ENCRYPTION_NOT_CONFIGURED"
  | "RUNTIME_CRON_INVALID"
  | "RUNTIME_CRON_LIMIT"
  | "RUNTIME_CRON_NOT_FOUND"
  | "RUNTIME_CRON_DISABLED"
  | "RUNTIME_CRON_SECRET_MISSING"
  | "RUNTIME_WEBHOOK_INVALID"
  | "RUNTIME_WEBHOOK_PATH_INVALID"
  | "RUNTIME_WEBHOOK_LIMIT"
  | "RUNTIME_WEBHOOK_NOT_FOUND"
  | "RUNTIME_WEBHOOK_SIGNATURE_INVALID"
  | "RUNTIME_WEBHOOK_REPLAY"
  | "RUNTIME_WEBHOOK_TOO_LARGE"
  | "RUNTIME_WEBHOOK_DISABLED"
  | "RUNTIME_DELIVERY_NOT_FOUND"
  | "RUNTIME_STOP_UNSUPPORTED"
  | "RUNTIME_DELETE_USE_PROJECT"
  | "RUNTIME_RATE_LIMITED"
  | "RUNTIME_PROVIDER_ERROR"
  | "RUNTIME_INTERNAL";

export class BackendRuntimeError extends Error {
  readonly code: RuntimeErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | null;

  constructor(
    code: RuntimeErrorCode,
    message: string,
    status = 400,
    details: Record<string, unknown> | null = null,
  ) {
    super(message);
    this.name = "BackendRuntimeError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

const RPC_STATUS: Record<string, { code: RuntimeErrorCode; status: number; message: string }> = {
  PROJECT_FORBIDDEN: {
    code: "PROJECT_FORBIDDEN",
    status: 403,
    message: "This project does not belong to the signed-in account.",
  },
  RUNTIME_NOT_FOUND: {
    code: "RUNTIME_NOT_FOUND",
    status: 404,
    message: "This project has no runtime yet. Deploy it first.",
  },
  RUNTIME_CRON_NOT_FOUND: {
    code: "RUNTIME_CRON_NOT_FOUND",
    status: 404,
    message: "That scheduled job does not exist.",
  },
  RUNTIME_CRON_DISABLED: {
    code: "RUNTIME_CRON_DISABLED",
    status: 409,
    message: "That scheduled job is disabled.",
  },
  RUNTIME_INVALID_STATUS: {
    code: "RUNTIME_INTERNAL",
    status: 500,
    message: "The runtime status projection was rejected.",
  },
  RUNTIME_INVALID_FRAMEWORK: {
    code: "RUNTIME_MANIFEST_UNSUPPORTED",
    status: 422,
    message: "That runtime framework is not supported.",
  },
  RUNTIME_INVALID_URL: {
    code: "RUNTIME_INTERNAL",
    status: 500,
    message: "The runtime URL was rejected.",
  },
  RUNTIME_ENV_KEY_INVALID: {
    code: "RUNTIME_ENV_KEY_INVALID",
    status: 400,
    message: "Environment variable names must be uppercase letters, digits and underscores, starting with a letter.",
  },
  RUNTIME_ENV_VALUE_INVALID: {
    code: "RUNTIME_ENV_VALUE_INVALID",
    status: 400,
    message: "That environment value is not valid.",
  },
  RUNTIME_ENV_VISIBILITY_INVALID: {
    code: "RUNTIME_ENV_VALUE_INVALID",
    status: 400,
    message: "Visibility must be plain or secret.",
  },
  RUNTIME_CRON_INVALID: {
    code: "RUNTIME_CRON_INVALID",
    status: 422,
    message: "The scheduled job declaration is invalid.",
  },
  RUNTIME_CRON_LIMIT: {
    code: "RUNTIME_CRON_LIMIT",
    status: 422,
    message: "This project has reached its scheduled-job limit.",
  },
  RUNTIME_CRON_INVALID_STATUS: {
    code: "RUNTIME_INTERNAL",
    status: 500,
    message: "The cron execution status was rejected.",
  },
  RUNTIME_WEBHOOK_PATH_INVALID: {
    code: "RUNTIME_WEBHOOK_PATH_INVALID",
    status: 422,
    message: "The webhook endpoint must be a safe local /api/... path.",
  },
  RUNTIME_WEBHOOK_SECRET_INVALID: {
    code: "RUNTIME_WEBHOOK_INVALID",
    status: 400,
    message: "The webhook secret is invalid.",
  },
  RUNTIME_WEBHOOK_LIMIT: {
    code: "RUNTIME_WEBHOOK_LIMIT",
    status: 422,
    message: "This project has reached its webhook limit.",
  },
  RUNTIME_DELIVERY_INVALID: {
    code: "RUNTIME_INTERNAL",
    status: 500,
    message: "The webhook delivery record was rejected.",
  },
  RUNTIME_SERVICE_ONLY: {
    code: "RUNTIME_INTERNAL",
    status: 500,
    message: "That runtime operation is restricted.",
  },
  RUNTIME_METADATA_TOO_LARGE: {
    code: "RUNTIME_INTERNAL",
    status: 500,
    message: "The runtime event metadata was too large.",
  },
};

/** Map a database RPC message to a safe, non-enumerating error. */
export function runtimeErrorFromRpc(message: string | null | undefined): BackendRuntimeError {
  const raw = (message ?? "").trim();
  const key = Object.keys(RPC_STATUS).find((candidate) => raw.includes(candidate));
  if (key) {
    const mapped = RPC_STATUS[key];
    return new BackendRuntimeError(mapped.code, mapped.message, mapped.status);
  }
  if (/does not exist|schema cache|relation .* does not exist|function .* does not exist/i.test(raw)) {
    return new BackendRuntimeError(
      "MIGRATION_REQUIRED",
      "The backend runtime schema is not installed. Apply migration 96 before enabling this feature.",
      503,
    );
  }
  return new BackendRuntimeError(
    "RUNTIME_INTERNAL",
    "The runtime operation could not be completed.",
    500,
  );
}
