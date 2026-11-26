import { standardStrategy } from "./strategies/standard";
import { threeDimensionalStrategy } from "./strategies/3d";
import type { GenerationMode, GenerationRequest, StrategyGuidance } from "./strategies/types";

export { GENERATION_MODES } from "./strategies/types";
export type { GenerationMode } from "./strategies/types";

/** Server-boundary validation. Omission is Standard, preserving all old callers. */
export function parseGenerationMode(value: unknown): GenerationMode | null {
  if (value === undefined || value === null || value === "") return "standard";
  return value === "standard" || value === "3d" ? value : null;
}

export function routeGenerationStrategy(
  request: GenerationRequest,
): StrategyGuidance {
  switch (request.mode) {
    case "3d":
      return threeDimensionalStrategy(request);
    case "standard":
    default:
      return standardStrategy(request);
  }
}
