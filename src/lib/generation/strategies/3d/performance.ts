import type { ThreeDBlueprint } from "./blueprint";

export interface PerformanceBudget {
  maxDpr: [number, number];
  lazyScenes: boolean;
  disposeResources: boolean;
  mobileDetail: "reduced";
  maxGenerated3DFiles: number;
  max3DSourceBytes: number;
}

export const DEFAULT_PERFORMANCE_BUDGET: PerformanceBudget = {
  maxDpr: [1, 1.5],
  lazyScenes: true,
  disposeResources: true,
  mobileDetail: "reduced",
  maxGenerated3DFiles: 16,
  max3DSourceBytes: 160_000,
};

export function performanceBudgetFor(blueprint: ThreeDBlueprint): PerformanceBudget {
  return {
    ...DEFAULT_PERFORMANCE_BUDGET,
    maxDpr: blueprint.performance.maxDpr,
    lazyScenes: blueprint.performance.lazyScenes,
    disposeResources: blueprint.performance.disposeResources,
  };
}

export interface PerformanceCheck {
  ok: boolean;
  reason?: string;
  fileCount: number;
  bytes: number;
}

/** Deterministic budget check over generated 3D source only. */
export function checkPerformanceBudget(
  files: readonly { path: string; content: string }[],
  budget: PerformanceBudget,
): PerformanceCheck {
  const threeDFiles = files.filter((file) => file.path.startsWith("src/features/3d/"));
  const bytes = threeDFiles.reduce((sum, file) => sum + Buffer.byteLength(file.content, "utf8"), 0);
  if (threeDFiles.length > budget.maxGenerated3DFiles) {
    return { ok: false, reason: `Too many 3D source files (${threeDFiles.length}).`, fileCount: threeDFiles.length, bytes };
  }
  if (bytes > budget.max3DSourceBytes) {
    return { ok: false, reason: `3D source exceeds ${budget.max3DSourceBytes} bytes.`, fileCount: threeDFiles.length, bytes };
  }
  return { ok: true, fileCount: threeDFiles.length, bytes };
}
