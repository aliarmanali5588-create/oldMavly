import type { ThreeDBlueprint } from "./blueprint";

export interface AssetPlanEntry {
  path: string;
  kind: "texture" | "background" | "supporting-graphic" | "product-image" | "procedural-model" | "environment";
  source: "persisted-image" | "procedural";
  url?: string;
  prompt?: string;
  alt: string;
}

export interface AssetPlan {
  entries: AssetPlanEntry[];
  /** Explicit truth about what is not a 3D model. */
  notes: string[];
}

const TEXTURE_EXTENSIONS = /\.(png|jpe?g|webp|avif)$/i;

/**
 * Plan assets from the validated blueprint and the persisted URLs supplied by
 * the existing image stage. A 2D image is never presented as a GLB/GLTF model;
 * real geometry comes from procedural Three.js objects or a user-supplied model
 * attachment that the caller has already verified through existing ownership.
 */
export function plan3DAssets(
  blueprint: ThreeDBlueprint,
  imageAssets: readonly { path: string; url: string; alt?: string }[] = [],
): AssetPlan {
  const entries: AssetPlanEntry[] = [];
  for (const asset of blueprint.assets) {
    if (asset.source === "persisted-image" && asset.url) {
      const kind = TEXTURE_EXTENSIONS.test(asset.path)
        ? "texture"
        : /product|hero/i.test(asset.path)
          ? "product-image"
          : "supporting-graphic";
      entries.push({
        path: asset.path,
        kind,
        source: "persisted-image",
        url: asset.url,
        alt: imageAssets.find((image) => image.url === asset.url)?.alt ?? "Supporting visual for the 3D experience",
      });
    } else {
      entries.push({
        path: asset.path,
        kind: /environment/.test(asset.path) ? "environment" : "procedural-model",
        source: "procedural",
        alt: "Procedural 3D geometry rendered by Three.js",
      });
    }
  }
  return {
    entries,
    notes: [
      "Generated 2D images are textures/backgrounds only, never actual 3D models.",
      "Procedural geometry uses Three.js primitives and needs no binary asset.",
      "No remote GLB/GLTF URL is invented; unverified model attachments are reference material only.",
    ],
  };
}

export function renderAssetBrief(plan: AssetPlan): string {
  return [
    "3D ASSET PLAN (server-authored):",
    ...plan.entries.map((entry) => `- ${entry.path}: ${entry.kind} (${entry.source}${entry.url ? `, ${entry.url}` : ""})`),
    ...plan.notes.map((note) => `Note: ${note}`),
  ].join("\n");
}
