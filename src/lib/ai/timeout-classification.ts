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

/** Whether an identical retry can help. It cannot for limits or cancellations. */
export function identicalRetryAllowed(failure: ProviderFailureClass): boolean {
  return failure === "provider_connection" || failure === "rate_limited";
}

/** Whether the caller must reduce scope instead of repeating the same request. */
export function requiresScopeReduction(failure: ProviderFailureClass): boolean {
  return (
    failure === "output_limit" ||
    failure === "provider_timeout_idle" ||
    failure === "provider_timeout_absolute" ||
    failure === "worker_deadline" ||
    failure === "malformed_response"
  );
}
