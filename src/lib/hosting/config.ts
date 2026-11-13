/**
 * Customer Vercel and shared tenant hosting are retired. This parser remains
 * for historical compatibility; the runtime and project-eligibility helpers
 * below always refuse shared hosting regardless of these settings.
 *
 * This module is server-only and must not be imported into client components.
 */

export type HostingMode = "vercel" | "shared";

export interface HostingConfig {
  /** Historical configured mode; it does not enable customer hosting. */
  mode: HostingMode;
  /** `"*"` for every project, otherwise the explicit project-id cohort. */
  cohort: ReadonlySet<string> | "*";
}

const SHARED_VALUES = new Set(["1", "true", "yes", "on", "shared"]);

function parseCohort(raw: string | undefined): ReadonlySet<string> | "*" {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return new Set<string>();
  if (trimmed === "*") return "*";
  return new Set(
    trimmed
      .split(",")
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function readHostingConfig(env: NodeJS.ProcessEnv = process.env): HostingConfig {
  const raw = (env.MAVLY_HOSTING_MODE ?? "").trim().toLowerCase();
  const mode: HostingMode = SHARED_VALUES.has(raw) ? "shared" : "vercel";
  return { mode, cohort: parseCohort(env.MAVLY_SHARED_HOSTING_PROJECTS) };
}

/** Shared tenant publishing is retired and never enabled by configuration. */
export function isSharedHostingProject(
  _projectId: string,
  _env: NodeJS.ProcessEnv = process.env,
): boolean {
  return false;
}

/**
 * Shared tenant serving is retired and always answers as disabled. Historical
 * versions are preserved, but no host header or environment setting re-enables it.
 */
export function isSharedHostingRuntimeEnabled(_env: NodeJS.ProcessEnv = process.env): boolean {
  return false;
}

/** Deterministic display name for a row whose provider is `shared`. */
export function sharedDeploymentName(projectId: string): string {
  return `mavly-shared-${projectId}`.slice(0, 100);
}

/**
 * How many superseded versions are retained per project. The active version is
 * always kept; this bound applies to history only, so a project cannot grow
 * without limit and a rollback still has recent targets.
 */
export const PUBLISHED_VERSION_RETENTION = 5;
