/**
 * Render a compiled design contract into a bounded prompt block for the
 * EXISTING planning call. This is the only bridge into generation: no new
 * model request, no new agent, no new pipeline. The engineering model receives
 * the design specification alongside the functional plan in one completion.
 */

import type { DesignContract } from "./contract";

export const MAX_DESIGN_BRIEF_CHARS = 6_000;

export function renderDesignBrief(contract: DesignContract): string {
  const lines: string[] = [
    `PREMIUM DESIGN SPECIFICATION (server-authored; target ${contract.target}; recipe ${contract.recipeId}; v${contract.version}). Follow this unless current project files contradict it.`,
    `Category: ${contract.intent.category}. Audience: ${contract.intent.audience}. Locale: ${contract.intent.locale.code} (${contract.intent.locale.direction.toUpperCase()}).`,
    `Brand tone: ${contract.intent.brandTone.join(", ")}.`,
    `Explicit user preferences take priority: ${contract.intent.explicitPreferences.length ? contract.intent.explicitPreferences.join("; ") : "none stated"}.`,
  ];

  const d = contract.design;
  if (d.kind === "STANDARD_WEB") {
    lines.push(
      `Visual direction: ${d.layout.hero}; sections in order: ${d.layout.sections.join(" → ")}.`,
      `Design tokens: ${Object.entries(d.tokens.color).map(([k, v]) => `${k}=${v}`).join("; ")}.`,
      `Typography: ${d.tokens.typography["--font-display"]}. Spacing: ${d.tokens.spacing["--space-unit"]}. Container: ${d.tokens.containerWidth}.`,
      `Components: ${d.components.join(", ")}. Interactions: ${d.interactions.join("; ")}.`,
      `Responsive rules: ${d.layout.responsive.join("; ")}.`,
    );
  } else if (d.kind === "IMMERSIVE_3D_WEB") {
    lines.push(
      `Scene: ${d.scene.purpose}. Subject: ${d.scene.subject}. Environment: ${d.scene.environment}.`,
      `Camera: ${d.camera.position}; ${d.camera.behavior}. Lighting: ${d.lighting.join("; ")}. Materials: ${d.materials.join("; ")}.`,
      `Motion: ${d.motion.join("; ")}. Interaction: ${d.interaction.join("; ")}.`,
      `Responsive: ${d.responsive.join("; ")}. Performance: ${d.performance.join("; ")}.`,
      `Fallback: ${d.fallback.join("; ")}. Never claim procedural geometry is a real manufactured product.`,
    );
  } else {
    lines.push(
      `Compose theme tokens: ${d.theme.colorTokens.join(", ")}. Typography: ${d.theme.typography.join(", ")}. Spacing: ${d.theme.spacing.join(", ")}.`,
      `Navigation: ${d.navigation.architecture}; top-level: ${d.navigation.topLevel.join(", ")}.`,
      `Screens: ${d.screens.join(", ")}. Components: ${d.components.join(", ")}.`,
      `Required states: ${d.states.join(", ")}. Accessibility: ${d.accessibility.join("; ")}. Adaptive: ${d.adaptive.join("; ")}.`,
    );
  }

  lines.push(
    `Verification requirements: ${contract.verification.join("; ")}.`,
    "Do not fabricate backend, authentication, payment or persistence functionality. Report unsupported capabilities as blockers.",
  );
  return lines.join("\n").slice(0, MAX_DESIGN_BRIEF_CHARS);
}
