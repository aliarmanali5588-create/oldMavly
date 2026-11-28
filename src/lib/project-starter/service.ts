/**
 * ═══ PROJECT STARTERS — SERVER SERVICE ══════════════════════════════════════
 *
 * Seeds the server-authored starter into `project_files`, the same table the
 * explorer, preview, snapshots, GitHub, ZIP export, publishing and the runtime
 * read. There is no second storage system and no privileged client: every call
 * uses the caller's RLS-scoped client (or the worker's confined client), exactly
 * like `project-rules/service.ts`.
 *
 * Two starter profiles are seeded here:
 *
 *   · `ensureProjectStarterFiles`       — the website (Next.js) starter, at
 *                                         project creation and at run bootstrap.
 *   · `ensureProjectMobileStarterFiles` — the Expo Router starter, seeded only
 *                                         when a run selects the Expo profile.
 *
 * Three rules make this safe to call repeatedly:
 *
 *   1. `insertFilesIfMissing` never overwrites a persisted file, so a user edit is
 *      never replaced.
 *   2. A project that already carries the starter marker is never re-seeded — a
 *      file the user deleted stays deleted.
 *   3. A project with ANY non-control file is never seeded, so a generated or
 *      imported project cannot receive a placeholder screen.
 *
 * ⚠️ A FAILURE IS RETURNED, NEVER SWALLOWED. The creation paths fail closed and
 * the run bootstrap reports the error instead of planning against a half-seeded
 * project.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import {
  insertFilesIfMissing,
  isStoreFailure,
  listFiles,
  writeFiles,
} from "@/lib/mavly/store";
import {
  STARTER_MARKER_PATH,
  isStarterProject,
  planMobileStarterSeed,
  planStarterSeed,
  pristineStarterRemovalPaths,
  starterProfileOf,
  type StarterFile,
  type StarterProjectType,
} from "./starter";

export type StarterFilesResult =
  | {
      ok: true;
      /** True when this call inserted the starter. */
      seeded: boolean;
      /** Whether the project already carried the starter marker before this call. */
      alreadySeeded: boolean;
    }
  | { ok: false; seeded: false; alreadySeeded: false; error: string };

function failure(error: string): StarterFilesResult {
  return { ok: false, seeded: false, alreadySeeded: false, error };
}

export interface EnsureProjectStarterInput {
  userId: string;
  projectId: string;
  projectType: StarterProjectType;
  client?: SupabaseClient | null;
}

export interface EnsureMobileStarterInput {
  userId: string;
  projectId: string;
  client?: SupabaseClient | null;
}

async function readProjectFiles(input: {
  projectId: string;
  client?: SupabaseClient | null;
}): Promise<
  | { ok: true; files: { path: string; content: string }[] }
  | { ok: false; error: string }
> {
  const current = await listFiles(input.projectId, input.client);
  if (isStoreFailure(current)) return { ok: false, error: current.error };
  return {
    ok: true,
    files: current.data.map((file) => ({ path: file.path, content: file.content })),
  };
}

/**
 * Insert one plan and verify it: every planned path is readable, and the marker is
 * present and parseable. A half-seeded project is a reported failure.
 */
async function persistStarter(input: {
  userId: string;
  projectId: string;
  client?: SupabaseClient | null;
  plan: readonly StarterFile[];
  label: string;
}): Promise<StarterFilesResult> {
  const inserted = await insertFilesIfMissing(
    input.userId,
    input.projectId,
    input.plan,
    input.client,
  );
  if (isStoreFailure(inserted)) {
    return failure(`${input.label} could not be saved: ${inserted.error}`);
  }

  const readBack = await readProjectFiles(input);
  if ("error" in readBack) {
    return failure(`${input.label} could not be verified: ${readBack.error}`);
  }
  const present = new Set(readBack.files.map((file) => file.path));
  const missing = input.plan.map((file) => file.path).filter((path) => !present.has(path));
  if (missing.length > 0) {
    return failure(
      `${input.label} was not persisted as expected: ${missing.slice(0, 6).join(", ")}.`,
    );
  }

  const marker = readBack.files.find((file) => file.path === STARTER_MARKER_PATH);
  if (!marker || !isStarterProject([{ path: marker.path, content: marker.content }])) {
    return failure(`${input.label} marker was not persisted or is not readable.`);
  }

  return { ok: true, seeded: true, alreadySeeded: false };
}

/**
 * Idempotently seed the website starter.
 *
 * A project is seeded only when it is a website project with no application files
 * and no starter marker. Android projects and existing source are untouched.
 */
export async function ensureProjectStarterFiles(
  input: EnsureProjectStarterInput,
): Promise<StarterFilesResult> {
  if (input.projectType !== "website") {
    return { ok: true, seeded: false, alreadySeeded: false };
  }

  const current = await readProjectFiles(input);
  if ("error" in current) {
    return failure(
      `The project files could not be read before the starter was installed: ${current.error}`,
    );
  }
  if (isStarterProject(current.files)) {
    return { ok: true, seeded: false, alreadySeeded: true };
  }

  const plan = planStarterSeed({ projectType: input.projectType, files: current.files });
  if (plan.length === 0) {
    /**
     * Either the project already has real source (never seed it) or every starter
     * path somehow exists without a marker. Both are "nothing to do", not an error.
     */
    return { ok: true, seeded: false, alreadySeeded: false };
  }

  return persistStarter({ ...input, plan, label: "The project starter" });
}

/**
 * Idempotently seed the Expo Router starter.
 *
 * The caller must have established that this run uses the Expo profile and must
 * have removed a pristine website starter first. A project with real source is
 * never seeded, so a Next.js project mid-conversion is not mixed with Expo files.
 */
export async function ensureProjectMobileStarterFiles(
  input: EnsureMobileStarterInput,
): Promise<StarterFilesResult> {
  const current = await readProjectFiles(input);
  if ("error" in current) {
    return failure(
      `The project files could not be read before the mobile starter was installed: ${current.error}`,
    );
  }
  if (isStarterProject(current.files)) {
    return { ok: true, seeded: false, alreadySeeded: true };
  }

  const plan = planMobileStarterSeed(current.files);
  if (plan.length === 0) {
    return { ok: true, seeded: false, alreadySeeded: false };
  }

  return persistStarter({ ...input, plan, label: "The mobile project starter" });
}

export type StarterResetResult =
  | { ok: true; removedPaths: string[] }
  | { ok: false; error: string };

/**
 * Remove the Next.js starter from a project that is about to be generated with a
 * different web profile (Expo + React Native Web).
 *
 * ⚠️ ONLY PRISTINE FILES ARE REMOVED. A starter file whose content differs from
 * the server-authored starter is user or model work and is kept. The `.mavly`
 * work log and starter marker stay: the project itself is still a website, and
 * generation policy is server-internal rather than a frontend-profile file.
 */
export async function removePristineStarterFiles(input: {
  userId: string;
  projectId: string;
  client?: SupabaseClient | null;
}): Promise<StarterResetResult> {
  const current = await readProjectFiles(input);
  if ("error" in current) {
    return { ok: false, error: `The project files could not be read: ${current.error}` };
  }
  /**
   * ⚠️ ONLY THE WEBSITE STARTER IS EVER CLEARED. An Expo project already carries
   * the mobile marker; treating it as "a starter to remove" would delete that
   * marker on every later mobile run and silently drop its config protection.
   */
  if (starterProfileOf(current.files) !== "website") return { ok: true, removedPaths: [] };

  const removedPaths = pristineStarterRemovalPaths(current.files);
  removedPaths.push(STARTER_MARKER_PATH);

  const written = await writeFiles(
    input.userId,
    input.projectId,
    [],
    removedPaths,
    input.client,
  );
  if (isStoreFailure(written)) {
    return { ok: false, error: `The project starter could not be cleared: ${written.error}` };
  }
  return { ok: true, removedPaths };
}
