/**
 * ═══ ONE ENTITLEMENT PREFLIGHT FOR EVERY MODEL THE FUNNEL CALLS ══════════════
 *
 * The launch path used to verify exactly ONE model — the generation engine
 * (`deepseek/deepseek-v4.1-flash`) — while the conversation and intent steps run
 * on a DIFFERENT model (`google/gemini-3.8-flash`, the Planner role). Those are
 * two separate per-account entitlements, and an account can hold one without the
 * other.
 *
 * The failure that produced was silent and confusing: the intent step failed
 * closed on the Planner, `action-router.ts` fell back to CHAT (never generate),
 * and the user received a friendly non-answer while the launch gate — which only
 * ever looked at the Coder — reported nothing wrong.
 *
 * This module answers the whole question in one place: for each role the funnel
 * actually calls, is this account entitled to that exact model? Each answer is a
 * STATUS with its own operator sentence, never a boolean and never a generic
 * "unavailable".
 *
 * ⚠️ IT IS A REFUSAL, NOT A FALLBACK. A model that is not entitled is reported,
 * never silently swapped for another. Model substitution is a product decision,
 * not an error-handling strategy.
 *
 * ⚠️ IT DOES NOT REPLACE THE DURABLE RAILWAY EVIDENCE GATE. That gate proves a
 * specific runtime recorded fresh evidence; this one answers a live per-model
 * question. They are different facts and both are kept.
 */

import {
  cachedOpenRouterModelAccess,
  type ProviderModelCheckStatus,
} from "./provider-model-check";
import { agentModelsForRole, type AgentModelRole } from "./agent-models";
import { ENGINEERING_MODEL_ID } from "./models";

/**
 * The roles the prompt→website funnel cannot work without.
 *
 * `planner` staffs the language/intent call AND the conversational reply (see
 * `CHAT_ROLE` in `src/lib/intelligence/model-router.ts`). `coder` writes the
 * generated source. If either is unentitled, no website can be produced.
 */
export const FUNNEL_ROLES = ["planner", "coder"] as const;
export type FunnelRole = (typeof FUNNEL_ROLES)[number];

export interface FunnelModelStatus {
  role: FunnelRole;
  modelId: string;
  status: ProviderModelCheckStatus;
  verified: boolean;
  /** The provider's own sentence, safe to log. */
  detail: string;
}

export interface FunnelEntitlementResult {
  ok: boolean;
  models: FunnelModelStatus[];
  /** One operator-facing sentence per unentitled model, in funnel order. */
  blockers: string[];
}

/**
 * Which model staffs a funnel role.
 *
 * The Coder is pinned to the single approved engineering model rather than read
 * from the catalog, because `ENGINEERING_MODEL_ID` is the one identifier every
 * generation path already agrees on. The Planner is read from the catalog so a
 * future catalog edit moves it in exactly one place.
 */
export function funnelModelId(role: FunnelRole): string | null {
  if (role === "coder") return ENGINEERING_MODEL_ID;
  const planner = agentModelsForRole("planner" as AgentModelRole)[0];
  return planner?.id ?? null;
}

function roleLabel(role: FunnelRole): string {
  return role === "planner" ? "planner" : "code-generation";
}

/**
 * The operator sentence for one unentitled model.
 *
 * ⚠️ IT NAMES THE ROLE AND THE MODEL. "The model is unavailable" is what made
 * this class of failure undiagnosable in the first place.
 */
export function funnelBlockMessage(model: FunnelModelStatus): string {
  const label = roleLabel(model.role);
  switch (model.status) {
    case "not_configured":
      return `The ${label} model (${model.modelId}) cannot be checked because OPENROUTER_API_KEY is not configured on this server.`;
    case "malformed":
      return `The ${label} model (${model.modelId}) cannot be checked because OPENROUTER_API_KEY is malformed on this server.`;
    case "unauthorized":
      return `OpenRouter rejected this server's key while checking the ${label} model (${model.modelId}). The key is missing, invalid, revoked or belongs to a different account.`;
    case "unavailable":
      return `This OpenRouter account is not entitled to the ${label} model (${model.modelId}). Nothing was generated.`;
    case "rate_limited":
      return `OpenRouter rate-limited the ${label} model check (${model.modelId}). Wait briefly and retry.`;
    case "unreachable":
      return `OpenRouter could not be reached to check the ${label} model (${model.modelId}). Check outbound connectivity and retry.`;
    case "provider_error":
      return `OpenRouter returned an error while checking the ${label} model (${model.modelId}). ${model.detail}`;
    default:
      return `The ${label} model (${model.modelId}) could not be verified as available to this account.`;
  }
}

/**
 * Ask the provider about every model the funnel needs.
 *
 * The answers are cached per (credential, model) inside `provider-model-check.ts`
 * for 60 s, so a launch that follows an intent call reuses that call's answer
 * instead of paying a second round trip for the same question.
 */
export async function checkFunnelEntitlement(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<FunnelEntitlementResult> {
  const models: FunnelModelStatus[] = [];
  const blockers: string[] = [];

  for (const role of FUNNEL_ROLES) {
    const modelId = funnelModelId(role);
    if (!modelId) {
      /**
       * A role with no catalog entry is a configuration defect, not a provider
       * answer. It is reported in the same shape so the caller has one branch.
       */
      const missing: FunnelModelStatus = {
        role,
        modelId: "(none configured)",
        status: "not_configured",
        verified: false,
        detail: `No approved model is configured for the ${roleLabel(role)} role.`,
      };
      models.push(missing);
      blockers.push(funnelBlockMessage(missing));
      continue;
    }

    const check = await cachedOpenRouterModelAccess(env, fetchImpl, modelId);
    const status: FunnelModelStatus = {
      role,
      modelId,
      status: check.status,
      verified: check.verified,
      detail: check.detail,
    };
    models.push(status);
    if (!status.verified) blockers.push(funnelBlockMessage(status));
  }

  return { ok: blockers.length === 0, models, blockers };
}

/** The single sentence a caller returns when the funnel cannot be served. */
export function funnelEntitlementBlockMessage(result: FunnelEntitlementResult): string | null {
  if (result.ok) return null;
  return result.blockers.join(" ");
}
