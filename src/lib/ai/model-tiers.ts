/**
 * ═══ TIER → MODEL, DECIDED ON THE SERVER ═════════════════════════════════════
 *
 * The composer's Cheap / Normal / Expensive choice used to be decoration: the
 * browser sent `modelTier` (or the legacy `model: "sonnet" | "opus"`) and no
 * server code read it, so every prompt silently ran on the deployment default.
 * A control that changes nothing is a lie to the user and an unmeasured cost
 * signal to the operator.
 *
 * This module is the single place that interprets a selection:
 *
 *   · a tier maps to a model the catalog can actually serve;
 *   · an unsupported tier is REFUSED, never downgraded to a different model;
 *   · a legacy label that is not a catalog id is refused with an actionable
 *     message instead of being accepted as a no-op;
 *   · an explicit client model id goes through `resolveRequestedModel`, so it
 *     must be known, verified, eligible and enabled for the project.
 *
 * Nothing here trusts the browser for authorization. The caller (the route)
 * still applies ownership, credit and dispatch rules.
 *
 * SERVER-ONLY: reads the model catalog and (optionally) the environment.
 */

import {
  resolveModel,
  resolveRequestedModel,
  type AiModel,
  type RequestedModelProblem,
} from "./models";
import {
  SUPPORTED_MODEL_TIERS,
  isSupportedModelTier,
  type SelectableModelTier,
} from "@/lib/model-tier-options";

export type GenerationTier = "auto" | "cheap" | "normal" | "expensive";

/**
 * The tier map is deliberately explicit. `null` means "no verified model can
 * serve this tier on this deployment" — the caller must refuse it rather than
 * pick something else. `auto` and `cheap` both resolve to the configured
 * default, which is the only verified generation model in the catalog; that is
 * stated in the refusal-free case instead of pretending they differ.
 */
const TIER_SOURCE: Record<GenerationTier, "default" | null> = {
  auto: "default",
  cheap: "default",
  normal: null,
  expensive: null,
};

export type ModelSelectionProblem =
  | RequestedModelProblem
  | "unknown_tier"
  | "tier_unavailable";

export type ModelSelectionResult =
  | {
      ok: true;
      model: AiModel;
      tier: GenerationTier;
      /** What the request actually named, for the run's audit trail. */
      requested: string | null;
    }
  | { ok: false; code: ModelSelectionProblem; error: string };

/** Tiers this deployment can serve right now, in the order the picker shows. */
export function availableGenerationTiers(
  env: NodeJS.ProcessEnv = process.env,
): SelectableModelTier[] {
  return SUPPORTED_MODEL_TIERS.filter((tier) => resolveTierSource(tier, env) !== null);
}

function resolveTierSource(tier: GenerationTier, env: NodeJS.ProcessEnv): AiModel | null {
  const source = TIER_SOURCE[tier];
  if (source === null) return null;
  const model = resolveModel(null, "app-generation", env);
  /**
   * A tier is a client-visible promise that the selected model is production
   * eligible, so an operator-set unverified default must not back it. The
   * model stays usable only through an explicit server role pin.
   */
  return model?.id && model.verified && model.tasks.includes("app-generation")
    ? model
    : null;
}

export function resolveTierModel(input: {
  tier: string;
  env?: NodeJS.ProcessEnv;
  projectId?: string | null;
}): ModelSelectionResult {
  const env = input.env ?? process.env;
  const tier = input.tier.trim().toLowerCase();
  if (!(tier in TIER_SOURCE)) {
    return {
      ok: false,
      code: "unknown_tier",
      error: `"${input.tier.slice(0, 40)}" is not a model tier this engine understands.`,
    };
  }
  const typed = tier as GenerationTier;
  const model = resolveTierSource(typed, env);
  if (!model) {
    return {
      ok: false,
      code: "tier_unavailable",
      error:
        typed === "auto" || typed === "cheap"
          ? "Automatic model routing is unavailable because this deployment's configured default generation model is not a verified, app-generation catalog entry. Correct MAVLY_DEFAULT_MODEL on the deployment."
          : `The "${typed}" tier has no verified generation model on this deployment. Choose automatic routing.`,
    };
  }
  return { ok: true, model, tier: typed, requested: typed };
}

/**
 * Interpret one generation request's model selection.
 *
 * Order matters: an explicit tier wins over a legacy `model` value, and a
 * request that names neither gets automatic routing. A request that names an
 * unusable selection FAILS — it is never replaced by the default, because the
 * caller would then create a paid run for a model the user did not choose.
 */
export function resolveGenerationModelSelection(input: {
  requestedModel?: string | null;
  requestedTier?: string | null;
  projectId?: string | null;
  env?: NodeJS.ProcessEnv;
}): ModelSelectionResult {
  const env = input.env ?? process.env;
  const tier = input.requestedTier?.trim();
  const model = input.requestedModel?.trim();

  if (tier) {
    if (!isSupportedModelTier(tier) && !(tier.toLowerCase() in TIER_SOURCE)) {
      return {
        ok: false,
        code: "unknown_tier",
        error: `"${tier.slice(0, 40)}" is not a model tier this engine understands.`,
      };
    }
    return resolveTierModel({ tier, env, projectId: input.projectId });
  }

  if (model) {
    /**
     * The legacy picker's values are not catalog ids. Naming them explicitly is
     * better than accepting them as an alias of the default: the user must know
     * that the old Sonnet/Opus switch no longer selects anything.
     */
    if (model === "sonnet" || model === "opus") {
      return {
        ok: false,
        code: "unknown_model",
        error:
          "The Sonnet/Opus model switch is no longer supported by this engine. Remove the selection to use automatic routing.",
      };
    }
    const resolved = resolveRequestedModel({
      requestedModel: model,
      task: "app-generation",
      projectId: input.projectId,
      env,
    });
    if (resolved.ok === false) {
      return { ok: false, code: resolved.code, error: resolved.error };
    }
    return {
      ok: true,
      model: resolved.model,
      tier: "auto",
      requested: model,
    };
  }

  return resolveTierModel({ tier: "auto", env, projectId: input.projectId });
}
