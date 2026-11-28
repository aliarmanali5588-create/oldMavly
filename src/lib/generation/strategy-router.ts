import { standardStrategy } from "./strategies/standard";
import { threeDimensionalStrategy } from "./strategies/3d";
import type { GenerationMode, GenerationRequest, StrategyGuidance } from "./strategies/types";
import {
  classifyTaskComplexity,
  deriveGenerationIntent,
  type TaskComplexity,
} from "./task-complexity";
import {
  COMPLEXITY_MAX_FOCUS_FILES,
  complexityAllowsParallelBatches,
  renderComplexityGuidance,
} from "./complexity-guidance";
import { compileDesignContract } from "@/lib/design/compiler";
import { renderDesignBrief } from "@/lib/design/brief";
import { validateDesignContract } from "@/lib/design/validate";

export { GENERATION_MODES } from "./strategies/types";
export type { GenerationMode } from "./strategies/types";

/** Server-boundary validation. Omission is Standard, preserving all old callers. */
export function parseGenerationMode(value: unknown): GenerationMode | null {
  if (value === undefined || value === null || value === "") return "standard";
  return value === "standard" || value === "3d" ? value : null;
}

/**
 * Complexity is advisory metadata only. It never changes the durable pipeline,
 * credits, model or provider policy; it tells the EXISTING planner how much work
 * a prompt plausibly needs so a small task is not treated like a full rebuild.
 */
export function classifyRequest(request: GenerationRequest): TaskComplexity {
  return classifyTaskComplexity({
    prompt: request.prompt,
    hasProject: request.files.length > 0,
    paths: request.files.map((file) => file.path),
  });
}

export function routeGenerationStrategy(
  request: GenerationRequest,
): StrategyGuidance {
  const complexity = classifyRequest(request);
  /**
   * Structured intent is a PROJECTION of the classification that just ran, not
   * a second classifier and not another model call. It is recorded in the
   * generation event so multilingual scope decisions can be audited.
   */
  const intent = deriveGenerationIntent(
    {
      prompt: request.prompt,
      hasProject: request.files.length > 0,
      paths: request.files.map((file) => file.path),
      projectType: request.projectType ?? "website",
      mode: request.mode,
    },
    complexity,
  );

  /**
   * ONE deterministic design contract, compiled inside the existing strategy
   * router. It rides the existing planning call as a prompt block: no second
   * model request, no separate design agent, no new pipeline. Invalid contracts
   * are ignored rather than failing a run — design is an enhancement, never a
   * gate on existing generation.
   */
  const contract = compileDesignContract({
    prompt: request.prompt,
    projectType: request.projectType ?? "website",
    generationMode: request.mode,
    languageCode: request.languageCode,
  });
  const validation = validateDesignContract(contract);
  const designBrief = validation.ok ? renderDesignBrief(contract) : "";
  /**
   * The complexity instruction rides the SAME planner call as the design brief.
   * No second model request, no new agent, no pipeline branch. It is placed before
   * the design brief so the model sees scope first and styling second.
   */
  const complexityBrief = renderComplexityGuidance(complexity);
  const promptBlock = [complexityBrief, designBrief].filter(Boolean).join("\n\n");
  const designMetadata = {
    taskClass: complexity.class,
    taskConfidence: complexity.confidence,
    taskPlanningPass: complexity.guidance.planningPass,
    taskMaxFocusFiles: COMPLEXITY_MAX_FOCUS_FILES[complexity.class],
    taskPrefersTargetedDiff: complexity.guidance.preferTargetedDiff,
    taskParallelBatchesPermitted: complexityAllowsParallelBatches(complexity),
    intentProjectType: intent.projectType,
    intentMode: intent.mode,
    intentComplexity: intent.complexity,
    intentCapabilities: intent.capabilities.join(","),
    intentRequiresDatabase: intent.requiresDatabase,
    intentRequiresAuth: intent.requiresAuth,
    intentRequiresPayments: intent.requiresPayments,
    intentRequiresExternalIntegrations: intent.requiresExternalIntegrations,
    designTarget: contract.target,
    designRecipe: contract.recipeId,
    designStabilityKey: contract.stabilityKey,
    designBriefIncluded: designBrief.length > 0,
  };

  switch (request.mode) {
    case "3d": {
      const guidance = threeDimensionalStrategy(request);
      return {
        ...guidance,
        promptBlock: [guidance.promptBlock, promptBlock].filter(Boolean).join("\n\n"),
        metadata: { ...guidance.metadata, ...designMetadata },
      };
    }
    case "standard":
    default: {
      const guidance = standardStrategy(request);
      return {
        ...guidance,
        promptBlock: promptBlock || null,
        metadata: { ...guidance.metadata, ...designMetadata },
      };
    }
  }
}
