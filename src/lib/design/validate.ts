/** Deterministic validation of a compiled design contract. No model call. */
import type { DesignContract } from "./contract";

export interface DesignValidation {
  ok: boolean;
  errors: string[];
}

export function validateDesignContract(contract: DesignContract): DesignValidation {
  const errors: string[] = [];
  if (!contract.version) errors.push("missing design contract version");
  if (!contract.target) errors.push("missing design target");
  if (!contract.recipeId) errors.push("missing recipe id");
  if (!contract.stabilityKey) errors.push("missing stability key");
  if (!contract.intent.category) errors.push("missing category");

  const d = contract.design;
  if (d.kind === "STANDARD_WEB") {
    if (d.layout.sections.length === 0) errors.push("standard web has no sections");
    if (Object.keys(d.tokens.color).length === 0) errors.push("standard web has no color tokens");
  } else if (d.kind === "IMMERSIVE_3D_WEB") {
    if (d.scene.hierarchy.length === 0) errors.push("3D scene has no hierarchy");
    if (d.fallback.length === 0) errors.push("3D has no fallback");
    if (d.performance.length === 0) errors.push("3D has no performance constraints");
  } else {
    if (d.screens.length === 0) errors.push("Android has no screens");
    if (d.states.length === 0) errors.push("Android has no UI states");
    if (d.accessibility.length === 0) errors.push("Android has no accessibility rules");
  }
  return { ok: errors.length === 0, errors };
}
