/**
 * ═══ IMAGE JOB LIFECYCLE — ONE VOCABULARY FOR WHAT AN ASSET IS DOING ════════
 *
 * The durable row already records the facts: `status` (`planned`, `generating`,
 * `ready`, `failed`, `deferred`, `skipped`), the attempt count, the attempt
 * ceiling and the provider failure code. This module projects those facts onto
 * the explicit job lifecycle the product talks about, WITHOUT rewriting stored
 * history:
 *
 *   pending → queued → processing → completed
 *                                  ↘ retryable_failed → (retry) → processing
 *                                  ↘ permanent_failed
 *                                  ↘ cancelled
 *
 * ⚠️ WHY A PROJECTION AND NOT NEW STATUSES. Migration 33 owns the CHECK
 * constraint on `project_image_assets.status`. Replacing stored enum values
 * would rewrite the meaning of rows that already exist and would break a
 * rollback. A pure, total mapping gives the same vocabulary to the API, the
 * prompt and the tests while leaving the durable history intact.
 *
 * ⚠️ `retryable_failed` IS NOT A LIE ABOUT A RETRY. It means the row may be
 * claimed again within its attempt ceiling. Once `attemptCount >= maxAttempts`,
 * the same failure projects as `permanent_failed`, because no further provider
 * call will be made for that asset in this run.
 *
 * Pure: no clock, no I/O.
 */

export const IMAGE_JOB_STATES = [
  "pending",
  "queued",
  "processing",
  "completed",
  "retryable_failed",
  "permanent_failed",
  "cancelled",
  "deferred",
] as const;

export type ImageJobState = (typeof IMAGE_JOB_STATES)[number];

/**
 * Provider failures that are worth another attempt inside the budget.
 *
 * A timeout or a dropped connection may hide a generation the provider already
 * billed, so it is retried only with the same idempotent asset row (never a new
 * charge path) and its spend stays `uncertain` until settlement.
 */
const RETRYABLE_FAILURE_CODES = new Set([
  "RATE_LIMITED",
  "TRANSIENT",
  "TIMEOUT",
  "NETWORK",
  "UNKNOWN",
]);

export function isRetryableImageFailureCode(code: string | null | undefined): boolean {
  return typeof code === "string" && RETRYABLE_FAILURE_CODES.has(code.toUpperCase());
}

export interface ImageJobFacts {
  /** The durable `project_image_assets.status` value. */
  status: string;
  failureCode?: string | null;
  attemptCount?: number | null;
  maxAttempts?: number | null;
  /** True when the parent run was cancelled. */
  cancelled?: boolean;
}

/**
 * Total mapping from durable facts to the job lifecycle. Unknown stored values
 * map to `pending` — the conservative answer, because a row Mavly cannot
 * classify has certainly not been proven ready.
 */
export function imageJobState(facts: ImageJobFacts): ImageJobState {
  if (facts.cancelled) return "cancelled";
  switch (facts.status) {
    case "ready":
      return "completed";
    case "generating":
      return "processing";
    case "deferred":
      return "deferred";
    case "skipped":
      return "cancelled";
    case "failed": {
      const attempt = typeof facts.attemptCount === "number" ? facts.attemptCount : 0;
      const max = typeof facts.maxAttempts === "number" ? facts.maxAttempts : 1;
      if (attempt < max && isRetryableImageFailureCode(facts.failureCode)) {
        return "retryable_failed";
      }
      return "permanent_failed";
    }
    case "planned":
    default:
      return "pending";
  }
}

/** Whether an asset in this state may be claimed for another provider attempt. */
export function imageJobClaimable(facts: ImageJobFacts): boolean {
  const state = imageJobState(facts);
  return state === "pending" || state === "retryable_failed" || state === "queued";
}

/**
 * A placement the website may reference. `completed` is the ONLY state whose URL
 * is safe to put in generated source: everything else becomes a placeholder.
 */
export function imageJobProvidesUrl(state: ImageJobState): boolean {
  return state === "completed";
}
