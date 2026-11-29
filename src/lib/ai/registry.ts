/**
 * ═══ THE TWO-MODEL REGISTRY — ONE PLACE THAT KNOWS WHAT MAVLY RUNS ═══════════
 *
 * Mavly operates exactly two AI models, and this module is the only place that
 * says so. Every other surface — the generation pipeline, the image stage, the
 * admin dashboard, the AI Usage & Cost page, the settings payload — resolves a
 * model through here instead of carrying its own list.
 *
 *   1. IMAGE_GENERATION → `black-forest-labs/flux-3-image-klein` (FLUX 3 Image Klein)
 *   2. ENGINEERING      → `deepseek/deepseek-v4.1-flash` (DeepSeek V4.1 Flash)
 *
 * Previous engineering model, retained for rollback: `deepseek/deepseek-v4.1-flash-1017`.
 *
 * ⚠️ THERE IS NO THIRD ENTRY AND NO FALLBACK. `activeModelIds()` is the complete
 * answer to "what may be invoked" **by the generation and image paths**. A model
 * id that is not in this registry is not routed, not offered and not counted as
 * active — it can only appear as a historical usage row, labelled legacy.
 *
 * ⚠️ THE AGENT PLANE HAS ITS OWN CATALOG: `./agent-models.ts`. The Planner,
 * Architect, Coder, Reviewer and Tester resolve there through
 * `src/lib/intelligence/model-router.ts`. That catalog is deliberately separate
 * because those models perform review and planning work, not generation: their
 * usage is not `project_runs` tokens and must not be summed into generation
 * accounting. This registry remains the operational view of what generates.
 *
 * ⚠️ CLIENT-SAFE BY CONSTRUCTION. This module imports nothing but the two pure
 * catalog modules and reads no `process.env`, so a client component can render
 * the registry without pulling a server module into the browser bundle. The
 * provider *adapters* stay server-only; only their identity is described here.
 *
 * ⚠️ A CATEGORY IS NOT A LABEL. `category` decides which telemetry source a row
 * is read from: engineering usage comes from `project_runs` (tokens, cost),
 * image usage from `project_image_assets` (images, cost, no text tokens). The
 * two are never summed into one "requests" figure, because an image request and
 * a generation run are different units of work.
 */

import { ENGINEERING_MODEL_ID } from "./models";
import { DEFAULT_IMAGE_MODEL_ID } from "./image-models";

export type AiModelCategory = "image-generation" | "engineering";

/** The only provider Mavly integrates. Both models are served through it. */
export type AiProviderId = "openrouter";

export interface RegisteredAiModel {
  /** The exact slug sent on the wire. Never a display alias. */
  id: string;
  /** Human label for admin surfaces. */
  label: string;
  category: AiModelCategory;
  provider: AiProviderId;
  /** Where the server-side adapter for this model lives. */
  adapter: string;
  /**
   * Always true for a registry entry: membership IS the active decision. The
   * field exists so a row can be rendered without a second lookup.
   */
  active: true;
  /** What this model is allowed to do in Mavly. */
  capabilities: readonly string[];
  /**
   * What the provider actually reports for this model. A `false` here means the
   * admin UI must show "N/A" rather than a zero, because zero and unknown are
   * different facts.
   */
  usage: {
    /** Text token counts (prompt/completion/total) are reported. */
    tokens: boolean;
    /** A provider-reported USD cost is available on the response. */
    providerCost: boolean;
    /** What one billable unit is, for operator-facing copy. */
    costUnit: string | null;
  };
}

/**
 * ⚠️ ORDER IS PRESENTATION ORDER. The dashboard renders image generation first,
 * then engineering, matching the architecture statement.
 */
export const AI_MODEL_REGISTRY: readonly RegisteredAiModel[] = [
  {
    id: DEFAULT_IMAGE_MODEL_ID,
    label: "FLUX 3 Image Klein",
    category: "image-generation",
    provider: "openrouter",
    adapter: "src/lib/ai/openrouter-images.ts",
    active: true,
    capabilities: [
      "image-generation",
      "website-assets",
      "app-assets",
      "workspace-images",
    ],
    usage: {
      // The image API returns prompt/completion token counts, but they describe
      // image tokens and are not comparable to text tokens. Mavly does not
      // present them as a text-token metric.
      tokens: false,
      providerCost: true,
      costUnit: "per output image (provider-listed price floor)",
    },
  },
  {
    id: ENGINEERING_MODEL_ID,
    label: "DeepSeek V4.1 Flash",
    category: "engineering",
    provider: "openrouter",
    adapter: "src/lib/ai/openrouter.ts",
    active: true,
    capabilities: [
      "planning",
      "ui-ux-reasoning",
      "website-generation",
      "app-generation",
      "frontend-development",
      "backend-development",
      "code-editing",
      "code-repair",
      "debugging",
      "refactoring",
      "architecture-analysis",
      "testing",
      "review",
    ],
    usage: {
      tokens: true,
      providerCost: true,
      costUnit: "per token (provider-reported)",
    },
  },
];

/** Every id that may be routed. Exactly two. */
export function activeModelIds(): string[] {
  return AI_MODEL_REGISTRY.map((model) => model.id);
}

export function findRegisteredModel(modelId: string | null | undefined): RegisteredAiModel | null {
  if (!modelId) return null;
  return AI_MODEL_REGISTRY.find((model) => model.id === modelId) ?? null;
}

/** True only for an approved, active model. The routing gate. */
export function isActiveModelId(modelId: string | null | undefined): boolean {
  return findRegisteredModel(modelId) !== null;
}

/**
 * The category a model belongs to, or `null` for an id that is not registered.
 *
 * ⚠️ `null` IS THE LEGACY ANSWER, NOT AN ERROR. A historical run may carry any
 * id Mavly ever used; the caller labels it legacy rather than treating it as an
 * active model or discarding the record.
 */
export function modelCategoryOf(modelId: string | null | undefined): AiModelCategory | null {
  return findRegisteredModel(modelId)?.category ?? null;
}

export function modelsByCategory(category: AiModelCategory): RegisteredAiModel[] {
  return AI_MODEL_REGISTRY.filter((model) => model.category === category);
}

/** Distinct providers actually configured by the registry — derived, never typed. */
export function activeProviderIds(): AiProviderId[] {
  return Array.from(new Set(AI_MODEL_REGISTRY.map((model) => model.provider)));
}

/** The single engineering model. Throws only if the registry is malformed. */
export function engineeringModel(): RegisteredAiModel {
  const model = modelsByCategory("engineering")[0];
  if (!model) throw new Error("The AI model registry has no engineering model.");
  return model;
}

/** The single image-generation model. Throws only if the registry is malformed. */
export function imageGenerationModel(): RegisteredAiModel {
  const model = modelsByCategory("image-generation")[0];
  if (!model) throw new Error("The AI model registry has no image-generation model.");
  return model;
}

/**
 * A registry-shaped row for a model id that is no longer active.
 *
 * Used by the admin surfaces to keep a historical usage row visible and
 * explicitly labelled, instead of hiding it (which would under-report usage) or
 * presenting it as current (which would misstate the architecture).
 */
export function legacyModelLabel(modelId: string): string {
  return modelId;
}
