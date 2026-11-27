/**
 * Generation strategy contract.
 *
 * Both strategies run through the same durable run, worker, credit, snapshot,
 * verification, preview and deployment infrastructure. A strategy only decides
 * what server-authored guidance and deterministic source transforms apply
 * before the existing engineering agent runs.
 */

export const GENERATION_MODES = ["standard", "3d"] as const;

export type GenerationMode = (typeof GENERATION_MODES)[number];

export interface GenerationRequest {
  prompt: string;
  projectId: string;
  runId: string;
  mode: GenerationMode;
  /** Optional target hint; defaults to website. Android runs set this. */
  projectType?: "website" | "android";
  /** Resolved conversation language, used for RTL/locale-aware design. */
  languageCode?: string | null;
  /** Existing persisted source at the start of the run. */
  files: readonly { path: string; content: string }[];
  /** Persisted image references from the existing image stage. */
  imageAssets?: readonly { path: string; url: string; alt?: string }[];
}

export interface StrategyGuidance {
  /** Appended to the server-authored planner and batch context. */
  promptBlock: string | null;
  /** Deterministic source additions applied before snapshot/verification. */
  files: { path: string; content: string }[];
  /** Machine-readable evidence recorded in structured generation events. */
  metadata: Record<string, string | number | boolean | null>;
}
