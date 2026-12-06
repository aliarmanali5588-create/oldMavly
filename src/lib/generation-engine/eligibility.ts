/**
 * ═══ ENGINE ELIGIBILITY — PURE, FAIL-CLOSED ═════════════════════════════════
 *
 * One question: may THIS run be handed to the independent engine? Every reason
 * to say no is explicit, and there is no default-allow branch. A caller that
 * receives `eligible: false` must keep using the existing platform path; it
 * must never fall back to the engine after a refusal.
 *
 * The decision is intentionally narrow while the engine is new:
 *   · the feature flag is on AND every prerequisite is configured;
 *   · the project is in the explicit cohort;
 *   · it is a website (Android keeps the existing pipeline);
 *   · the framework is one the engine can build and verify;
 *   · the prompt is present and within the configured bound.
 */

import type { EngineConfig } from "./config";
import { ENGINE_MAX_FILE_BYTES, ENGINE_MAX_FILES, ENGINE_MAX_TOTAL_BYTES } from "./config";
import {
  ENGINE_FRAMEWORKS,
  type EngineFramework,
  type EngineIneligibleReason,
  type EngineLimits,
} from "./contract";

export interface EngineEligibilityInput {
  projectId: string;
  projectType: string;
  framework: string | null | undefined;
  prompt: string;
}

export type EngineEligibility =
  | {
      eligible: true;
      framework: EngineFramework;
      prompt: string;
      limits: EngineLimits;
      config: EngineConfig;
    }
  | {
      eligible: false;
      /** Every applicable refusal, in a stable order. Never empty. */
      reasons: EngineIneligibleReason[];
      /** One bounded, human-readable sentence. Safe to log or show an operator. */
      detail: string;
    };

function limitsFor(config: EngineConfig): EngineLimits {
  return {
    // The engine's ceiling is the smaller of its authority and the platform's.
    maxWallClockMs: Math.min(config.maxWaitSeconds * 1_000, 300_000),
    maxProviderAttempts: 24,
    maxFiles: ENGINE_MAX_FILES,
    maxFileBytes: ENGINE_MAX_FILE_BYTES,
    maxTotalBytes: ENGINE_MAX_TOTAL_BYTES,
  };
}

const DETAIL: Record<EngineIneligibleReason, string> = {
  flag_disabled: "The generation engine is not enabled on this deployment.",
  cohort_mismatch: "This project is not in the generation engine cohort.",
  not_a_website: "The generation engine currently handles website projects only.",
  framework_unsupported:
    "This project's framework is not supported by the generation engine yet.",
  engine_unconfigured:
    "The generation engine is enabled but not fully configured; the platform path is unchanged.",
  prompt_empty: "The request is empty, so there is nothing to generate.",
  prompt_too_long: "The request is longer than the generation engine accepts.",
};

export function evaluateEngineEligibility(
  input: EngineEligibilityInput,
  config: EngineConfig,
): EngineEligibility {
  const reasons: EngineIneligibleReason[] = [];

  if (!config.requested) reasons.push("flag_disabled");
  else if (!config.ready) reasons.push("engine_unconfigured");

  if (config.ready && !config.cohort.includes(input.projectId.toLowerCase())) {
    reasons.push("cohort_mismatch");
  }

  if (input.projectType !== "website") reasons.push("not_a_website");

  const framework = input.framework ?? null;
  const frameworkSupported =
    framework !== null && (ENGINE_FRAMEWORKS as readonly string[]).includes(framework);
  if (!frameworkSupported) reasons.push("framework_unsupported");

  const prompt = input.prompt.trim();
  if (prompt.length === 0) reasons.push("prompt_empty");
  else if (prompt.length > config.maxPromptChars) reasons.push("prompt_too_long");

  if (reasons.length > 0) {
    return {
      eligible: false,
      reasons,
      detail: reasons.map((reason) => DETAIL[reason]).join(" ").slice(0, 600),
    };
  }

  return {
    eligible: true,
    framework: framework as EngineFramework,
    prompt,
    limits: limitsFor(config),
    config,
  };
}
