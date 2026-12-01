/**
 * ═══ PROVIDER FAILURE TAXONOMY ══════════════════════════════════════════════
 *
 * "Timeout" was one bucket for four different failures. That hid why a run
 * spent twelve attempts: an idle stall, an absolute request cap, a worker
 * deadline and an output-limit truncation need different responses.
 *
 * This module is pure and does not change the provider contract. It derives a
 * precise class from the fields the transport and generation layers already
 * record (`errorCode`, `timeoutClassification`, `finishReason`, retry reason).
 * Existing broad codes remain intact; callers may use the precise class for
 * retry and reporting decisions.
 */

export type ProviderFailureClass =
  | "provider_timeout_idle"
  | "provider_timeout_absolute"
  | "provider_cancelled"
  | "worker_deadline"
  | "output_limit"
  | "malformed_response"
  | "provider_connection"
  | "provider_error"
  | "rate_limited"
  | "unknown";

export interface ProviderFailureSignals {
  errorCode?: string | null;
  timeoutClassification?: "idle" | "absolute" | "external" | null;
  finishReason?: string | null;
  retryReason?: string | null;
  message?: string | null;
}

export function classifyProviderFailureClass(signals: ProviderFailureSignals): ProviderFailureClass {
  const code = (signals.errorCode ?? "").toUpperCase();
  const timeout = signals.timeoutClassification ?? null;
  const finishReason = (signals.finishReason ?? "").toLowerCase();
  const message = signals.message ?? "";

  if (finishReason === "length" || code === "OUTPUT_LIMIT") return "output_limit";
  if (code === "EMPTY_COMPLETION" || code === "INVALID_REQUEST" || code === "GENERATION_MALFORMED") {
    return "malformed_response";
  }
  if (code === "RATE_LIMITED") return "rate_limited";
  if (code === "NETWORK" || /fetch failed|econnreset|econnrefused|socket hang up|network/i.test(message)) {
    return "provider_connection";
  }
  if (code === "TIMEOUT" || /timed? ?out/i.test(message)) {
    if (timeout === "idle") return "provider_timeout_idle";
    if (timeout === "absolute") return "provider_timeout_absolute";
    if (timeout === "external") return "provider_cancelled";
    return "provider_timeout_absolute";
  }
  if (signals.retryReason === "deadline" || /time budget|deadline/i.test(message)) {
    return "worker_deadline";
  }
  if (code) return "provider_error";
  return "unknown";
}

/**
 * ═══ RETRY CONTEXT ══════════════════════════════════════════════════════════
 *
 * A failure class alone cannot answer "may this be retried identically?". Two
 * facts live outside the class and both are already decided upstream:
 *
 *   · `retryable` — the provider adapter's own verdict (`chat-contract.ts`
 *     `classifyHttpFailure`). It is the ONLY thing that knows whether a 5xx was
 *     transient or an `AUTHENTICATION`/`CONTENT_FILTER` failure that will fail
 *     identically on retry.
 *   · `retryTimeoutAsIs` — the call class's explicit opt-in
 *     (`providerCallPolicyFor`). The manifest call allows one identical timeout
 *     retry; batch and repair do not.
 *
 * ⚠️ `provider_error` IS NOT ONE BEHAVIOR. `TRANSIENT` (HTTP 5xx/408) and
 * `AUTHENTICATION`/`CONTENT_FILTER` both classify as `provider_error`, and they
 * have opposite retryability. A context-free helper must answer "no" for the
 * class, which is why the adapter's verdict is part of the contract rather than
 * a detail the caller patches around.
 */
export interface RetryContext {
  /** The provider adapter's retryability verdict for this exact failure. */
  retryable: boolean;
  /** Whether this call class permits an identical retry of a timeout. */
  retryTimeoutAsIs: boolean;
}

/**
 * Whether an identical retry is permitted for this failure in this context.
 *
 * The answer is the conjunction of the adapter's verdict and the class rule, so
 * neither layer can independently override the other:
 *
 *   · a non-retryable failure is never retried, whatever its class;
 *   · `output_limit`, `malformed_response`, `worker_deadline` and cancellation
 *     are never repeated identically — they need less work or cannot succeed;
 *   · a timeout is repeated only when the call class opted in, and only for an
 *     idle stall: an absolute cap would repeat the same wall-clock window.
 */
export function identicalRetryAllowed(
  failure: ProviderFailureClass,
  context: RetryContext,
): boolean {
  if (!context.retryable) return false;
  if (requiresScopeReduction(failure)) return false;
  if (failure === "provider_cancelled") return false;
  if (failure === "provider_timeout_idle") return context.retryTimeoutAsIs;
  /**
   * `provider_timeout_absolute` never reaches here — it requires scope
   * reduction. Everything else (`provider_connection`, `rate_limited`,
   * `provider_error`, `unknown`) is decided by the adapter's verdict above.
   */
  return true;
}

/**
 * Whether the next recovery attempt needs a reduced scope.
 *
 * ⚠️ `provider_timeout_idle` IS DELIBERATELY ABSENT. An idle stall means the
 * provider stopped producing tokens, not that the request was too large, so the
 * existing policy answers it with an identical retry when the call class opts in
 * and with a scope reduction otherwise. Listing it here would make that opt-in
 * unreachable — the defect this module is being corrected for. An ABSOLUTE
 * timeout stays listed: that request genuinely exceeded its window and repeating
 * it reproduces the failure.
 */
export function requiresScopeReduction(failure: ProviderFailureClass): boolean {
  return (
    failure === "output_limit" ||
    failure === "provider_timeout_absolute" ||
    failure === "worker_deadline" ||
    failure === "malformed_response"
  );
}

