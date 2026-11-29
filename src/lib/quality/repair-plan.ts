/**
 * ═══ LAYER D — REPAIR PLANNING ═══════════════════════════════════════════════
 *
 * Turns failed checks into bounded, owned, role-assigned repair tasks.
 *
 * ═══⚠️ THIS MODULE DOES NOT GENERATE CODE. THAT IS THE POINT ════════════════
 *
 * There is already a repair path in `src/lib/sandbox/repair.ts` that calls
 * `chatCompletion` directly. That is a second generation path, and this module
 * deliberately does not extend it. A repair plan produced here names the defect,
 * the files, the role and the acceptance criteria — and then hands off to the
 * existing engine. Layer D coordinates; it does not write source.
 *
 * ═══⚠️ NOT EVERY FAILURE IS REPAIRABLE BY A MODEL ═══════════════════════════
 *
 * Three categories, and conflating them is how a repair loop burns money and
 * changes nothing:
 *
 *   - CODE DEFECT      → a model editing source can plausibly fix it.
 *   - ENVIRONMENT      → the sandbox was down, the install failed. Editing source
 *                        cannot fix it, and attempting to is pure waste.
 *   - HUMAN REQUIRED   → a leaked credential. The key is compromised; deleting the
 *                        line does not un-leak it.
 *
 * `repairabilityOf` decides, and the default for anything unrecognised is
 * `environment` — refuse rather than spend.
 *
 * Pure. No I/O, no model calls.
 */

import type { CheckType, QualityCheckResult, Severity } from "./contracts";
import { severityRank } from "./contracts";
import type { AgentRole } from "@/lib/intelligence/agent-roles";

export const REPAIR_PLAN_VERSION = 1 as const;

/* ═══════════════════════════════════════════════════════════════════════════
 * LIMITS
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ THESE MATCH THE EXISTING SANDBOX POLICY, THEY DO NOT REPLACE IT.
 * `state.ts` already defines `VERIFICATION_DEFAULT_MAX_REPAIRS = 1` and
 * `VERIFICATION_HARD_MAX_REPAIRS = 2`. Layer D reuses those ceilings so there is
 * one answer to "how many repairs are allowed", not two.
 */
export const MAX_REPAIR_ROUNDS = 2;
export const MAX_ATTEMPTS_PER_DEFECT = 2;
export const MAX_DEFECTS_PER_CYCLE = 8;

/* ═══════════════════════════════════════════════════════════════════════════
 * REPAIRABILITY
 * ═══════════════════════════════════════════════════════════════════════════ */

export const REPAIRABILITY = ["code_defect", "environment", "human_required"] as const;
export type Repairability = (typeof REPAIRABILITY)[number];

/**
 * Which check failures a source edit can plausibly fix.
 *
 * ⚠️ `build` AND `runtime_startup` ARE ABSENT ON PURPOSE. A build failure in this
 * pipeline is overwhelmingly an install or dependency-resolution problem, and the
 * existing `REPAIRABLE_ERROR_CLASSES` in `state.ts` already makes that judgement
 * for the sandbox path. Layer D does not overrule it.
 */
const CODE_DEFECT_CHECKS: readonly CheckType[] = [
  "source_contract",
  "dependency",
  "type_structure",
  "api_integration",
  "responsive",
  "visual",
  "accessibility",
];

export interface RepairabilityVerdict {
  repairability: Repairability;
  reason: string;
}

/**
 * Decide whether a failed check may be handed to a repair agent.
 *
 * ⚠️ UNRECOGNISED FAILURES DEFAULT TO `environment`. Refusing to spend a model
 * call on a problem we do not understand is the cheaper and more honest error.
 */
export function repairabilityOf(result: QualityCheckResult): RepairabilityVerdict {
  // ── A blocked or unsupported check is not a code defect ───────────────────
  if (result.status === "BLOCKED" || result.status === "NOT_SUPPORTED") {
    return { repairability: "environment", reason: "check_could_not_run" };
  }

  if (result.status !== "FAILED") {
    return { repairability: "environment", reason: "not_a_failure" };
  }

  // ── A leaked credential always needs a human ──────────────────────────────
  if (result.checkType === "security" && result.severity === "critical") {
    return {
      repairability: "human_required",
      reason: "critical_credential_exposure_cannot_be_undone_by_editing_source",
    };
  }

  if (CODE_DEFECT_CHECKS.includes(result.checkType)) {
    return { repairability: "code_defect", reason: `check=${result.checkType}` };
  }

  return { repairability: "environment", reason: `check=${result.checkType}_not_model_repairable` };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * ROLE SELECTION
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ THIS REUSES LAYER B'S ROLE VOCABULARY. There is no second role system.
 *
 * Layer B has five roles: planner, architect, coder, reviewer, tester. The
 * frontend/backend split is a SURFACE decision made by `coder-routing.ts`, not a
 * separate role — so a layout defect and an API defect both go to `coder`, and the
 * existing routing decides which model handles it.
 */
export function repairRoleFor(result: QualityCheckResult): AgentRole {
  switch (result.checkType) {
    case "source_contract":
      // A missing entry point or a contract mismatch is an architecture question.
      return "architect";
    case "dependency":
    case "type_structure":
    case "api_integration":
    case "responsive":
    case "visual":
    case "accessibility":
      return "coder";
    case "security":
      return "architect";
    case "build":
    case "runtime_startup":
      return "coder";
    default:
      return "coder";
  }
}

/* ═══════════════════════════════════════════════════════════════════════════
 * REPAIR TASK
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface RepairTask {
  schemaVersion: typeof REPAIR_PLAN_VERSION;
  repairId: string;
  parentRunId: string;
  /** The verification attempt whose failure produced this task. */
  verificationAttemptId: string;
  /** The check that failed. */
  sourceCheckId: string;
  checkType: CheckType;
  severity: Severity;
  /** What is wrong, in terms a repair agent can act on. */
  defect: string;
  /** Bounded evidence lines. Never file content, never a secret. */
  evidence: string[];
  /** The files this repair is allowed to touch. Ownership scope. */
  ownedPaths: string[];
  /** What the repair must achieve for re-verification to pass. */
  acceptanceCriteria: string[];
  role: AgentRole;
  maxAttempts: number;
  /** The checks that must pass after the repair. */
  requiredChecks: CheckType[];
  /** The revision the defect was observed on. */
  basedOnRevision: string;
  /** True when a human must act before any automatic repair. */
  requiresHuman: boolean;
  /** Why automatic repair is refused, when it is. */
  refusalReason: string | null;
}

export interface RepairPlanInput {
  runId: string;
  verificationAttemptId: string;
  projectRevision: string;
  results: readonly QualityCheckResult[];
  /** Files the generation engine is authorized to write. */
  authorizedPaths: readonly string[];
  /** Defects already attempted, by fingerprint, to stop repeat work. */
  attemptedFingerprints?: readonly string[];
  /** How many rounds have already run. */
  roundsCompleted?: number;
}

export interface RepairPlan {
  schemaVersion: typeof REPAIR_PLAN_VERSION;
  tasks: RepairTask[];
  /** Failures that will not be repaired, with the reason. */
  refused: { checkId: string; reason: string; requiresHuman: boolean }[];
  /** True when the round budget is spent. */
  budgetExhausted: boolean;
  reason: string;
}

/**
 * ⚠️ THE FINGERPRINT IS WHAT STOPS THE LOOP.
 *
 * A repair that produces the same failure twice is not converging. The fingerprint
 * is check type + severity + the sorted affected paths, so a second attempt at the
 * same defect on the same files is recognisable and refused. This mirrors
 * `repairFailureFingerprint` in `sandbox/repair.ts` without duplicating its format.
 */
export function repairFingerprint(result: QualityCheckResult): string {
  const paths = [...result.affectedFiles].sort().join(",");
  return `${result.checkType}|${result.severity}|${paths}`.slice(0, 200);
}

/**
 * Build a bounded repair plan from failed checks.
 *
 * ⚠️ ORDERING IS BY SEVERITY, THEN BY CHECK ORDER. A critical source-contract
 * failure must be repaired before a low-severity URL warning, because the second
 * repair is wasted work if the app does not start.
 */
export function buildRepairPlan(input: RepairPlanInput): RepairPlan {
  const rounds = input.roundsCompleted ?? 0;
  const attempted = new Set(input.attemptedFingerprints ?? []);

  if (rounds >= MAX_REPAIR_ROUNDS) {
    return {
      schemaVersion: REPAIR_PLAN_VERSION,
      tasks: [],
      refused: [],
      budgetExhausted: true,
      reason: `repair_rounds_exhausted=${rounds}/${MAX_REPAIR_ROUNDS}`,
    };
  }

  const failed = input.results.filter((result) => result.status === "FAILED");
  const refused: RepairPlan["refused"] = [];
  const candidates: RepairTask[] = [];

  const ordered = [...failed].sort((a, b) => {
    const bySeverity = severityRank(b.severity) - severityRank(a.severity);
    if (bySeverity !== 0) return bySeverity;
    return a.checkType < b.checkType ? -1 : a.checkType > b.checkType ? 1 : 0;
  });

  for (const result of ordered) {
    if (candidates.length >= MAX_DEFECTS_PER_CYCLE) {
      refused.push({
        checkId: result.checkId,
        reason: "defect_budget_exhausted",
        requiresHuman: false,
      });
      continue;
    }

    const verdict = repairabilityOf(result);

    if (verdict.repairability === "human_required") {
      refused.push({
        checkId: result.checkId,
        reason: verdict.reason,
        requiresHuman: true,
      });
      continue;
    }

    if (verdict.repairability === "environment") {
      refused.push({
        checkId: result.checkId,
        reason: verdict.reason,
        requiresHuman: false,
      });
      continue;
    }

    const fingerprint = repairFingerprint(result);
    if (attempted.has(fingerprint)) {
      refused.push({
        checkId: result.checkId,
        reason: "duplicate_failure_already_attempted",
        requiresHuman: false,
      });
      continue;
    }

    /**
     * ⚠️ OWNERSHIP IS INTERSECTED WITH THE AUTHORIZED SET. A repair may only touch
     * files the generation engine is allowed to write. If the failing check names
     * no file, the repair has no safe scope and is refused rather than given the
     * whole project.
     */
    const ownedPaths = result.affectedFiles
      .filter((path) => input.authorizedPaths.includes(path))
      .slice(0, 5);

    if (ownedPaths.length === 0) {
      refused.push({
        checkId: result.checkId,
        reason: "no_owned_paths_within_authorized_scope",
        requiresHuman: false,
      });
      continue;
    }

    candidates.push({
      schemaVersion: REPAIR_PLAN_VERSION,
      repairId: `${input.verificationAttemptId}:repair:${result.checkType}`,
      parentRunId: input.runId,
      verificationAttemptId: input.verificationAttemptId,
      sourceCheckId: result.checkId,
      checkType: result.checkType,
      severity: result.severity,
      defect: result.summary,
      evidence: [
        ...(result.failureDetails ? result.failureDetails.split("\n").slice(0, 6) : []),
        ...result.limitations.slice(0, 3),
      ].map((line) => line.slice(0, 300)),
      ownedPaths,
      acceptanceCriteria: acceptanceCriteriaFor(result),
      role: repairRoleFor(result),
      maxAttempts: MAX_ATTEMPTS_PER_DEFECT,
      requiredChecks: requiredChecksFor(result),
      basedOnRevision: input.projectRevision,
      requiresHuman: false,
      refusalReason: null,
    });
  }

  /**
   * ⚠️ OVERLAPPING OWNERSHIP FORCES SEQUENTIAL EXECUTION. Two repair tasks that
   * both own `app/page.tsx` cannot run in parallel — the second would overwrite
   * the first. Layer B's `file-ownership.ts` already has this rule; this flag is
   * what the caller passes to it.
   */
  const overlapping = hasOverlappingOwnership(candidates);

  return {
    schemaVersion: REPAIR_PLAN_VERSION,
    tasks: candidates,
    refused,
    budgetExhausted: false,
    reason: [
      `failed=${failed.length}`,
      `planned=${candidates.length}`,
      `refused=${refused.length}`,
      overlapping ? "sequential_required" : "parallel_safe",
    ].join(";"),
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * HELPERS
 * ═══════════════════════════════════════════════════════════════════════════ */

/** What the repair must achieve for the check to pass on re-verification. */
function acceptanceCriteriaFor(result: QualityCheckResult): string[] {
  switch (result.checkType) {
    case "source_contract":
      return [
        "Every required path exists and is non-empty.",
        "package.json parses as a JSON object.",
        "No file is written outside the authorized set.",
      ];
    case "dependency":
      return [
        "Every internal import resolves to a file in the project.",
        "Every imported package is declared in package.json.",
      ];
    case "type_structure":
      return ["The type check exits zero with no errors."];
    case "api_integration":
      return ["The declared API routes respond on the expected paths."];
    case "responsive":
      return ["No horizontal overflow at mobile, tablet or desktop width."];
    case "visual":
      return ["The rendered page matches the acceptance criteria."];
    case "accessibility":
      return ["No critical accessibility violation is reported."];
    default:
      return ["The failing check passes on the repaired revision."];
  }
}

/**
 * ⚠️ THE FAILED CHECK IS ALWAYS RE-RUN, AND SO ARE THE CHECKS ITS FIX COULD BREAK.
 * A dependency fix can change the build; a source-contract fix can change
 * everything. Re-running only the failed check is how a repair "succeeds" while
 * breaking something else.
 */
function requiredChecksFor(result: QualityCheckResult): CheckType[] {
  const required = new Set<CheckType>([result.checkType, "source_contract", "security"]);
  if (result.checkType === "dependency" || result.checkType === "source_contract") {
    required.add("build");
  }
  return [...required];
}

export function hasOverlappingOwnership(tasks: readonly RepairTask[]): boolean {
  const seen = new Set<string>();
  for (const task of tasks) {
    for (const path of task.ownedPaths) {
      if (seen.has(path)) return true;
      seen.add(path);
    }
  }
  return false;
}

/**
 * Group repair tasks so that no two tasks in a group share a file.
 *
 * ⚠️ GREEDY AND CONSERVATIVE, matching Layer B's `file-ownership.ts` approach: an
 * uncertain overlap resolves to sequential, never to parallel.
 */
export function groupRepairTasks(tasks: readonly RepairTask[]): RepairTask[][] {
  const groups: RepairTask[][] = [];
  for (const task of tasks) {
    let placed = false;
    for (const group of groups) {
      const owned = new Set(group.flatMap((member) => member.ownedPaths));
      if (task.ownedPaths.every((path) => !owned.has(path))) {
        group.push(task);
        placed = true;
        break;
      }
    }
    if (!placed) groups.push([task]);
  }
  return groups;
}
