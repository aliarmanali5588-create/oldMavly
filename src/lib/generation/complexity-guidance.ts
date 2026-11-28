/**
 * Execution guidance derived from the deterministic task-complexity signal.
 *
 * The classifier in `task-complexity.ts` is advisory metadata. This module is the
 * missing consumer: it turns a class into a bounded planner/batch instruction and
 * a conservative file-scope hint. It deliberately does NOT change the durable
 * pipeline, credits, provider policy, checkpoints or the worker lease.
 *
 * ⚠️ ONE-WAY RATCHET. A complexity class may only RAISE the effective scope of an
 * independently computed change class, never lower it. A short prompt that says
 * "fix the button colour" must not shrink a request that the scope classifier
 * correctly identified as a full restructure. The reverse is safe: a narrow edit
 * whose prompt also asks for authentication is widened to the full plan.
 */

import type { TaskComplexity, TaskComplexityClass } from "./task-complexity";
import type { ChangeClass } from "@/lib/project-rules/scope";

/** Planner-side file ceiling per complexity class. `0` means no hint. */
export const COMPLEXITY_MAX_FOCUS_FILES: Record<TaskComplexityClass, number> = {
  A: 0,
  B: 4,
  C: 8,
  D: 16,
  E: 24,
  F: 8,
};

const CLASS_RANK: Record<ChangeClass, number> = { simple: 0, medium: 1, major: 2 };

const TASK_CLASS_RANK: Record<TaskComplexityClass, number> = {
  A: 0,
  B: 1,
  C: 2,
  D: 3,
  E: 4,
  F: 2,
};

/** Map a task class to the coarsest change class its signal justifies. */
export function complexityChangeClass(taskClass: TaskComplexityClass): ChangeClass | null {
  if (taskClass === "A") return null;
  if (taskClass === "B" || taskClass === "F") return "simple";
  if (taskClass === "C") return "medium";
  return "major";
}

/**
 * Combine an independently computed change class with the task class.
 * The result is the MAXIMUM of the two, never a downgrade.
 */
export function effectiveChangeClass(
  changeClass: ChangeClass | null | undefined,
  taskClass: TaskComplexityClass,
): ChangeClass | null {
  const fromTask = complexityChangeClass(taskClass);
  if (!changeClass) return fromTask;
  if (!fromTask) return changeClass;
  return CLASS_RANK[changeClass] >= CLASS_RANK[fromTask] ? changeClass : fromTask;
}

/**
 * A bounded, server-authored instruction block for the existing planner call.
 * It never tells the model to skip files the user asked for; it only sets the
 * expected depth and scope so a small change is not planned as a rebuild and a
 * full-stack request is not planned as a single file.
 */
export function renderComplexityGuidance(complexity: TaskComplexity): string {
  const block = renderClassGuidance(complexity);
  /**
   * ⚠️ LOW CONFIDENCE MEANS THE DETERMINISTIC VOCABULARY DID NOT MATCH — often
   * because the request is in a language this module does not lexically cover.
   * The planner/model understands the request, so tell it to preserve the user's
   * language and to prefer the wider scope until the request is understood.
   * This is guidance text only; it never changes the pipeline or the budget.
   */
  if (complexity.confidence >= 0.5) return block;
  return (
    block +
    " This request may be in a language the deterministic classifier does not recognise: preserve the user's original language and intent, and prefer the wider scope when the request is ambiguous."
  );
}

function renderClassGuidance(complexity: TaskComplexity): string {
  const { class: taskClass, guidance, reasons } = complexity;
  const reason = reasons[0] ? ` Signal: ${reasons[0]}.` : "";
  switch (taskClass) {
    case "A":
      return (
        "Task complexity A (conversational): this request does not need a code plan. " +
        "If a file change is genuinely required, plan only the single smallest file that satisfies it." +
        reason
      );
    case "B":
      return (
        `Task complexity B (targeted edit): keep the plan to at most ${guidance.maxFocusFiles} existing files. ` +
        "Reuse existing components and styles; do not introduce new routes, pages or dependencies unless the request names them." +
        reason
      );
    case "C":
      return (
        `Task complexity C (single page/route): keep the plan to at most ${guidance.maxFocusFiles} files and one new surface. ` +
        "Do not plan a multi-page architecture unless the request requires it." +
        reason
      );
    case "D":
      return (
        `Task complexity D (multi-page): plan the routes and shared components explicitly, up to ${guidance.maxFocusFiles} files. ` +
        "Include every route the request names and one consistent navigation model." +
        reason
      );
    case "E":
      return (
        `Task complexity E (full-stack): plan the data model, API surface and authentication requirements explicitly, up to ${guidance.maxFocusFiles} files. ` +
        "Do not reduce this to a static prototype when the request needs persistence." +
        reason
      );
    case "F":
      return (
        `Task complexity F (debug/repair): gather evidence from the named files first and keep the plan to at most ${guidance.maxFocusFiles} files. ` +
        "Change only what the reported failure requires; do not restructure unrelated code." +
        reason
      );
  }
}

/**
 * Class C and below are single-surface tasks: parallel file batches add
 * coordination cost without reducing wall-clock time. Classes D and E are the
 * only ones whose guidance permits parallel work, and even there the current
 * engine executes batches sequentially by design (see agent.ts). This value is
 * recorded as telemetry, not used to bypass the checkpoint state machine.
 */
export function complexityAllowsParallelBatches(complexity: TaskComplexity): boolean {
  return complexity.guidance.allowParallelBatches && TASK_CLASS_RANK[complexity.class] >= 3;
}
