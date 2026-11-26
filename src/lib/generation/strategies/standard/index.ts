import type { GenerationRequest, StrategyGuidance } from "../types";

/**
 * Standard mode is deliberately a no-op adapter. The existing
 * `src/lib/ai/agent.ts` pipeline remains the Standard implementation; this
 * adapter exists only so the router has one explicit branch and no caller has
 * to special-case an absent mode.
 */
export function standardStrategy(_request: GenerationRequest): StrategyGuidance {
  return {
    promptBlock: null,
    files: [],
    metadata: { strategy: "standard", deterministicTransforms: 0 },
  };
}
