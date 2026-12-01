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
  /**
   * The adapter's retryability verdict, when the caller has it.
   *
   * ⚠️ IT DISAMBIGUATES A LOCALLY REFUSED TIMEOUT. Every provider TIMEOUT is
   * `retryable: true` (idle or absolute). `deadlineFailure` — the run refusing to
   * start an attempt it cannot finish — is a `TIMEOUT` with `retryable: false`
   * that never reached the provider. Without this field that refusal is
   * indistinguishable from an absolute provider cap, and the recovery loop
   * answers it by splitting the batch, which cannot help: the budget is gone.
   */
  retryable?: boolean | null;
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
    /**
     * ⚠️ A TIMEOUT THE ADAPTER MARKED NON-RETRYABLE NEVER REACHED THE PROVIDER.
     * `deadlineFailure` is exactly that: the run's own budget refused to start
     * the attempt. It is not a provider cap, so it must not be classified as one
     * — the recovery loop would answer it by splitting the batch, which cannot
     * buy back a budget that is already spent.
     */
    if (signals.retryable === false) return "worker_deadline";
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


/**
 * ═══ ONE RECOVERY POLICY ════════════════════════════════════════════════════
 *
 * `identicalRetryAllowed` answers ONE question: may this exact request be sent
 * again? The generation loop asks a second, different question right after it:
 * what should the next attempt change? Those answers were written in two places
 * — this module and a local `reducible = OUTPUT_LIMIT || TIMEOUT` in `agent.ts` —
 * so a class could be retried identically by one surface and scope-reduced by the
 * other.
 *
 * This function is the single answer to both. It names the next recovery action
 * and nothing else. Every bound the loop already enforces stays where it is: the
 * attempt ceiling, the remaining-budget floor, cancellation and the lease are
 * checked BEFORE a call is dispatched, and this policy can only choose among the
 * recoveries that are still available — it can never authorize an attempt those
 * guards would refuse.
 *
 * ⚠️ ORDER IS THE POLICY. A non-retryable verdict is checked FIRST, because
 * `output_limit` and `malformed_response` are deliberately `retryable: false`:
 * they are recovered by doing LESS work, not by repeating the request. Testing
 * retryability first would terminate both and destroy truncation recovery.
 */
export type RecoveryAction =
  /** The run cannot continue. Terminal for this invocation. */
  | "stop"
  /** Send the same request again. */
  | "retry_identical"
  /** Send less: split the group, narrow the file, or decompose the stylesheet. */
  | "retry_reduced_scope"
  /** Re-ask for the same paths with a repair prompt. */
  | "repair_output"
  /** Wait out the provider's own backoff, then repeat the request. */
  | "retry_after_backoff";

export interface RecoveryPolicyInput {
  failure: ProviderFailureClass;
  /** The adapter's verdict. `null` when the caller has no verdict to offer. */
  retryable: boolean | null;
  /** This call class's explicit opt-in for an identical timeout retry. */
  retryTimeoutAsIs: boolean;
  /** Whether the bounded repair for this batch has already been spent. */
  repairConsumed: boolean;
}

export function recoveryActionFor(input: RecoveryPolicyInput): RecoveryAction {
  const { failure, retryable, retryTimeoutAsIs, repairConsumed } = input;

  /**
   * ⚠️ SCOPE-REDUCING CLASSES ARE DECIDED BEFORE RETRYABILITY. A truncation and
   * a malformed response both carry `retryable: false` on purpose; they are the
   * two classes whose recovery is "ask for less" or "ask again for the same
   * paths", never "repeat this request".
   */
  if (failure === "output_limit") return "retry_reduced_scope";
  if (failure === "malformed_response") return repairConsumed ? "stop" : "repair_output";

  /** A cancelled run stops. The adapter also refuses it, but the class decides. */
  if (failure === "provider_cancelled") return "stop";

  /**
   * ⚠️ AN EXHAUSTED BUDGET CANNOT BE SPLIT BACK. `worker_deadline` means the run
   * refused to start an attempt it could not finish. Reducing scope would spend
   * the finalization reserve to reproduce the same refusal.
   */
  if (failure === "worker_deadline") return "stop";

  /** No verdict, no authorization. The policy can only refuse, never invent. */
  if (retryable !== true) return "stop";

  /**
   * An idle stall is repeated only when the call class opted in. Batch and repair
   * do not, so they reduce scope instead — the behavior they already had.
   */
  if (failure === "provider_timeout_idle") {
    return retryTimeoutAsIs ? "retry_identical" : "retry_reduced_scope";
  }

  /** An absolute cap repeats the same wall-clock window. Reduce instead. */
  if (failure === "provider_timeout_absolute") return "retry_reduced_scope";

  /** The provider asked us to wait; honor its own backoff. */
  if (failure === "rate_limited") return "retry_after_backoff";

  /** Transient connection and provider failures: the same request may work. */
  return "retry_identical";
}
