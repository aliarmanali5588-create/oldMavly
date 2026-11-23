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
}

export const AI_PROVIDER_IDS: readonly AiProviderId[] = ["openrouter"];
export const DEFAULT_AI_PROVIDER: AiProviderId = "openrouter";

/**
 * Previous production model — temporarily disabled, retained for rollback.
 * Do not reactivate without an explicit product decision; the active model below
 * is the single server-side source of truth for every text/code-generation path.
 * // const PREVIOUS_ENGINEERING_MODEL_ID = "anthropic/claude-opus-5.5";
 */
export const ENGINEERING_MODEL_ID = "deepseek/deepseek-v4.1-flash-1017";

export const ENGINEERING_MODEL: AiModel = {
  id: ENGINEERING_MODEL_ID,
  label: "DeepSeek V4.1 Flash 1017 (OpenRouter)",
  provider: "openrouter",
  tasks: ["app-generation", "repair"],
  maxOutputTokens: 24_000,
};

export const OPENROUTER_MODEL_CATALOG: readonly AiModel[] = [ENGINEERING_MODEL];
export const AI_MODEL_CATALOG = OPENROUTER_MODEL_CATALOG;

export function configuredDefaultModelId(): string {
  return ENGINEERING_MODEL_ID;
}

export function isModelEnabledForProject(modelId: string): boolean {
  return modelId === ENGINEERING_MODEL_ID;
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
