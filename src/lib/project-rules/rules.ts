/**
 * ═══ MAVLY PROJECT CONTROL FILES — SERVER-AUTHORED ════════════════════════════
 *
 * Website projects keep exactly one persisted agent control file:
 *
 *   .mavly/.agentwork.md   — Mavly's bounded history of successful work
 *
 * The generation policy is no longer a project file. It is server-authored in
 * `internal-policy.ts` and supplied directly to the model with every request, so
 * it cannot be read, edited or deleted as generated-project content.
 *
 * The work file is written only by the run engine before a successful run is
 * finalized. It lives in `project_files` like any other source file, but it is
 * excluded from the static preview, publishing, ordinary retrieval and the
 * runtime sandbox (see `src/lib/static-site.ts` and
 * `src/lib/runtime-sandbox/paths.ts`).
 *
 * This module is PURE. It has no Supabase, provider or Node-only import.
 */

export const AGENT_CONTROL_DIR = ".mavly";
export const AGENT_WORK_PATH = ".mavly/.agentwork.md";

/** True for the control directory itself or anything inside it. */
export function isAgentControlPath(path: string): boolean {
  const normalized = path.trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
  if (!normalized) return false;
  /**
   * ⚠️ CASE-INSENSITIVE. An imported repository can contain `.MAVLY/…`, and a
   * case-insensitive filesystem (macOS, Windows) would treat it as the same
   * directory as the server-owned control file.
   */
  return (
    normalized === AGENT_CONTROL_DIR ||
    normalized.startsWith(`${AGENT_CONTROL_DIR}/`)
  );
}

/** True only for the persisted file the server owns. */
export function isAgentControlFile(path: string): boolean {
  const normalized = path.trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
  return normalized === AGENT_WORK_PATH;
}

/** The initial work log is deliberately EMPTY, not a template or a header. */
export const AGENT_WORK_INITIAL_CONTENT = "";

/**
 * The exact control-file inventory seeded before planning. The generation policy
 * is server-internal and deliberately absent from this persisted inventory.
 */
export const CONTROL_FILE_SEED_FILES = [
  { path: AGENT_WORK_PATH, content: AGENT_WORK_INITIAL_CONTENT },
] as const;

export const AGENT_WORK_HEADER = `# Agent work log

Mavly records one entry after each statically checked generation or edit. This file is
read-only to agents. It records what changed and what was actually verified; it
is not a marketing summary.
`;
