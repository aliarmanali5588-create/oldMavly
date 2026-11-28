/**
 * ═══ INTERNAL POLICY + PERSISTED WORK LOG — SERVER SERVICE ═══════════════════
 *
 * Generation policy is server-authored in `internal-policy.ts` and is supplied
 * directly to the prompt; it is never written to `project_files`. The only
 * persisted control file is the work log, read by the source explorer like any
 * other project file. Every call uses the caller's RLS-scoped client (or the
 * worker's confined client), never a new privileged path.
 *
 * `ensure` is idempotent: it seeds the empty work log only when missing, removes
 * the exact legacy rules-file entry if one exists, and reads the work log back
 * before allowing planning.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  insertFilesIfMissing,
  isStoreFailure,
  listFiles,
  writeFiles,
} from "@/lib/mavly/store";
import { INTERNAL_AGENT_POLICY_CONTENT } from "./internal-policy";
import { legacyAgentRulesDeletions } from "./legacy-cleanup";
import { AGENT_WORK_PATH, CONTROL_FILE_SEED_FILES } from "./rules";
import { ensureSelectionRule, findGlobalStylesheet, hasSelectionRule } from "./selection";
import {
  buildWorkLogEntry,
  mergeWorkState,
  type WorkLogInput,
} from "./work-state";

export interface ProjectRuleFiles {
  /** Server-authored policy for this prompt; NOT read from `project_files`. */
  rules: string;
  workState: string;
}

export type ProjectRuleFilesResult =
  | { ok: true; files: ProjectRuleFiles }
  | { ok: false; error: string };

export interface EnsureProjectRulesInput {
  userId: string;
  projectId: string;
  projectType: "website" | "android" | null | undefined;
  client?: SupabaseClient | null;
}

/**
 * Ensure the work log exists, remove the exact legacy rules-file entry and read
 * the work log back before planning.
 *
 * ⚠️ A FAILURE IS RETURNED, NEVER SWALLOWED. The caller must fail the run (or
 * the project creation) with a truthful message instead of planning without the
 * server policy or the durable work state.
 */
export async function ensureProjectRuleFiles(
  input: EnsureProjectRulesInput,
): Promise<ProjectRuleFilesResult> {
  if (input.projectType !== "website") {
    // Android and Expo use their own profile contracts; the website policy is
    // not part of their prompts.
    return { ok: true, files: { rules: "", workState: "" } };
  }

  const current = await listFiles(input.projectId, input.client);
  if (isStoreFailure(current)) {
    return {
      ok: false,
      error: `The project work log could not be read before planning: ${current.error}`,
    };
  }

  /**
   * One-time cleanup of an existing project. `writeFiles` deletes only the exact
   * path, scoped to this project through the caller's RLS client, and a repeat
   * finds nothing to delete. `.agentwork.md`, `.starter.json` and all other files
   * are never included in the deletion list.
   */
  const deletions = legacyAgentRulesDeletions(current.data);
  if (deletions.length > 0) {
    const cleaned = await writeFiles(
      input.userId,
      input.projectId,
      [],
      deletions,
      input.client,
    );
    if (isStoreFailure(cleaned)) {
      return {
        ok: false,
        error: `The legacy project rules file could not be removed before planning: ${cleaned.error}`,
      };
    }
  }

  const seeded = await insertFilesIfMissing(
    input.userId,
    input.projectId,
    CONTROL_FILE_SEED_FILES,
    input.client,
  );
  if (isStoreFailure(seeded)) {
    return {
      ok: false,
      error: `The project work log could not be saved before planning: ${seeded.error}`,
    };
  }

  const persisted = await listFiles(input.projectId, input.client);
  if (isStoreFailure(persisted)) {
    return {
      ok: false,
      error: `The project work log could not be verified before planning: ${persisted.error}`,
    };
  }
  const persistedByPath = new Map(
    persisted.data.map((file) => [file.path, file.content]),
  );
  const workState = persistedByPath.get(AGENT_WORK_PATH);
  if (typeof workState !== "string") {
    return {
      ok: false,
      error: "The work-state file was not persisted and readable before planning.",
    };
  }
  if (legacyAgentRulesDeletions(persisted.data).length > 0) {
    return {
      ok: false,
      error: "The legacy project rules file is still present and could not be removed before planning.",
    };
  }

  return {
    ok: true,
    files: { rules: INTERNAL_AGENT_POLICY_CONTENT, workState },
  };
}

export type WorkStateWriteResult =
  | { ok: true; content: string }
  | { ok: false; error: string };

/**
 * Append one successful-work entry after source generation and structural
 * verification. The run is not finalized until this entry is persisted.
 */
export async function updateProjectWorkState(input: {
  userId: string;
  projectId: string;
  client?: SupabaseClient | null;
  entry: WorkLogInput;
}): Promise<WorkStateWriteResult> {
  const current = await listFiles(input.projectId, input.client);
  if (isStoreFailure(current)) {
    return {
      ok: false,
      error: `The work log could not be read: ${current.error}`,
    };
  }
  const existing =
    current.data.find((file) => file.path === AGENT_WORK_PATH)?.content ?? "";
  /**
   * A retried attempt may finish after an earlier attempt already recorded the
   * same successful run (for example, a crash after this write and before the
   * terminal run update). One run gets at most one entry.
   */
  if (existing.includes(`- Run: ${input.entry.runId}`)) {
    return { ok: true, content: existing };
  }
  const content = mergeWorkState(existing, buildWorkLogEntry(input.entry));

  const written = await writeFiles(
    input.userId,
    input.projectId,
    [{ path: AGENT_WORK_PATH, content }],
    [],
    input.client,
  );
  if (isStoreFailure(written)) {
    return { ok: false, error: `The work log could not be saved: ${written.error}` };
  }
  const persisted = await listFiles(input.projectId, input.client);
  if (isStoreFailure(persisted)) {
    return { ok: false, error: `The work log could not be verified: ${persisted.error}` };
  }
  const savedContent = persisted.data.find(
    (file) => file.path === AGENT_WORK_PATH,
  )?.content;
  if (savedContent !== content) {
    return { ok: false, error: "The work log was not persisted as expected." };
  }
  return { ok: true, content: savedContent };
}

export type SelectionRuleWriteResult =
  | { ok: true; updated: boolean; path: string | null; alreadyPresent: boolean }
  | { ok: false; error: string };

/**
 * Deterministically add the black/white `::selection` rule to the project's
 * existing global stylesheet. Returns `updated: false` when the rule is already
 * present or the project has no stylesheet to add it to.
 */
export async function applySelectionRule(input: {
  userId: string;
  projectId: string;
  client?: SupabaseClient | null;
  files: readonly { path: string; content: string }[];
}): Promise<SelectionRuleWriteResult> {
  const patch = ensureSelectionRule(input.files);
  if (!patch) {
    const sheet = findGlobalStylesheet(input.files);
    return {
      ok: true,
      updated: false,
      path: sheet?.path ?? null,
      alreadyPresent: !!sheet && hasSelectionRule(sheet.content),
    };
  }

  const written = await writeFiles(
    input.userId,
    input.projectId,
    [patch],
    [],
    input.client,
  );
  if (isStoreFailure(written)) {
    return {
      ok: false,
      error: `The global selection rule could not be saved: ${written.error}`,
    };
  }
  const persisted = await listFiles(input.projectId, input.client);
  if (isStoreFailure(persisted)) {
    return {
      ok: false,
      error: `The global selection rule could not be verified: ${persisted.error}`,
    };
  }
  const savedContent = persisted.data.find(
    (file) => file.path === patch.path,
  )?.content;
  if (typeof savedContent !== "string" || !hasSelectionRule(savedContent)) {
    return {
      ok: false,
      error: "The global text-selection rule was not persisted as expected.",
    };
  }
  return { ok: true, updated: true, path: patch.path, alreadyPresent: false };
}
