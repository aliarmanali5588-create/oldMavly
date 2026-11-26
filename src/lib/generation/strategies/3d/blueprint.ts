import type { CreativeDirection } from "./creative-director";

export interface BlueprintSection {
  id: string;
  purpose: string;
  threeD: boolean;
}

export interface ThreeDBlueprint {
  version: 1;
  category: CreativeDirection["category"];
  sections: BlueprintSection[];
  scenes: { id: string; kind: "hero" | "showcase" | "environment" | "interaction"; path: string }[];
  assets: { path: string; source: "procedural" | "persisted-image" | "user-model"; url?: string }[];
  camera: { position: [number, number, number]; fov: number; behavior: string };
  lighting: { preset: string; key: [number, number, number]; intensity: number };
  materials: string[];
  motion: { library: "motion" | "gsap" | "both"; timeline: string; reducedMotionFallback: string };
  interactions: string[];
  responsive: { mobileScene: string; fallback: string };
  loading: { strategy: "lazy"; placeholder: string };
  accessibility: string[];
  performance: { maxDpr: [number, number]; disposeResources: true; lazyScenes: true };
}

const MAX_SECTIONS = 8;
const MAX_SCENES = 6;
const MAX_ASSETS = 12;

function bounded<T>(values: readonly T[], max: number): T[] {
  return values.slice(0, max);
}

/** Build a machine-readable blueprint from the deterministic creative plan. */
export function createBlueprint(
  direction: CreativeDirection,
  imageAssets: readonly { path: string; url: string }[] = [],
): ThreeDBlueprint {
  const sections = bounded(direction.sections, MAX_SECTIONS).map((label, index) => ({
    id: label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `section-${index + 1}`,
    purpose: label,
    threeD: index === 0 || direction.scrollInteractions.some((value) => label.includes(value.split(" ")[0] ?? "")),
  }));
  const scenes = [
    { id: "hero", kind: "hero" as const, path: "src/features/3d/scenes/HeroScene.tsx" },
    { id: "detail", kind: "showcase" as const, path: "src/features/3d/product-showcases/ProductShowcase.tsx" },
    { id: "environment", kind: "environment" as const, path: "src/features/3d/scenes/Environment.tsx" },
  ];
  const assets = bounded(imageAssets, MAX_ASSETS).map((asset) => ({
    path: asset.path,
    source: "persisted-image" as const,
    url: asset.url,
  }));
  return {
    version: 1,
    category: direction.category,
    sections,
    scenes,
    assets,
    camera: {
      position: [0, 1.4, 5],
      fov: 42,
      behavior: direction.camera,
    },
    lighting: {
      preset: direction.lighting,
      key: [4, 6, 4],
      intensity: 1.15,
    },
    materials: direction.materials,
    motion: {
      library: direction.choreography.includes("GSAP") ? "both" : "motion",
      timeline: direction.choreography,
      reducedMotionFallback: "Render one static frame with full content and controls.",
    },
    interactions: bounded(direction.scrollInteractions, 6),
    responsive: {
      mobileScene: "Reduced-detail scene with disabled post-processing and capped DPR.",
      fallback: direction.accessibility[1] ?? "Static composition preserving all content.",
    },
    loading: { strategy: "lazy", placeholder: "Static hero composition with the same layout and copy." },
    accessibility: direction.accessibility,
    performance: { maxDpr: [1, 1.5], disposeResources: true, lazyScenes: true },
  };
}

/** Strict validation; a malformed blueprint fails closed before code is written. */
export function validateBlueprint(value: unknown): { ok: true; blueprint: ThreeDBlueprint } | { ok: false; error: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) return { ok: false, error: "Blueprint must be an object." };
  const b = value as Partial<ThreeDBlueprint>;
  if (b.version !== 1) return { ok: false, error: "Unsupported blueprint version." };
  if (!b.category || typeof b.category !== "string") return { ok: false, error: "Blueprint category is required." };
  if (!Array.isArray(b.sections) || b.sections.length === 0 || b.sections.length > MAX_SECTIONS) {
    return { ok: false, error: `Blueprint must have 1..${MAX_SECTIONS} sections.` };
  }
  for (const section of b.sections) {
    if (!section || typeof section.id !== "string" || typeof section.purpose !== "string" || typeof section.threeD !== "boolean") {
      return { ok: false, error: "Every blueprint section needs id, purpose and threeD." };
    }
  }
  if (!Array.isArray(b.scenes) || b.scenes.length === 0 || b.scenes.length > MAX_SCENES) {
    return { ok: false, error: `Blueprint must have 1..${MAX_SCENES} scenes.` };
  }
  for (const scene of b.scenes) {
    if (!scene || typeof scene.id !== "string" || typeof scene.path !== "string" || !/^src\/features\/3d\//.test(scene.path)) {
      return { ok: false, error: "Every 3D scene must live under src/features/3d/." };
    }
  }
  if (!Array.isArray(b.assets) || b.assets.length > MAX_ASSETS) return { ok: false, error: "Blueprint asset list is invalid." };
  for (const asset of b.assets) {
    if (!asset || typeof asset.path !== "string" || !["procedural", "persisted-image", "user-model"].includes(asset.source)) {
      return { ok: false, error: "Blueprint asset source is invalid." };
    }
    if (asset.source === "persisted-image" && (typeof asset.url !== "string" || !/^https:\/\//.test(asset.url))) {
      return { ok: false, error: "Persisted image assets require an https URL." };
    }
  }
  if (!b.camera || !Array.isArray(b.camera.position) || b.camera.position.length !== 3 || typeof b.camera.fov !== "number") {
    return { ok: false, error: "Blueprint camera is invalid." };
  }
  if (!b.lighting || typeof b.lighting.preset !== "string" || typeof b.lighting.intensity !== "number") {
    return { ok: false, error: "Blueprint lighting is invalid." };
  }
  if (!b.motion || !["motion", "gsap", "both"].includes(b.motion.library)) return { ok: false, error: "Blueprint motion is invalid." };
  if (!b.loading || b.loading.strategy !== "lazy") return { ok: false, error: "3D scenes must use lazy loading." };
  if (!b.performance || b.performance.lazyScenes !== true || b.performance.disposeResources !== true) {
    return { ok: false, error: "Blueprint performance contract is invalid." };
  }
  return { ok: true, blueprint: b as ThreeDBlueprint };
}

export function renderBlueprintBrief(blueprint: ThreeDBlueprint): string {
  return [
    "VALIDATED 3D BLUEPRINT (server-authored):",
    `Category: ${blueprint.category}.`,
    `Sections: ${blueprint.sections.map((s) => `${s.id}${s.threeD ? " [3D]" : ""}`).join(", ")}.`,
    `Scenes: ${blueprint.scenes.map((s) => `${s.id} -> ${s.path}`).join("; ")}.`,
    `Assets: ${blueprint.assets.map((a) => `${a.path} (${a.source})`).join("; ")}.`,
    `Camera: ${JSON.stringify(blueprint.camera)}.`,
    `Lighting: ${JSON.stringify(blueprint.lighting)}.`,
    `Materials: ${blueprint.materials.join(", ")}.`,
    `Motion: ${JSON.stringify(blueprint.motion)}.`,
    `Interactions: ${blueprint.interactions.join(", ")}.`,
    `Responsive: ${JSON.stringify(blueprint.responsive)}.`,
    `Loading: ${JSON.stringify(blueprint.loading)}.`,
    `Accessibility: ${blueprint.accessibility.join(" ")}.`,
    `Performance: ${JSON.stringify(blueprint.performance)}.`,
  ].join("\n");
}
