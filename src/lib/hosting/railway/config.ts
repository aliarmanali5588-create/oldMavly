/**
 * Server-only Railway control-plane configuration.
 *
 * Railway hosts CUSTOMER application compute only. Mavly's own generation worker
 * and platform API never run on Railway.
 *
 * ⚠️ This is the CONTROL PLANE: the token below lets Mavly create and deploy
 * customer services. It must never be injected into a customer Railway service,
 * returned to a browser, or written to the database.
 *
 * Delivery is gated: a deployment needs the flag, an explicit project cohort and
 * a workspace token. When any prerequisite is missing the provider reports the
 * exact problem instead of pretending a deployment is possible.
 */

export const RAILWAY_POSTGRES_ENABLED_ENV = "MAVLY_RAILWAY_POSTGRES_ENABLED";
export const RAILWAY_POSTGRES_REGION_ENV = "MAVLY_RAILWAY_POSTGRES_REGION";
export const RAILWAY_POSTGRES_BACKUPS_ENV = "MAVLY_RAILWAY_POSTGRES_BACKUPS";

export type RailwayProblem =
  | "disabled"
  | "missing_token"
  | "missing_workspace"
  | "missing_cohort"
  | "invalid_cohort";

export interface RailwayConfig {
  enabled: boolean;
  token: string | null;
  workspaceId: string | null;
  /** Explicit project cohort. A customer deployment is never opened implicitly. */
  cohort: ReadonlySet<string> | null;
  problem: RailwayProblem | null;
}

const ENABLED_VALUES = new Set(["1", "true", "yes", "on"]);

function parseCohort(raw: string | undefined): ReadonlySet<string> | null {
  const value = (raw ?? "").trim();
  if (!value || value === "*") return null;
  const projects = value.split(/[,;]/).map((project) => project.trim().toLowerCase());
  if (
    projects.some(
      (project) =>
        !project ||
        project.length > 63 ||
        /\s/.test(project) ||
        !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(project),
    )
  ) {
    return null;
  }
  return new Set(projects);
}

export function readRailwayConfig(env: NodeJS.ProcessEnv = process.env): RailwayConfig {
  const enabled = ENABLED_VALUES.has(
    (env.MAVLY_RAILWAY_HOSTING_ENABLED ?? "").trim().toLowerCase(),
  );
  const token = (env.RAILWAY_API_TOKEN ?? "").trim() || null;
  const workspaceId = (env.RAILWAY_WORKSPACE_ID ?? "").trim() || null;
  const rawCohort = (env.MAVLY_RAILWAY_PROJECTS ?? "").trim();
  const cohort = parseCohort(rawCohort);

  if (!enabled) {
    return { enabled: false, token, workspaceId, cohort, problem: "disabled" };
  }

  let problem: RailwayProblem | null = null;
  if (!token) problem = "missing_token";
  else if (!workspaceId) problem = "missing_workspace";
  else if (!cohort) problem = rawCohort ? "invalid_cohort" : "missing_cohort";

  return { enabled, token, workspaceId, cohort, problem };
}

export function isRailwayConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const config = readRailwayConfig(env);
  return config.enabled && config.problem === null;
}

export function isRailwayProject(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const config = readRailwayConfig(env);
  if (!config.enabled || config.problem !== null || !config.cohort) return false;
  return config.cohort.has(projectId.trim().toLowerCase());
}
