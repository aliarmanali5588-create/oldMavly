/**
 * ═══ PREVIEW ERROR CLASSIFICATION ═══════════════════════════════════════════
 *
 * One pure decision layer for provider/preview failures. A confirmed missing
 * sandbox is the ONLY condition that may invalidate a sandbox reference and
 * start one replacement. A gateway failure is uncertain: retry the same
 * endpoint first, because allocating on a 502/503/504 can create two sandboxes
 * for one project.
 *
 * No network call, no secret, no browser state: this module only interprets
 * status codes and provider error codes already observed at a real boundary.
 */

export type PreviewErrorClass =
  | "sandbox_not_found"
  | "gateway_transient"
  | "gateway_timeout"
  | "rate_limited"
  | "authentication"
  | "authorization"
  | "validation"
  | "unknown";

export interface PreviewErrorInput {
  /** HTTP status from the provider or preview gateway, when one was observed. */
  status?: number | null;
  /** Provider error code from the runtime adapter, when one was observed. */
  code?: string | null;
  /**
   * Structured provider error class name, when one was observed. E2B's SDK
   * exposes `SandboxNotRunningError` for the screenshot's 502-wrapped loss.
   */
  errorName?: string | null;
  /** Retry-After, in seconds, when the provider supplied it. */
  retryAfterSeconds?: number | null;
}

export interface PreviewErrorDecision {
  kind: PreviewErrorClass;
  /** Whether a stale sandbox reference may be invalidated. */
  invalidateReference: boolean;
  /** Whether one bounded recovery attempt may be started. */
  recover: boolean;
  /** Retry delay from an explicit provider signal, else null. No invented value. */
  retryAfterMs: number | null;
  /** Safe, provider-free explanation for internal diagnostics. */
  detail: string;
}

const PROVIDER_NOT_FOUND = new Set([
  "not_found",
  "sandbox_not_found",
  "runtime_sandbox_not_found",
  /** E2B SDK: proxy 502 whose body says "was not found" (killed/TTL). */
  "sandboxnotrunningerror",
  "sandbox_not_running",
]);
const PROVIDER_RATE_LIMITED = new Set(["rate_limited", "provider_rate_limited"]);
const PROVIDER_AUTH = new Set(["not_configured", "unauthorized", "authentication_failed"]);
const PROVIDER_FORBIDDEN = new Set(["forbidden", "permission_denied"]);

/** Classify one observed error. Never infers a status that was not observed. */
export function classifyPreviewError(input: PreviewErrorInput): PreviewErrorDecision {
  const status = typeof input.status === "number" && Number.isFinite(input.status)
    ? Math.trunc(input.status)
    : null;
  const code = typeof input.code === "string" ? input.code.trim().toLowerCase() : null;
  const errorName =
    typeof input.errorName === "string" ? input.errorName.trim().toLowerCase() : null;
  const retryAfter =
    typeof input.retryAfterSeconds === "number" &&
    Number.isFinite(input.retryAfterSeconds) &&
    input.retryAfterSeconds >= 0
      ? Math.min(300, Math.trunc(input.retryAfterSeconds)) * 1000
      : null;

  if (
    (code && PROVIDER_NOT_FOUND.has(code)) ||
    (errorName && PROVIDER_NOT_FOUND.has(errorName))
  ) {
    return {
      kind: "sandbox_not_found",
      invalidateReference: true,
      recover: true,
      retryAfterMs: null,
      detail: "The provider confirmed that the sandbox no longer exists.",
    };
  }
  if (status === 404) {
    return {
      kind: "sandbox_not_found",
      invalidateReference: true,
      recover: true,
      retryAfterMs: null,
      detail: "The preview endpoint returned 404.",
    };
  }
  if (status === 429 || (code && PROVIDER_RATE_LIMITED.has(code))) {
    return {
      kind: "rate_limited",
      invalidateReference: false,
      recover: false,
      retryAfterMs: retryAfter,
      detail: "The provider asked Mavly to slow down.",
    };
  }
  if (status === 504 || code === "timeout") {
    return {
      kind: "gateway_timeout",
      invalidateReference: false,
      recover: false,
      retryAfterMs: retryAfter,
      detail: "The operation outcome is uncertain; provider state must be checked first.",
    };
  }
  if (status === 502 || status === 503) {
    return {
      kind: "gateway_transient",
      invalidateReference: false,
      recover: false,
      retryAfterMs: retryAfter,
      detail: "The gateway is temporarily unavailable; retry the existing endpoint.",
    };
  }
  if (status === 401 || (code && PROVIDER_AUTH.has(code))) {
    return {
      kind: "authentication",
      invalidateReference: false,
      recover: false,
      retryAfterMs: null,
      detail: "The provider rejected Mavly's credentials.",
    };
  }
  if (status === 403 || (code && PROVIDER_FORBIDDEN.has(code))) {
    return {
      kind: "authorization",
      invalidateReference: false,
      recover: false,
      retryAfterMs: null,
      detail: "The provider refused access; ownership or permissions must be checked.",
    };
  }
  if (status === 400 || status === 422 || code === "invalid_input") {
    return {
      kind: "validation",
      invalidateReference: false,
      recover: false,
      retryAfterMs: null,
      detail: "The provider rejected the request as invalid.",
    };
  }
  return {
    kind: "unknown",
    invalidateReference: false,
    recover: false,
    retryAfterMs: retryAfter,
    detail: "The failure was not classified; no sandbox may be replaced on this evidence.",
  };
}
