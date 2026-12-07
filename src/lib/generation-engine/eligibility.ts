/**
 * ═══ ENGINE ELIGIBILITY — PURE, FAIL-CLOSED ═════════════════════════════════
 *
 * One question: may THIS run be handed to the independent engine? Every reason
 * to say no is explicit, and there is no default-allow branch. A caller that
 * receives `eligible: false` must keep using the existing platform path; it
 * must never fall back to the engine after a refusal.
 *
 * Routing is AUTOMATIC once the deployment is configured: an empty canary list
 * authorizes every eligible project, an explicit opt-out always wins, and the
 * enabled flag is the kill switch. "Automatic" is still narrow:
 *   · the feature flag is on AND every prerequisite is configured;
 *   · the project is not opted out (and, when a canary list exists, is in it);
 *   · it is a website (Android keeps the existing pipeline);
 *   · it is a NEW project (`create`); the engine is not given existing source,
 *     so routing an update would overwrite the user's code from scratch;
 *   · the framework is one the engine can build and verify;
 *   · the prompt is present and within the configured bound.
 */

import type { EngineConfig } from "./config";
import { engineProjectPolicy } from "./config";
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
  /**
   * `create` is a new project with no user source yet; `update` has existing
   * source. The engine request carries no files, so only `create` is eligible.
   * Defaults to `create` so older pure-test callers keep their meaning.
   */
  mode?: "create" | "update";
  /**
   * The engine request carries no attachments and no resolved Figma design
   * context, so a run that has either stays on the platform pipeline instead of
   * silently losing the reference the user supplied.
   */
  hasAttachments?: boolean;
  hasDesignReference?: boolean;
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
  cohort_mismatch: "This project is outside the generation engine's canary restriction.",
  opted_out: "This project is explicitly opted out of the generation engine.",
  not_a_website: "The generation engine currently handles website projects only.",
  not_a_new_project:
    "The generation engine currently handles new projects only; existing source stays on the platform pipeline.",
  framework_unsupported:
    "This project's framework is not supported by the generation engine yet.",
  has_attachments:
    "This request includes attachments, which the generation engine does not yet receive.",
  has_design_reference:
    "This request references a Figma design, which the generation engine does not yet receive.",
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

  /**
   * The policy is evaluated even while the engine is unconfigured, because
   * "you opted this project out" is more actionable than "the engine is
   * half-configured". Only a READY deployment can actually route.
   */
  if (config.ready) {
    const policy = engineProjectPolicy(input.projectId, config);
    if (policy === "opted_out") reasons.push("opted_out");
    else if (policy === "not_in_canary") reasons.push("cohort_mismatch");
  }

  if (input.projectType !== "website") reasons.push("not_a_website");

  if ((input.mode ?? "create") !== "create") reasons.push("not_a_new_project");

  const framework = input.framework ?? null;
  const frameworkSupported =
    framework !== null && (ENGINE_FRAMEWORKS as readonly string[]).includes(framework);
  if (!frameworkSupported) reasons.push("framework_unsupported");

  if (input.hasAttachments === true) reasons.push("has_attachments");
  if (input.hasDesignReference === true) reasons.push("has_design_reference");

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
