/**
 * ═══ WHAT THE USER IS TOLD WHEN GENERATION STOPS ═════════════════════════════
 *
 * The run row keeps the technical, bounded, redacted summary
 * (`last_error_summary`) for operators. The chat message is different: it is
 * shown to the person who typed the prompt, so it must say what happened, whether
 * anything was kept, and what they can do — without raw provider payloads such as
 * `OpenRouter request failed (401): User not found.`, which reads like the user's
 * own account is missing.
 *
 * ⚠️ THIS NEVER REWRITES THE RUN'S FAILURE STATE. It only chooses the sentence.
 * The classification, error class, technical summary, provider attempt records
 * and credit settlement are untouched.
 *
 * ⚠️ IT MUST NOT CLAIM RECOVERY IT CANNOT PROMISE. A provider-authentication
 * failure is a server configuration problem that no retry by the user can fix,
 * so the copy says so instead of inviting another attempt.
 */

import type { GenerationErrorClass, FailureClassification } from "./state-machine";

const USER_MESSAGES: Partial<Record<GenerationErrorClass, string>> = {
  provider_auth:
    "Mavly could not authenticate with its AI provider, so generation did not start. " +
    "This is a Mavly server configuration problem, not a problem with your prompt or account. " +
    "No AI request was billed to you. The Mavly operators have the technical detail and must restore the provider credential before generation can work.",
  provider_rate_limited:
    "The AI provider is rate-limiting Mavly right now. Your request was accepted and nothing was lost; " +
    "if it was queued it will continue automatically. Otherwise, try again in a minute.",
  provider_timeout:
    "The AI provider did not finish in time, so Mavly stopped it before the run could complete. " +
    "Any files that were already generated and verified are kept, and retrying continues from that checkpoint.",
  spend_limit:
    "This generation reached its provider-call budget before it could finish. " +
    "Nothing beyond that budget was spent, and any verified files are kept. Retry to continue from the checkpoint.",
  persistence_failed:
    "Mavly could not save the generated files. The provider may have answered, but the project was not modified. " +
    "Nothing was lost from the previous version; try again once the workspace is reachable.",
};

/** The chat-visible sentence for a classified failure. */
export function userFacingGenerationError(
  classification: Pick<FailureClassification, "errorClass">,
  technicalMessage: string,
): string {
  return USER_MESSAGES[classification.errorClass] ?? technicalMessage;
}

/**
 * Whether a failure is a Mavly-side provider configuration problem. Operators
 * alert on this; it is never the user's fault and never fixed by a retry.
 */
export function isProviderConfigurationFailure(errorClass: string | null | undefined): boolean {
  return errorClass === "provider_auth";
}
