/**
 * ═══ UNIFIED PREMIUM DESIGN INTELLIGENCE CONTRACT ══════════════════════════
 *
 * ONE versioned, strongly typed contract shared by all three Mavly output
 * targets. It is produced deterministically from the user's request inside the
 * EXISTING planning call. It never calls a model, never adds a provider request,
 * and never replaces the modality-specific generation strategies.
 *
 * The contract is a specification, not generated source. Each strategy compiles
 * it into its own modality-appropriate guidance:
 *   STANDARD_WEB  → semantic design tokens, layout/component rules, CSS/Tailwind.
 *   IMMERSIVE_3D_WEB → scene, camera, materials, lighting, motion, performance.
 *   ANDROID_APP   → Material 3 / Compose theme, navigation, screen states.
 */

export const DESIGN_CONTRACT_VERSION = 1 as const;

export type DesignTarget = "STANDARD_WEB" | "IMMERSIVE_3D_WEB" | "ANDROID_APP";

export interface DesignIntent {
  category: string;
  audience: string;
  brandTone: string[];
  requirements: string[];
  explicitPreferences: string[];
  locale: { code: string; direction: "ltr" | "rtl" };
  accessibility: string[];
  performance: string[];
}

export interface StandardWebDesign {
  kind: "STANDARD_WEB";
  tokens: {
    color: Record<string, string>;
    typography: Record<string, string>;
    spacing: Record<string, string>;
    radius: string;
    elevation: string;
    containerWidth: string;
  };
  layout: {
    hero: string;
    sections: string[];
    navigation: string;
    footer: string;
    responsive: string[];
  };
  components: string[];
  interactions: string[];
}

export interface Immersive3DWebDesign {
  kind: "IMMERSIVE_3D_WEB";
  scene: {
    purpose: string;
    subject: string;
    hierarchy: string[];
    environment: string;
  };
  camera: { position: string; behavior: string };
  lighting: string[];
  materials: string[];
  motion: string[];
  interaction: string[];
  responsive: string[];
  performance: string[];
  fallback: string[];
}

export interface AndroidAppDesign {
  kind: "ANDROID_APP";
  theme: {
    colorTokens: string[];
    typography: string[];
    spacing: string[];
    shapes: string[];
  };
  navigation: { architecture: string; topLevel: string[] };
  screens: string[];
  components: string[];
  states: string[];
  accessibility: string[];
  adaptive: string[];
}

export type ModalityDesign = StandardWebDesign | Immersive3DWebDesign | AndroidAppDesign;

export interface DesignContract {
  version: typeof DESIGN_CONTRACT_VERSION;
  target: DesignTarget;
  intent: DesignIntent;
  recipeId: string;
  design: ModalityDesign;
  verification: string[];
  /** Stable across retries and edits unless the user authorizes a redesign. */
  stabilityKey: string;
}

/** Resolve the ONE target that owns a generation request. */
export function resolveDesignTarget(input: {
  projectType: "website" | "android";
  generationMode: "standard" | "3d";
}): DesignTarget {
  if (input.projectType === "android") return "ANDROID_APP";
  return input.generationMode === "3d" ? "IMMERSIVE_3D_WEB" : "STANDARD_WEB";
}
