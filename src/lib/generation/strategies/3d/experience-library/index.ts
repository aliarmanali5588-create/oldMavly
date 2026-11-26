/**
 * Curated, reusable 3D experience patterns. These are server-authored catalogs
 * used to compose the 3D brief; they are not executable code and never become
 * customer dependencies by themselves.
 */
import { cinematicHeroPattern } from "./hero";
import { productShowcasePattern } from "./product-showcases";
import { scenePatterns } from "./scenes";
import { interactionPatterns } from "./interactions";
import { transitionPatterns } from "./transitions";
import { effectPresets, materialPresets } from "./effects";

import type { WebsiteCategory } from "../creative-director";

export {
  cinematicHeroPattern,
  productShowcasePattern,
  scenePatterns,
  interactionPatterns,
  transitionPatterns,
  effectPresets,
  materialPresets,
};

/** Category-appropriate effects without changing the deterministic builder. */
export function effectPresetFor(category: WebsiteCategory) {
  if (category === "hospitality" || category === "ecommerce") return effectPresets[1];
  if (category === "saas" || category === "architecture") return effectPresets[2];
  return effectPresets[0];
}

export function renderExperienceBrief(category: WebsiteCategory): string {
  const effect = effectPresetFor(category);
  return [
    "3D EXPERIENCE LIBRARY (server-authored patterns):",
    `- Hero: ${cinematicHeroPattern.id} at ${cinematicHeroPattern.scenePath}; constraints: ${cinematicHeroPattern.requirements.join(", ")}.`,
    `- Scenes: ${scenePatterns.map((pattern) => `${pattern.id} (${pattern.path})`).join("; ")}.`,
    `- Product showcase: ${productShowcasePattern.id} at ${productShowcasePattern.path}; interactions: ${productShowcasePattern.interactions.join(", ")}.`,
    `- Interactions: ${interactionPatterns.map((pattern) => pattern.id).join(", ")}.`,
    `- Transitions: ${transitionPatterns.map((pattern) => `${pattern.id} via ${pattern.library}`).join("; ")}.`,
    `- Lighting preset: ${effect.id}; key ${JSON.stringify(effect.key)}, intensity ${effect.intensity}, ambient ${effect.ambient}.`,
    `- Materials: ${materialPresets.join(", ")}.`,
    "Reuse these patterns where they fit the blueprint; do not invent a new library or a binary model asset.",
  ].join("\n");
}
