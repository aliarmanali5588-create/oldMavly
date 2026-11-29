/**
 * ═══ DURABLE PLANNER AUTHORIZATION — THROUGH THE CALLER'S CLIENT ════════════
 *
 * The authorization is a ROW, not a variable. It is written once per
 * `(project, run)`, consumed atomically, and can be revoked. That is what makes
 * "another agent cannot start image generation" enforceable after a crash, a
 * resume, or a second worker:
 *
 *   · `authorizeImagePlan`  — records the bound decision (idempotent on the run);
 *   · `consumeImageAuthorization` — one atomic transition `authorized` →
 *     `consumed` that returns the authorized asset keys. Repeating the SAME
 *     decision id is a resume-safe no-op; a missing, expired, revoked or
 *     different authorization gets `null`, so no provider call happens. The
 *     per-asset claim, its attempt ceiling and ready-row reuse are what prevent
 *     a duplicate charge;
 *   · `revokeImageAuthorization` — an owner (or cancellation) can withdraw it.
 *
 * ⚠️ FAIL CLOSED WITHOUT THE MIGRATION. Migration 92 is required. When its RPCs
 * are absent the typed failure is `authorization_unavailable` and the image stage
 * does not run at all — Mavly does not fall back to "generate without an
 * authorization", because that would remove the very boundary this module exists
 * to enforce.
 *
 * No service-role client is created here: the caller passes the run's existing
 * client, exactly like the rest of the image store.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import type { PlannerImageAuthorization } from "./authorization";
import type { ImageStoreFailure, ImageStoreResult } from "./store";

function failure(error: string, code = "UNAVAILABLE"): ImageStoreFailure {
  return { ok: false, code, error };
}

/**
 * A missing function/relation is a deployment problem, not an owner problem. It
 * is reported with its own code so the run can say "authorization unavailable"
 * instead of "your plan was rejected".
 */
function authorizationFailure(message: string | undefined, details: string | undefined): ImageStoreFailure {
  const text = `${message ?? ""} ${details ?? ""}`;
  if (/PROJECT_FORBIDDEN|42501/i.test(text)) {
    return failure("The project could not be verified for image authorization.", "FORBIDDEN");
  }
  if (/AUTHORIZATION_SCOPE_MISMATCH/i.test(text)) {
    return failure("The image authorization does not belong to this run.", "SCOPE_MISMATCH");
  }
  if (/AUTHORIZATION_DUPLICATE/i.test(text)) {
    return failure("A different image decision was already authorized for this run.", "DUPLICATE");
  }
  if (/AUTHORIZATION_EXPIRED/i.test(text)) {
    return failure("The image authorization expired before it was used.", "EXPIRED");
  }
  if (/AUTHORIZATION_REVOKED/i.test(text)) {
    return failure("The image authorization was revoked.", "REVOKED");
  }
  if (/AUTHORIZATION_CONSUMED/i.test(text)) {
    return failure("The image authorization was already consumed.", "CONSUMED");
  }
  if (
    /function .* does not exist|Could not find the function|PGRST202|42P01|undefined_table/i.test(text)
  ) {
    return failure("Image authorization is not available in this deployment.", "MIGRATION_REQUIRED");
  }
  return failure("The image authorization could not be recorded.", "UNAVAILABLE");
}

export interface AuthorizedImagePlanRow {
  status: "authorized" | "consumed" | "revoked" | "expired";
  plannerDecisionId: string;
  expiresAt: string;
  assetKeys: string[];
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function keysOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
}

function authorizedRow(data: unknown): AuthorizedImagePlanRow | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const decisionId = text(record.plannerDecisionId);
  if (!decisionId) return null;
  const status = record.status;
  return {
    status:
      status === "consumed" || status === "revoked" || status === "expired"
        ? status
        : "authorized",
    plannerDecisionId: decisionId,
    expiresAt: text(record.expiresAt),
    assetKeys: keysOf(record.assetKeys),
  };
}

/**
 * Record the planner's authorization for this run.
 *
 * The authorization TTL is server-owned (the RPC clamps it); this wrapper only
 * forwards the request so the record cannot live forever.
 */
export async function authorizeImagePlan(
  client: SupabaseClient | null,
  input: {
    authorization: PlannerImageAuthorization;
    ttlSeconds?: number;
  },
): Promise<ImageStoreResult<AuthorizedImagePlanRow>> {
  if (!client) return failure("Supabase is not configured for this run.");

  const { authorization } = input;
  const { data, error } = await client.rpc("authorize_image_plan", {
    p_project_id: authorization.projectId,
    p_run_id: authorization.runId,
    p_planner_decision_id: authorization.plannerDecisionId,
    p_authorization_hash: authorization.authorizationHash,
    p_images_required: authorization.imagesRequired,
    p_website_category: authorization.websiteCategory,
    p_visual_style: authorization.visualStyle,
    p_brand_guidelines: authorization.brandGuidelines,
    p_assets: authorization.assets.map((asset) => ({
      assetKey: asset.assetId,
      purpose: asset.purpose,
      pagePath: asset.pagePath,
      sectionId: asset.sectionId,
      productId: asset.productId,
      productImageIndex: asset.productImageIndex,
      alt: asset.alt,
      prompt: asset.prompt,
      aspectRatio: asset.aspectRatio,
      resolution: asset.resolution,
      cacheKey: asset.cacheKey,
      reuseKey: asset.reuseKey,
      priority: asset.priority,
      required: asset.required,
    })),
    p_reasoning_summary: authorization.reasoningSummary,
    p_model: authorization.modelId,
    p_ttl_seconds: input.ttlSeconds ?? 900,
  });

  if (error) return authorizationFailure(error.message, error.details);
  const row = authorizedRow(data);
  if (!row) return failure("The image authorization was not recorded.");
  return { ok: true, data: row };
}

/**
 * Atomically consume the authorization.
 *
 * `null` means it was expired, revoked, never authorized, or belongs to another
 * decision — in every case: no provider call. Re-consuming the SAME decision id
 * (a resumed run or a retried tick) returns the record again, because the run
 * must be able to continue and the claim RPC is the real spend gate.
 */
export async function consumeImageAuthorization(
  client: SupabaseClient | null,
  input: { projectId: string; runId: string; plannerDecisionId: string },
): Promise<ImageStoreResult<AuthorizedImagePlanRow | null>> {
  if (!client) return failure("Supabase is not configured for this run.");

  const { data, error } = await client.rpc("consume_image_authorization", {
    p_project_id: input.projectId,
    p_run_id: input.runId,
    p_planner_decision_id: input.plannerDecisionId,
  });
  if (error) {
    // A typed refusal (expired/revoked/already consumed) is returned by the RPC
    // as a state, not as an error; anything that does raise is fail-closed.
    return authorizationFailure(error.message, error.details);
  }
  return { ok: true, data: authorizedRow(data) };
}

/** Withdraw an authorization that has not been consumed. */
export async function revokeImageAuthorization(
  client: SupabaseClient | null,
  input: { projectId: string; runId: string },
): Promise<ImageStoreResult<boolean>> {
  if (!client) return failure("Supabase is not configured for this run.");

  const { data, error } = await client.rpc("revoke_image_authorization", {
    p_project_id: input.projectId,
    p_run_id: input.runId,
  });
  if (error) return authorizationFailure(error.message, error.details);
  return { ok: true, data: data === true };
}
