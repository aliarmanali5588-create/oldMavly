/**
 * ═══ UNIFIED WORKSPACE PRESENTATION STATE ═══════════════════════════════════
 *
 * This is a PROJECTION of the existing workspace lifecycle, not a second state
 * machine. It answers one question only: what should the two panels show?
 *
 * The durable run state (`agentProcessStatus`, `useRunProgress`,
 * `VcaasPreviewState`) remains authoritative for generation. Presentation
 * states cannot start, stop or alter a generation run.
 */

export const WORKSPACE_PRESENTATION_STATES = [
  "CONVERSATION_ONLY",
  "AGENT_ANALYZING",
  "GENERATION_IN_PROGRESS",
  "PROJECT_PREVIEW",
  "PROJECT_EDIT_IN_PROGRESS",
  "ERROR_RECOVERY",
] as const;

export type WorkspacePresentationState = (typeof WORKSPACE_PRESENTATION_STATES)[number];

export interface WorkspacePresentationInput {
  /** A project-backed session has a stable project id. */
  projectId: string | null;
  /** True while the durable agent has an active run. */
  isBuilding: boolean;
  /** True for the first build of a project with no successful website yet. */
  isInitialBuild: boolean;
  /** A usable website preview URL exists. */
  hasPreview: boolean;
  /** The run ended in a recoverable error state. */
  hasError: boolean;
  /** True only while a real backend request is being processed. */
  isAnalyzing?: boolean;
}

/**
 * Derive the panel state deterministically. A conversation-only session never
 * reports generation or preview facts; a project with a visible website keeps
 * that website during ordinary conversation.
 */
export function workspacePresentation(input: WorkspacePresentationInput): WorkspacePresentationState {
  if (!input.projectId) return input.isAnalyzing === true ? "AGENT_ANALYZING" : "CONVERSATION_ONLY";
  if (input.hasError && !input.isBuilding) return "ERROR_RECOVERY";
  if (input.isBuilding) return input.isInitialBuild ? "GENERATION_IN_PROGRESS" : "PROJECT_EDIT_IN_PROGRESS";
  return "PROJECT_PREVIEW";
}

/** Whether the right panel should show the isolated conversation ambient. */
export function showsConversationAmbient(state: WorkspacePresentationState): boolean {
  return state === "CONVERSATION_ONLY" || state === "AGENT_ANALYZING";
}

/** Whether the right panel should show the existing generation animation. */
export function showsGenerationAnimation(state: WorkspacePresentationState): boolean {
  return state === "GENERATION_IN_PROGRESS" || state === "PROJECT_EDIT_IN_PROGRESS";
}
