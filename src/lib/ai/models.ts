/**
 * Server-only model policy for software engineering requests.
 *
 * Image generation has its own catalog and OpenRouter endpoint. It must not
 * resolve through this module.
 */

export type AiTask = "app-generation" | "repair";
export type AiProviderId = "openrouter";

export interface AiModel {
  id: string;
  label: string;
  provider: AiProviderId;
  tasks: readonly AiTask[];
  /** Mavly's conservative per-response cap, not the provider's maximum. */
  maxOutputTokens: number;
  /** Account-specific OpenRouter access must be confirmed before enabling. */
  verified: boolean;
}

export const AI_PROVIDER_IDS: readonly AiProviderId[] = ["openrouter"];
export const DEFAULT_AI_PROVIDER: AiProviderId = "openrouter";

export const ENGINEERING_MODEL_ID = "anthropic/claude-opus-5.5";

/**
 * The public model listing confirms this model's identity, but the configured
 * production credential has not yet been checked. Keep generation fail-closed
 * until an operator verifies it with a non-generation availability request.
 */
export const ENGINEERING_MODEL: AiModel = {
  id: ENGINEERING_MODEL_ID,
  label: "Claude Opus 5.5 (OpenRouter)",
  provider: "openrouter",
  tasks: ["app-generation", "repair"],
  maxOutputTokens: 24_000,
  verified: false,
};

export const OPENROUTER_MODEL_CATALOG: readonly AiModel[] = [ENGINEERING_MODEL];
export const AI_MODEL_CATALOG = OPENROUTER_MODEL_CATALOG;

export function configuredDefaultModelId(): string {
  return ENGINEERING_MODEL_ID;
}

export function isModelEnabledForProject(modelId: string): boolean {
  return modelId === ENGINEERING_MODEL_ID && ENGINEERING_MODEL.verified;
}

/**
 * Internal callers use only this fixed model. A stale persisted model id is
 * never forwarded or used as an alternate.
 */
export function resolveModel(
  requestedModel?: string | null,
  task: AiTask = "app-generation",
): AiModel {
  if (requestedModel?.trim() && requestedModel.trim() !== ENGINEERING_MODEL_ID) {
    throw new Error("The requested model is not the configured engineering model.");
  }
  if (!ENGINEERING_MODEL.tasks.includes(task)) {
    throw new Error("The engineering model is not eligible for this task.");
  }
  return ENGINEERING_MODEL;
}

export function resolveOpenRouterModel(
  requestedModel?: string | null,
  task: AiTask = "app-generation",
): AiModel {
  return resolveModel(requestedModel, task);
}

export type RequestedModelProblem =
  | "unknown_model"
  | "not_verified"
  | "not_eligible_for_task"
  | "not_available_for_project";

export type RequestedModelResult =
  | { ok: true; model: AiModel }
  | { ok: false; code: RequestedModelProblem; error: string };

export function isClientSelectableModel(
  modelId: string,
  task: AiTask = "app-generation",
): boolean {
  return (
    modelId === ENGINEERING_MODEL_ID &&
    ENGINEERING_MODEL.verified &&
    ENGINEERING_MODEL.tasks.includes(task)
  );
}

export function clientSelectableModelIds(task: AiTask = "app-generation"): string[] {
  return isClientSelectableModel(ENGINEERING_MODEL_ID, task) ? [ENGINEERING_MODEL_ID] : [];
}

export function resolveRequestedModel(input: {
  requestedModel?: string | null;
  task?: AiTask;
}): RequestedModelResult {
  const requested = input.requestedModel?.trim();
  const task = input.task ?? "app-generation";

  if (requested && requested !== ENGINEERING_MODEL_ID) {
    return {
      ok: false,
      code: "unknown_model",
      error: "Mavly accepts only its configured engineering model; model overrides are not supported.",
    };
  }
  if (!ENGINEERING_MODEL.tasks.includes(task)) {
    return {
      ok: false,
      code: "not_eligible_for_task",
      error: "The configured engineering model is not eligible for this task.",
    };
  }
  if (!ENGINEERING_MODEL.verified) {
    return {
      ok: false,
      code: "not_verified",
      error:
        `The approved model "${ENGINEERING_MODEL_ID}" is not verified for this deployment's OpenRouter account. ` +
        "Generation is disabled until account access is confirmed without a generation request.",
    };
  }
  return { ok: true, model: ENGINEERING_MODEL };
}

export type GenerationModelSelectionResult =
  | { ok: true; model: AiModel; requested: string | null }
  | { ok: false; code: RequestedModelProblem | "unsupported_selection"; error: string };

/** Strictly accepts the one approved model and refuses all legacy tier choices. */
export function resolveGenerationModelSelection(input: {
  requestedModel?: string | null;
  requestedTier?: string | null;
}): GenerationModelSelectionResult {
  const tier = input.requestedTier?.trim();
  if (tier) {
    return {
      ok: false,
      code: "unsupported_selection",
      error: "Model tiers are no longer supported. Mavly uses one engineering model.",
    };
  }

  const selected = resolveRequestedModel({ requestedModel: input.requestedModel });
  if (selected.ok === false) return selected;
  return {
    ok: true,
    model: selected.model,
    requested: input.requestedModel?.trim() || null,
  };
}
