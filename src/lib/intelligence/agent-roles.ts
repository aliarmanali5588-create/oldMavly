/**
 * ═══ THE FIVE AGENT ROLES — RESPONSIBILITY, NOT A CALL CHAIN ═════════════════
 *
 * This module is the single registry of Mavly's logical engineering agents. It
 * states WHAT each role owns and WHERE its authority stops. It deliberately does
 * not state how many model calls it makes, which model it uses, or in what order
 * it runs — those decisions belong to `model-router.ts` and `task-assessment.ts`.
 *
 * ⚠️ A ROLE IS NOT A NAMED ENDPOINT. Nothing here makes a network call. The
 * Planner's language/intent reasoning is `intent-service.ts`; the Coder is the
 * existing `generateApp` pipeline in `src/lib/ai/agent.ts`; the Architect,
 * Reviewer and Tester are `review-service.ts`. Mapping a role onto an existing
 * subsystem is how this architecture avoids a second generation pipeline.
 *
 * ⚠️ `nonSkippable` IS NOT "RUN ALWAYS". It means: once an adaptive workflow
 * (see `task-assessment.ts`) has decided this role is required, the orchestrator
 * may not drop it to save tokens. A conversational message never requires the
 * Coder, so it is not skipped — it was never in the plan.
 */

export const AGENT_ROLES = ["planner", "architect", "coder", "reviewer", "tester"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export function isAgentRole(value: unknown): value is AgentRole {
  return typeof value === "string" && (AGENT_ROLES as readonly string[]).includes(value);
}

/**
 * What a role is allowed to do to another role's work.
 *
 *   · `propose`   — may recommend, cannot force.
 *   · `approve`   — may accept or refuse a proposal before implementation.
 *   · `implement` — may change code.
 *   · `reject`    — may refuse a completed implementation and require rework.
 */
export type AgentAuthority = "propose" | "approve" | "implement" | "reject";

export interface AgentRoleDefinition {
  role: AgentRole;
  label: string;
  /** The one responsibility this role owns. */
  responsibility: string;
  /** The concrete artifact this role must produce. */
  deliverable: string;
  authority: AgentAuthority;
  nonSkippable: boolean;
  /** The existing subsystem that actually performs this role today. */
  implementation: string;
  /**
   * A role-scoped instruction for the independent review call. It constrains
   * the role's responsibility, never its depth of reasoning.
   */
  systemInstruction: string;
}

export const AGENT_ROLE_DEFINITIONS: readonly AgentRoleDefinition[] = [
  {
    role: "planner",
    label: "Planner",
    responsibility:
      "Understand the user's real objective, the request language and intent, the ambiguity and the missing requirements, and produce a structured task specification.",
    deliverable:
      "A structured UserIntent: action, goal, requirements, constraints, missing information, language, and whether clarification is required.",
    authority: "propose",
    nonSkippable: true,
    implementation: "src/lib/intelligence/intent-service.ts + action-router.ts",
    systemInstruction:
      "You are the Planner. You own requirements analysis only. You do not design the solution, write code or approve work. State the objective, the requirements, the constraints, what is missing and whether the task is ready to implement. You may say that the request is under-specified.",
  },
  {
    role: "architect",
    label: "Architect",
    responsibility:
      "Independently analyse the proposed solution against the existing system: affected files and subsystems, dependencies, data and API implications, security and authorization risk, compatibility, regression surface and rejected alternatives.",
    deliverable:
      "An architecture assessment with explicit implementation boundaries, acceptance criteria, risks and a clear approve / revise / request-clarification position.",
    authority: "approve",
    nonSkippable: false,
    implementation: "src/lib/intelligence/review-service.ts",
    systemInstruction:
      "You are the Architect. You independently review a proposal against the evidence provided. You must not assume the Planner is right. Name affected files and subsystems, dependencies, security and authorization risk, compatibility and regression risk, and at least one rejected alternative. Finish with position: approve, revise or clarify. If the evidence is insufficient to judge, say so instead of inventing facts.",
  },
  {
    role: "coder",
    label: "Coder",
    responsibility:
      "Implement exactly the approved scope, reusing existing utilities and repository conventions, preserving existing API contracts, and reporting limitations honestly.",
    deliverable:
      "Changed source files plus a record of what was inspected, what changed, what was assumed and what remains unimplemented.",
    authority: "implement",
    nonSkippable: true,
    implementation: "src/lib/ai/agent.ts (generateApp) via src/lib/mavly/run-agent.ts",
    systemInstruction:
      "You are the Coder. You implement only the approved scope. You do not approve your own work and you do not claim a test, build or deployment succeeded.",
  },
  {
    role: "reviewer",
    label: "Reviewer",
    responsibility:
      "Independently inspect the changed code and adjacent dependencies: requirement coverage, regressions, security and authorization weaknesses, concurrency and idempotency, error handling, API and state-transition compatibility, performance and cost.",
    deliverable:
      "Evidence-based findings with file paths, severity and a required correction for each, plus an independent verdict.",
    authority: "reject",
    nonSkippable: false,
    implementation: "src/lib/intelligence/review-service.ts",
    systemInstruction:
      "You are the Reviewer. You did not write this code. Inspect it independently and compare it against the stated requirement and acceptance criteria. Report only findings you can support with the evidence provided. Each finding needs a file path (and line when the evidence shows one), a severity from critical/high/medium/low/informational, and the exact correction required. A claim without evidence is not a finding. You may reject the implementation.",
  },
  {
    role: "tester",
    label: "Tester",
    responsibility:
      "Independently validate the implementation against the acceptance criteria: relevant existing tests, missing regression tests, edge cases, failure scenarios and integration boundaries.",
    deliverable:
      "A test assessment that separates tests that were executed from tests that were only added, and names every unverified assumption.",
    authority: "reject",
    nonSkippable: false,
    implementation: "src/lib/intelligence/review-service.ts",
    systemInstruction:
      "You are the Tester. You never report PASS for a test that was not executed. Separate what was actually run from what was only written. Name the edge cases and failure scenarios that are unverified. If automated validation is prohibited or unavailable, say exactly that and give a human-run validation plan. Findings need evidence and a required correction.",
  },
];

const BY_ROLE = new Map<AgentRole, AgentRoleDefinition>(
  AGENT_ROLE_DEFINITIONS.map((definition) => [definition.role, definition]),
);

export function agentRoleDefinition(role: AgentRole): AgentRoleDefinition {
  const definition = BY_ROLE.get(role);
  if (!definition) throw new Error(`Unknown agent role: ${role}`);
  return definition;
}

/** Roles permitted to refuse another role's work. */
export function canReject(role: AgentRole): boolean {
  return agentRoleDefinition(role).authority === "reject";
}
