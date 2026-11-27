/**
 * Adaptive task complexity routing.
 *
 * This is a deterministic PRE-ROUTING signal for the existing generation
 * strategy router. It does not decide whether a task is allowed to generate
 * (that remains the intelligence action router's job), does not call a model,
 * and does not change the durable pipeline. It only tells the existing
 * pipeline how much work a request plausibly contains so a small change is
 * not treated like a full rebuild.
 *
 * Classes A-F mirror the platform's task taxonomy. A class is advisory: a
 * complex prompt is never compressed into an inadequate request budget.
 */

export type TaskComplexityClass = "A" | "B" | "C" | "D" | "E" | "F";

export interface TaskComplexityInput {
  prompt: string;
  /** True when the target project already has persisted source. */
  hasProject: boolean;
  /** Existing source paths, when available. */
  paths?: readonly string[];
  /** Model intent action, when the intelligence layer has already classified it. */
  action?: string | null;
}

export interface TaskComplexity {
  class: TaskComplexityClass;
  /** 0-1 confidence in the deterministic signal. */
  confidence: number;
  reasons: string[];
  /** Advisory limits; the pipeline may still spend more when evidence requires it. */
  guidance: {
    planningPass: boolean;
    maxFocusFiles: number;
    preferTargetedDiff: boolean;
    allowParallelBatches: boolean;
  };
}

const CONVERSATIONAL = /^(hi|hello|hey|yo|namaste|thanks|thank you|what is mavly|who are you)\b/iu;
const SMALL_EDIT = /\b(change|fix|tweak|update|make|set|adjust|replace|remove|rename)\b.*\b(color|colour|heading|title|text|label|button|font|padding|margin|spacing|border|icon|link|copy|word)\b/iu;
const SINGLE_PAGE = /\b(add|create|build|make|design)\b.{0,60}\b(login|sign.?in|contact|pricing|about|landing|dashboard|profile|settings|page|route|form)\b/iu;
const MULTI_PAGE = /\b(multi.?page|multiple pages|website|site|storefront|portfolio|restaurant|blog)\b/iu;
const FULLSTACK = /\b(full.?stack|database|auth(entication)?|sign.?up|user accounts|data model|backend|api|payment|persist)\b/iu;
const DEBUG = /\b(debug|error|broken|fails?|crash|regression|bug|not working|fix the build|typescript error)\b/iu;

const CLASS_GUIDANCE: Record<TaskComplexityClass, TaskComplexity["guidance"]> = {
  A: { planningPass: false, maxFocusFiles: 0, preferTargetedDiff: false, allowParallelBatches: false },
  B: { planningPass: false, maxFocusFiles: 4, preferTargetedDiff: true, allowParallelBatches: false },
  C: { planningPass: true, maxFocusFiles: 8, preferTargetedDiff: false, allowParallelBatches: false },
  D: { planningPass: true, maxFocusFiles: 16, preferTargetedDiff: false, allowParallelBatches: true },
  E: { planningPass: true, maxFocusFiles: 24, preferTargetedDiff: false, allowParallelBatches: true },
  F: { planningPass: false, maxFocusFiles: 8, preferTargetedDiff: true, allowParallelBatches: false },
};

export function classifyTaskComplexity(input: TaskComplexityInput): TaskComplexity {
  const prompt = input.prompt.trim();
  const reasons: string[] = [];
  const conversationalAction = input.action === "CHAT" || input.action === "CLARIFY";

  let classification: TaskComplexityClass;
  if (conversationalAction || CONVERSATIONAL.test(prompt)) {
    classification = "A";
    reasons.push(conversationalAction ? "conversational action" : "conversational prompt");
  } else if (DEBUG.test(prompt)) {
    classification = "F";
    reasons.push("debugging signal");
  } else if (SMALL_EDIT.test(prompt) && input.hasProject) {
    classification = "B";
    reasons.push("small targeted modification on existing project");
  } else if (FULLSTACK.test(prompt)) {
    classification = "E";
    reasons.push("backend/auth/data requirement");
  } else if (MULTI_PAGE.test(prompt)) {
    classification = "D";
    reasons.push("multi-page or multi-feature requirement");
  } else if (SINGLE_PAGE.test(prompt)) {
    classification = "C";
    reasons.push("single-page implementation");
  } else {
    classification = input.hasProject ? "B" : "D";
    reasons.push(input.hasProject ? "unclassified existing-project request" : "unclassified new project");
  }

  const confidence = reasons.some((reason) => reason.includes("unclassified")) ? 0.45 : 0.8;
  return { class: classification, confidence, reasons, guidance: { ...CLASS_GUIDANCE[classification] } };
}
