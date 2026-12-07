/**
 * ═══ ENGINE DISPATCH — THE PURE HAND-OFF DECISION ═════════════════════════════
 *
 * One question: for THIS run, should the platform hand generation to the
 * independent engine, or keep using the existing in-process pipeline?
 *
 * ⚠️ DEFAULT IS THE EXISTING PIPELINE. There is no branch here that can select
 * the engine unless the feature flag, the full configuration, the project
 * routing policy (automatic, canary or opt-out), the project type, the new-
 * project requirement, the framework and the prompt all pass. A refusal is
 * never retried against the engine.
 *
 * ⚠️ THIS MODULE PERFORMS NO I/O. It is pure so the decision can be unit-tested
 * without a provider, a database or a network. The caller (the generation
 * worker) is responsible for executing the chosen path; nothing in this file
 * imports the worker, Supabase or a sandbox.
 */

import type { EngineConfig } from "./config";
import { evaluateEngineEligibility, type EngineEligibilityInput } from "./eligibility";

export type EngineDispatch =
  | {
      route: "engine";
      eligibility: Extract<
        ReturnType<typeof evaluateEngineEligibility>,
        { eligible: true }
      >;
    }
  | {
      route: "platform";
      /** Closed reasons, never provider text. Always non-empty. */
      reasons: string[];
      detail: string;
    };

/**
 * Decide the route for one run. The platform route is the safe default: any
 * malformed input, missing configuration or ambiguous state keeps generation on
 * the path that is already running in production.
 */
export function decideEngineDispatch(
  input: EngineEligibilityInput,
  config: EngineConfig,
): EngineDispatch {
  const eligibility = evaluateEngineEligibility(input, config);
  /**
   * `strictNullChecks` is off in this repository, so a truthiness test on the
   * discriminant does not narrow the union. The negative shape is identified
   * structurally instead.
   */
  if ("reasons" in eligibility) {
    return {
      route: "platform",
      reasons: eligibility.reasons.slice(),
      detail: eligibility.detail,
    };
  }
  return { route: "engine", eligibility };
}

/** True only when the decision selected the engine. */
export function dispatchUsesEngine(dispatch: EngineDispatch): boolean {
  return dispatch.route === "engine";
}
