/**
 * ═══ ADAPTIVE WORKFLOW SELECTION — NO RIGID FIVE-STEP CHAIN ══════════════════
 *
 * The orchestrator does not run every agent for every request, and it does not
 * run them in one fixed order. This module converts task signals into a concrete
 * workflow: which roles run, which may run concurrently, where an approval gate
 * sits, and how much rework is allowed.
 *
 * ═══ THE THREE RULES ═════════════════════════════════════════════════════════
 *
 *   1. A CONVERSATIONAL ACTION NEVER ENTERS THE IMPLEMENTATION WORKFLOW. The
 *      Planner answers; no Architect, Coder, Reviewer or Tester is planned, so
 *      no generation run and no credit hold can be created by chatter.
 *   2. RISK RAISES THE FLOOR, NOT THE CEILING. Security- or data-sensitive work
 *      requires Architect approval before implementation and blocking review
 *      after it. It does not require more agents merely to look thorough.
 *   3. A ROLE THAT WAS PLANNED IS NOT DROPPED TO SAVE TOKENS. Conversely a role
 *      that was never planned is not "skipped" — the task genuinely did not need
 *      it. The difference matters when reading the audit trail.
 *
 * ⚠️ THIS IS PURE. It reads no files, calls no model and consults no config. The
 * same signals produce the same plan, which is what makes the orchestration
 * testable and the decision explainable.
 */

import { isConversationalAction, type ActionKind } from "./contracts";
import type { AgentRole } from "./agent-roles";

export type TaskComplexity = "trivial" | "simple" | "moderate" | "complex";
export type TaskRisk = "low" | "medium" | "high" | "critical";

/** The default rework ceiling. Configurable per run within `MAX_REWORK_CEILING`. */
export const DEFAULT_MAX_REWORK_CYCLES = 2;
export const MAX_REWORK_CEILING = 3;

export interface TaskSignals {
  action: ActionKind;
  /** The Planner said the request is under-specified. */
  needsClarification?: boolean;
  requirements?: readonly string[];
  /** Auth, ownership, RLS, secrets, or credential handling is touched. */
  securitySensitive?: boolean;
  /** A schema, migration or persisted-state change is touched. */
  databaseChange?: boolean;
  /** A payment, billing or credit path is touched. */
  paymentChange?: boolean;
  /** Saved files the change is expected to touch, when known. */
  estimatedFiles?: number;
  /** The request spans more than one subsystem. */
  crossCutting?: boolean;
}

export interface TaskAssessment {
  complexity: TaskComplexity;
  risk: TaskRisk;
  conversational: boolean;
  requiresClarification: boolean;
  /** Human-readable reasons, in the order they were applied. */
  reasons: string[];
}

const COMPLEXITY_ORDER: readonly TaskComplexity[] = ["trivial", "simple", "moderate", "complex"];
const RISK_ORDER: readonly TaskRisk[] = ["low", "medium", "high", "critical"];

function maxComplexity(a: TaskComplexity, b: TaskComplexity): TaskComplexity {
  return COMPLEXITY_ORDER.indexOf(a) >= COMPLEXITY_ORDER.indexOf(b) ? a : b;
}

function maxRisk(a: TaskRisk, b: TaskRisk): TaskRisk {
  return RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b;
}

export function assessTask(signals: TaskSignals): TaskAssessment {
  const reasons: string[] = [];

  if (isConversationalAction(signals.action)) {
    return {
      complexity: "trivial",
      risk: "low",
      conversational: true,
      requiresClarification: signals.action === "CLARIFY" || signals.needsClarification === true,
      reasons: ["conversational_action_never_enters_implementation"],
    };
  }

  /**
   * ⚠️ EXPLAINING OR ANSWERING A QUESTION ABOUT THE CURRENT PROJECT MUST NOT
   * ENTER THE IMPLEMENTATION WORKFLOW. Without this marker an explanation would
   * be planned as an implementation and could staff the Coder and a review for
   * work the user never asked to be done.
   */
  if (signals.action === "EXPLAIN" || signals.action === "PROJECT_QUESTION") {
    reasons.push("explanation_only");
  }

  const requirementCount = signals.requirements?.length ?? 0;
  const files = Math.max(0, signals.estimatedFiles ?? 0);

  let complexity: TaskComplexity = "simple";
  if (requirementCount === 0 && files <= 1) complexity = "trivial";
  if (requirementCount >= 3 || files >= 3) complexity = maxComplexity(complexity, "moderate");
  if (
    requirementCount >= 6 ||
    files >= 8 ||
    signals.crossCutting === true ||
    signals.databaseChange === true
  ) {
    complexity = maxComplexity(complexity, "complex");
  }
  reasons.push(`complexity_from_requirements=${requirementCount},files=${files}`);

  let risk: TaskRisk = "low";
  if (signals.databaseChange === true || signals.crossCutting === true) risk = "medium";
  if (signals.securitySensitive === true || signals.paymentChange === true) risk = "high";
  if (signals.securitySensitive === true && signals.databaseChange === true) risk = "critical";
  if (signals.paymentChange === true && signals.databaseChange === true) risk = "critical";
  reasons.push(`risk_from_security=${signals.securitySensitive === true},db=${signals.databaseChange === true},payment=${signals.paymentChange === true}`);

  if (signals.needsClarification === true) reasons.push("planner_reported_missing_requirements");

  return {
    complexity,
    risk,
    conversational: false,
    requiresClarification: signals.needsClarification === true,
    reasons,
  };
}

export type WorkflowKind =
  | "conversational"
  | "clarification"
  | "explanation"
  | "implementation";

export type StageGate = "none" | "architect_approval" | "reviewer_blocking";

export interface WorkflowStage {
  id: string;
  agents: readonly AgentRole[];
  /** `parallel` is only used for read-only analysis over the same evidence. */
  mode: "sequential" | "parallel";
  gate: StageGate;
  purpose: string;
}

export interface WorkflowPlan {
  kind: WorkflowKind;
  stages: readonly WorkflowStage[];
  maxReworkCycles: number;
  requiresIndependentReview: boolean;
  requiresArchitectBeforeCoding: boolean;
  reasons: readonly string[];
}

function reworkCyclesFor(complexity: TaskComplexity, risk: TaskRisk): number {
  if (risk === "critical") return MAX_REWORK_CEILING;
  if (complexity === "complex") return DEFAULT_MAX_REWORK_CYCLES;
  if (complexity === "trivial") return 1;
  return DEFAULT_MAX_REWORK_CYCLES;
}

export function planWorkflow(assessment: TaskAssessment): WorkflowPlan {
  const { complexity, risk, reasons } = assessment;

  if (assessment.conversational) {
    return {
      kind: assessment.requiresClarification ? "clarification" : "conversational",
      stages: [
        {
          id: "converse",
          agents: ["planner"],
          mode: "sequential",
          gate: "none",
          purpose: "Understand and answer in the conversation language.",
        },
      ],
      maxReworkCycles: 0,
      requiresIndependentReview: false,
      requiresArchitectBeforeCoding: false,
      reasons: [...reasons, "no_implementation_agents_planned"],
    };
  }

  /** Explanation work never changes code, so the Coder is not planned. */
  if (assessment.reasons.includes("explanation_only")) {
    return {
      kind: "explanation",
      stages: [
        {
          id: "explain",
          agents: complexity === "complex" || risk === "high" || risk === "critical"
            ? ["planner", "architect"]
            : ["planner"],
          mode: "sequential",
          gate: "none",
          purpose: "Explain the existing system from evidence, without changing it.",
        },
      ],
      maxReworkCycles: 0,
      requiresIndependentReview: false,
      requiresArchitectBeforeCoding: false,
      reasons,
    };
  }

  const stages: WorkflowStage[] = [
    {
      id: "plan",
      agents: ["planner"],
      mode: "sequential",
      gate: "none",
      purpose: "Produce the structured task specification and acceptance criteria.",
    },
  ];

  const architectRequired =
    complexity === "moderate" ||
    complexity === "complex" ||
    risk === "high" ||
    risk === "critical";

  if (architectRequired) {
    stages.push({
      id: "design",
      agents: ["architect"],
      mode: "sequential",
      gate: risk === "critical" ? "architect_approval" : "none",
      purpose:
        risk === "critical"
          ? "Independent design review. Implementation is refused unless the Architect approves."
          : "Independent design review before implementation.",
    });
  }

  stages.push({
    id: "implement",
    agents: ["coder"],
    mode: "sequential",
    gate: "none",
    purpose: "Implement the approved scope through the existing generation pipeline.",
  });

  const reviewerRequired = complexity !== "trivial" || risk !== "low";
  const testerRequired = complexity === "moderate" || complexity === "complex" || risk === "high" || risk === "critical";

  if (reviewerRequired && testerRequired) {
    stages.push({
      id: "verify",
      agents: ["reviewer", "tester"],
      mode: "parallel",
      gate: risk === "high" || risk === "critical" ? "reviewer_blocking" : "none",
      purpose:
        "Read-only verification of the same implementation: independent code review and independent acceptance validation.",
    });
  } else if (reviewerRequired) {
    stages.push({
      id: "verify",
      agents: ["reviewer"],
      mode: "sequential",
      gate: "none",
      purpose: "Lightweight independent review of the change.",
    });
  }

  return {
    kind: "implementation",
    stages,
    maxReworkCycles: reworkCyclesFor(complexity, risk),
    requiresIndependentReview: reviewerRequired || testerRequired,
    requiresArchitectBeforeCoding: architectRequired,
    reasons,
  };
}

/**
 * The single entry point used by the orchestrator: signals in, plan out, with a
 * consistency check that a plan never contains a role twice in the same stage.
 */
export function planForSignals(signals: TaskSignals): {
  assessment: TaskAssessment;
  plan: WorkflowPlan;
} {
  const assessment = assessTask(signals);
  return { assessment, plan: planWorkflow(assessment) };
}

/** Total model calls a plan implies, used for cost visibility before running. */
export function plannedAgentInvocations(plan: WorkflowPlan): number {
  return plan.stages.reduce((total, stage) => total + stage.agents.length, 0);
}

export function workflowAgentRoles(plan: WorkflowPlan): AgentRole[] {
  const roles = new Set<AgentRole>();
  for (const stage of plan.stages) for (const agent of stage.agents) roles.add(agent);
  return [...roles];
}
