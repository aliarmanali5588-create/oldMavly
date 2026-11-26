import { createBlueprint, renderBlueprintBrief, validateBlueprint } from "./blueprint";
import { build3DFeatureFiles } from "./builder";
import { createCreativeDirection, renderCreativeBrief } from "./creative-director";
import { plan3DAssets, renderAssetBrief } from "./asset-planner";
import { resolveAssetReferences } from "./asset-service";
import { renderExperienceBrief } from "./experience-library";
import { plan3DDependencies } from "./dependency-manager";
import { performanceBudgetFor } from "./performance";
import type { GenerationRequest, StrategyGuidance } from "../types";

/**
 * Premium 3D strategy. Deterministic planning, dependency patching and feature
 * scaffolding happen here; the actual website source still goes through the
 * existing engineering agent and shared verification infrastructure.
 */
export function threeDimensionalStrategy(request: GenerationRequest): StrategyGuidance {
  const direction = createCreativeDirection(request.prompt);
  const blueprintResult = validateBlueprint(createBlueprint(direction, request.imageAssets ?? []));
  if (!blueprintResult.ok) {
    return {
      promptBlock: null,
      files: [],
      metadata: { strategy: "3d", error: "invalid_blueprint" },
    };
  }
  const blueprint = blueprintResult.blueprint;
  const dependencyPlan = plan3DDependencies(request.files);
  const assetPlan = plan3DAssets(blueprint, request.imageAssets ?? []);
  const assetReferences = resolveAssetReferences(assetPlan);
  const budget = performanceBudgetFor(blueprint);
  const built = build3DFeatureFiles(blueprint, assetPlan, dependencyPlan, budget);

  const files = [...built.files];
  if (dependencyPlan.ok && dependencyPlan.manifestContent) {
    const existing = files.find((file) => file.path === "package.json");
    if (existing) existing.content = dependencyPlan.manifestContent;
    else files.push({ path: "package.json", content: dependencyPlan.manifestContent });
  }
  /** The caller merges these files into the baseline before generation. */

  const promptBlock = [
    renderCreativeBrief(direction),
    renderExperienceBrief(direction.category),
    renderBlueprintBrief(blueprint),
    renderAssetBrief(assetPlan),
    assetReferences.ok
      ? `3D ASSET REFERENCES: ${assetReferences.references.length} verified https reference(s) from the existing image stage.`
      : `3D ASSET WARNING: ${assetReferences.unavailable.length} persisted reference(s) failed URL validation; do not invent a replacement URL.`,
    dependencyPlan.ok
      ? `3D DEPENDENCIES: reuse [${dependencyPlan.decisions.filter((d) => d.action === "reuse").map((d) => d.name).join(", ")}]; add [${dependencyPlan.added.join(", ")}]. Installation happens in the isolated customer runtime, not the Mavly platform.`
      : `3D DEPENDENCY WARNING: ${dependencyPlan.reason ?? "unknown dependency problem"}.`,
    "Use motion for component interactions and GSAP for staged timelines where the blueprint calls for them.",
  ].join("\n\n");

  return {
    promptBlock,
    files,
    metadata: {
      ...built.metadata,
      dependencyPlanOk: dependencyPlan.ok,
      dependenciesAdded: dependencyPlan.added.length,
      dependenciesReused: dependencyPlan.decisions.filter((d) => d.action === "reuse").length,
      assetsPlanned: assetPlan.entries.length,
      assetsVerified: assetReferences.references.length,
      assetsUnavailable: assetReferences.unavailable.length,
      lockfilePresent: dependencyPlan.lockfilePresent,
    },
  };
}
