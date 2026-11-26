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
}

export interface CompletionGateResult {
  ok: boolean;
  reason: string | null;
  /** Planned paths that are absent or still hold starter content. */
  incompletePaths: string[];
  /** Planned paths that were never verified by a checkpoint. */
  unverifiedPaths: string[];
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
    return { ok: true, reason: null, incompletePaths: [], unverifiedPaths: [] };
  }

  const contents = new Map(input.files.map((file) => [file.path, file.content]));
  const completed = new Set(input.completedPaths);
  const incompletePaths: string[] = [];
  const unverifiedPaths: string[] = [];

  for (const entry of input.manifest.files) {
    const content = contents.get(entry.path);
    if (content === undefined || content.trim().length === 0) {
      incompletePaths.push(entry.path);
      continue;
    }
    if (
      input.mode === "create" &&
      input.profile === "website" &&
      isStarterEntryContent(entry.path, content)
    ) {
      incompletePaths.push(entry.path);
    }
    if (!completed.has(entry.path)) unverifiedPaths.push(entry.path);
  }

  if (incompletePaths.length > 0) {
    return {
      ok: false,
      reason: `Planned files are missing or still hold starter content: ${incompletePaths.join(", ")}.`,
      incompletePaths,
      unverifiedPaths,
    };
  }
  if (unverifiedPaths.length > 0) {
    return {
      ok: false,
      reason: `Planned files have no verified checkpoint: ${unverifiedPaths.join(", ")}.`,
      incompletePaths,
      unverifiedPaths,
    };
  }
  return { ok: true, reason: null, incompletePaths: [], unverifiedPaths: [] };
}
