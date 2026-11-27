/**
 * Truthful, public agent activity states.
 *
 * These are presentation labels for stages that actually occur in the existing
 * intent/persistence/generation paths. They never start work, never imply a
 * percentage, and never expose prompts, reasoning or private tool data.
 */

export const AGENT_ACTIVITY_STAGES = [
  "UNDERSTANDING_REQUEST",
  "ANALYZING_INTENT",
  "CLARIFYING_REQUIREMENTS",
  "DEFINING_SCOPE",
  "RETRIEVING_PROJECT_CONTEXT",
  "INSPECTING_DEPENDENCIES",
  "PLANNING_CHANGES",
  "GENERATING_FILES",
  "VERIFYING_OUTPUT",
  "COMPLETED",
  "RECOVERY_REQUIRED",
  "FAILED",
] as const;

export type AgentActivityStage = (typeof AGENT_ACTIVITY_STAGES)[number];

export interface AgentActivity {
  stage: AgentActivityStage;
  action?: string | null;
  language?: string | null;
  correlationId?: string | null;
}

const LABELS: Record<string, Record<AgentActivityStage, string>> = {
  en: {
    UNDERSTANDING_REQUEST: "Understanding your request.",
    ANALYZING_INTENT: "Working out what you want to do.",
    CLARIFYING_REQUIREMENTS: "Asking about the missing details.",
    DEFINING_SCOPE: "Defining the scope.",
    RETRIEVING_PROJECT_CONTEXT: "Reviewing relevant files.",
    INSPECTING_DEPENDENCIES: "Checking the project setup.",
    PLANNING_CHANGES: "Planning the changes.",
    GENERATING_FILES: "Generating your project.",
    VERIFYING_OUTPUT: "Verifying the result.",
    COMPLETED: "Done.",
    RECOVERY_REQUIRED: "This run needs recovery.",
    FAILED: "Something went wrong.",
  },
  hi: {
    UNDERSTANDING_REQUEST: "Aapki request samajh raha hoon.",
    ANALYZING_INTENT: "Aapka iraadha samajh raha hoon.",
    CLARIFYING_REQUIREMENTS: "Kuch details poochh raha hoon.",
    DEFINING_SCOPE: "Kaam ka scope tay kar raha hoon.",
    RETRIEVING_PROJECT_CONTEXT: "Zaroori files check kar raha hoon.",
    INSPECTING_DEPENDENCIES: "Project setup check kar raha hoon.",
    PLANNING_CHANGES: "Changes plan kar raha hoon.",
    GENERATING_FILES: "Project generate kar raha hoon.",
    VERIFYING_OUTPUT: "Result verify kar raha hoon.",
    COMPLETED: "Ho gaya.",
    RECOVERY_REQUIRED: "Is run ko recovery chahiye.",
    FAILED: "Kuch galat ho gaya.",
  },
};

/** BCP-47-safe lookup; unknown languages receive the English label. */
export function activityLabel(stage: AgentActivityStage, language?: string | null): string {
  const code = (language ?? "en").toLowerCase().split(/[-_]/)[0] ?? "en";
  return LABELS[code]?.[stage] ?? LABELS.en[stage];
}

export function isAgentActivityStage(value: unknown): value is AgentActivityStage {
  return typeof value === "string" && (AGENT_ACTIVITY_STAGES as readonly string[]).includes(value);
}
