/**
 * ═══ COMPLETENESS GATE ═══════════════════════════════════════════════════════
 *
 * A run must not finish as `done` while a planned path is still starter content,
 * missing, or never checkpointed. The failed AUREX run is the case in point:
 * 15 files were written and a 24-file partial snapshot existed, but
 * `app/page.tsx` was still the Mavly starter page and its partial response was
 * truncated. Path presence alone called that a website.
 *
 * This module is pure. It uses the same SHA-256 content hashes as
 * `verifyCheckpointBatches` and the starter inventory as the source of truth.
 * It never writes files and never changes the preview state.
 */

import type { AgentFile, AgentManifest } from "@/lib/ai/agent";
import { starterFileFor } from "@/lib/project-starter/starter";

export interface CompletionGateInput {
  manifest: AgentManifest | null;
  files: readonly AgentFile[];
  mode: "create" | "update";
  profile: "website" | "android" | "expo";
  /** Paths whose checkpoints were verified against current content. */
  completedPaths: readonly string[];
  /**
   * ═══ PATHS THE ENGINE ALREADY KNOWS IT TRUNCATED ═══════════════════════════
   *
   * A path with a saved partial response is not "incomplete" in the terminal
   * sense — it is a file the model ran out of room for, and the engine has the
   * bytes it did emit. Those are recoverable with a narrower retry, and they must
   * be classified differently from a path the model simply never wrote.
   *
   * Without this distinction every truncation was reported as
   * `GENERATION_INCOMPLETE`, which `classifyGenerationFailure` treats as terminal
   * (`src/lib/generation/state-machine.ts`), so the durable worker never retried
   * the one failure class it is best at fixing.
   */
  truncatedPaths?: readonly string[];
}

export interface CompletionGateResult {
  ok: boolean;
  reason: string | null;
  /** Planned paths that are absent or still hold starter content. */
  incompletePaths: string[];
  /** Planned paths that were never verified by a checkpoint. */
  unverifiedPaths: string[];
  /**
   * Planned paths that are incomplete BECAUSE the model truncated them and a
   * partial response was saved. This is the recoverable subset of
   * `incompletePaths`; a caller must retry these rather than fail terminally.
   */
  truncatedPaths: string[];
  /** Incomplete paths with no truncation evidence: genuinely missing work. */
  missingPaths: string[];
}

/**
 * `app/page.tsx` is the composition layer. In create mode, leaving it as the
 * starter page means the generated website was never actually assembled — even
 * when every other planned file exists.
 */
export function isStarterEntryContent(path: string, content: string): boolean {
  const starter = starterFileFor("website", path);
  return !!starter && starter.content === content;
}

export function verifyRunCompletion(input: CompletionGateInput): CompletionGateResult {
  if (!input.manifest || input.manifest.files.length === 0) {
    return {
      ok: true,
      reason: null,
      incompletePaths: [],
      unverifiedPaths: [],
      truncatedPaths: [],
      missingPaths: [],
    };
  }

  const contents = new Map(input.files.map((file) => [file.path, file.content]));
  const completed = new Set(input.completedPaths);
  const truncatedEvidence = new Set(input.truncatedPaths ?? []);
  const incompletePaths: string[] = [];
  const unverifiedPaths: string[] = [];
  const truncatedPaths: string[] = [];
  const missingPaths: string[] = [];

  for (const entry of input.manifest.files) {
    const content = contents.get(entry.path);
    if (content === undefined || content.trim().length === 0) {
      incompletePaths.push(entry.path);
      if (truncatedEvidence.has(entry.path)) truncatedPaths.push(entry.path);
      else missingPaths.push(entry.path);
      continue;
    }
    if (
      input.mode === "create" &&
      input.profile === "website" &&
      isStarterEntryContent(entry.path, content)
    ) {
      incompletePaths.push(entry.path);
      if (truncatedEvidence.has(entry.path)) truncatedPaths.push(entry.path);
      else missingPaths.push(entry.path);
    }
    if (!completed.has(entry.path)) unverifiedPaths.push(entry.path);
  }

  if (incompletePaths.length > 0) {
    /**
     * ⚠️ THE REASON NAMES THE RECOVERABLE SUBSET. A caller reading only the
     * message must be able to tell "the model ran out of room on three files"
     * from "the model never wrote them", because the first is retryable and the
     * second is not.
     */
    const truncatedNote =
      truncatedPaths.length > 0
        ? ` Truncated with a saved partial response (recoverable): ${truncatedPaths.join(", ")}.`
        : "";
    return {
      ok: false,
      reason: `Planned files are missing or still hold starter content: ${incompletePaths.join(", ")}.${truncatedNote}`,
      incompletePaths,
      unverifiedPaths,
      truncatedPaths,
      missingPaths,
    };
  }
  if (unverifiedPaths.length > 0) {
    return {
      ok: false,
      reason: `Planned files have no verified checkpoint: ${unverifiedPaths.join(", ")}.`,
      incompletePaths,
      unverifiedPaths,
      truncatedPaths,
      missingPaths,
    };
  }
  return {
    ok: true,
    reason: null,
    incompletePaths: [],
    unverifiedPaths: [],
    truncatedPaths: [],
    missingPaths: [],
  };
}
