/**
 * Visual QA contract for 3D runs.
 *
 * This module never claims a screenshot or browser render. It defines the
 * evidence that must come from the existing isolated runtime/verification
 * systems before a visual pass can be reported, and it turns failures into a
 * bounded repair instruction for the existing repair path.
 */

export type VisualCheckId =
  | "scene-render"
  | "model-loading"
  | "lighting-camera"
  | "hero-composition"
  | "animation"
  | "scroll"
  | "responsive"
  | "mobile"
  | "console"
  | "assets"
  | "loading"
  | "accessibility"
  | "webgl-fallback";

export interface VisualEvidence {
  check: VisualCheckId;
  passed: boolean;
  source: "runtime-sandbox" | "verification-sandbox" | "static-analysis";
  detail: string;
}

export interface VisualQAResult {
  status: "passed" | "failed" | "unavailable";
  evidence: VisualEvidence[];
  repairInstruction: string | null;
}

export const REQUIRED_VISUAL_CHECKS: readonly VisualCheckId[] = [
  "scene-render",
  "model-loading",
  "lighting-camera",
  "hero-composition",
  "animation",
  "scroll",
  "responsive",
  "mobile",
  "console",
  "assets",
  "loading",
  "accessibility",
  "webgl-fallback",
];

/**
 * Evaluate only real evidence. Static analysis can cover accessibility and
 * fallback source patterns; render/console/mobile checks require a sandbox.
 */
export function evaluateVisualQA(evidence: readonly VisualEvidence[]): VisualQAResult {
  const byCheck = new Map(evidence.map((entry) => [entry.check, entry]));
  const missing = REQUIRED_VISUAL_CHECKS.filter((check) => !byCheck.has(check));
  const failed = evidence.filter((entry) => !entry.passed);
  if (failed.length > 0) {
    return {
      status: "failed",
      evidence: [...evidence],
      repairInstruction: buildRepairInstruction(failed),
    };
  }
  if (missing.length > 0) {
    return {
      status: "unavailable",
      evidence: [...evidence],
      repairInstruction: null,
    };
  }
  return { status: "passed", evidence: [...evidence], repairInstruction: null };
}

function buildRepairInstruction(failed: readonly VisualEvidence[]): string {
  const lines = failed.map((entry) => `- ${entry.check}: ${entry.detail}`);
  return [
    "Targeted 3D visual repair (bounded by the existing repair policy):",
    ...lines,
    "Repair only the responsible existing source files. Do not edit package.json, lockfiles, or add new dependencies.",
  ].join("\n");
}

/** Static source checks that are honest about what they can prove. */
export function staticVisualEvidence(files: readonly { path: string; content: string }[]): VisualEvidence[] {
  const all = files.map((file) => file.content).join("\n");
  const hasReducedMotion = /prefers-reduced-motion|useReducedMotion/i.test(all);
  const hasFallback = /WebGL|fallback|CanvasFallback/i.test(all);
  const hasLazy = /lazy|dynamic\(|Suspense/i.test(all);
  const hasDispose = /dispose\(/i.test(all);
  return [
    {
      check: "accessibility",
      passed: hasReducedMotion,
      source: "static-analysis",
      detail: hasReducedMotion ? "Reduced-motion handling found." : "No prefers-reduced-motion handling found.",
    },
    {
      check: "webgl-fallback",
      passed: hasFallback,
      source: "static-analysis",
      detail: hasFallback ? "WebGL fallback source found." : "No WebGL fallback source found.",
    },
    {
      check: "loading",
      passed: hasLazy,
      source: "static-analysis",
      detail: hasLazy ? "Lazy loading or Suspense found." : "No lazy loading pattern found.",
    },
    {
      check: "assets",
      passed: hasDispose,
      source: "static-analysis",
      detail: hasDispose ? "Three.js disposal found." : "No explicit Three.js resource disposal found.",
    },
  ];
}
