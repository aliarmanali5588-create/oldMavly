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
 * ── ELIGIBILITY, NOT A PER-PROJECT BUILD STEP ────────────────────────────────
 *
 * Customer hosting is per-customer infrastructure: one Mavly project → one
 * Railway project + environment + frontend service. It is therefore enabled for
 * every eligible project by one explicit server-side switch, not by pasting each
 * new project id into an environment variable.
 *
 * `MAVLY_RAILWAY_PROJECTS` remains an OPTIONAL rollout restriction for a staged
 * canary: when it is empty or unset, every owned project with a supported,
 * deployable source profile is eligible; when it is set, only those ids are.
 * `*` is refused as ambiguous. Ownership, provider configuration, runtime
 * validation and the durable per-owner admission in migration 72 are still
 * enforced separately and are never bypassed by eligibility.
 *
 * When a prerequisite is missing the provider reports the exact problem instead
 * of pretending a deployment is possible.
 */

export const RAILWAY_POSTGRES_ENABLED_ENV = "MAVLY_RAILWAY_POSTGRES_ENABLED";
export const RAILWAY_POSTGRES_REGION_ENV = "MAVLY_RAILWAY_POSTGRES_REGION";
export const RAILWAY_POSTGRES_BACKUPS_ENV = "MAVLY_RAILWAY_POSTGRES_BACKUPS";

export type RailwayProblem =
  | "disabled"
  | "missing_token"
  | "missing_workspace"
  | "invalid_restriction";

export interface RailwayConfig {
  enabled: boolean;
  token: string | null;
  workspaceId: string | null;
  /**
   * Optional canary restriction. `null` means NO restriction: every owned
   * project with a supported runtime may publish. A non-null set allows only
   * those project ids.
   */
  restriction: ReadonlySet<string> | null;
  problem: RailwayProblem | null;
}

export type RailwayEligibilityCode =
  | "RAILWAY_HOSTING_DISABLED"
  | "RAILWAY_CONFIGURATION_ERROR"
  | "RAILWAY_PROJECT_RESTRICTED";

export type RailwayEligibility =
  | { eligible: true; config: RailwayConfig }
  | {
      eligible: false;
      status: 403 | 503;
      code: RailwayEligibilityCode;
      error: string;
    };

const ENABLED_VALUES = new Set(["1", "true", "yes", "on"]);

const PROJECT_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

type RestrictionParse =
  | { ok: true; value: ReadonlySet<string> | null }
  | { ok: false };

function parseRestriction(raw: string | undefined): RestrictionParse {
  const value = (raw ?? "").trim();
  if (!value) return { ok: true, value: null };
  // A wildcard is the one value that could silently turn a staged canary into a
  // global rollout; an empty restriction already means "all eligible", so `*`
  // stays invalid instead of being accepted as a second spelling.
  if (value === "*") return { ok: false };
  const projects = value.split(/[,;]/).map((project) => project.trim().toLowerCase());
  if (
    projects.some(
      (project) =>
        !project ||
        project.length > 63 ||
        /\s/.test(project) ||
        !PROJECT_ID_PATTERN.test(project),
    )
  ) {
    return { ok: false };
  }
  return { ok: true, value: new Set(projects) };
}

export function readRailwayConfig(env: NodeJS.ProcessEnv = process.env): RailwayConfig {
  const enabled = ENABLED_VALUES.has(
    (env.MAVLY_RAILWAY_HOSTING_ENABLED ?? "").trim().toLowerCase(),
  );
  const token = (env.RAILWAY_API_TOKEN ?? "").trim() || null;
  const workspaceId = (env.RAILWAY_WORKSPACE_ID ?? "").trim() || null;
  const parsed = parseRestriction(env.MAVLY_RAILWAY_PROJECTS);

  let problem: RailwayProblem | null = null;
  if (!enabled) problem = "disabled";
  else if (!token) problem = "missing_token";
  else if (!workspaceId) problem = "missing_workspace";
  else if (!parsed.ok) problem = "invalid_restriction";

  return {
    enabled,
    token,
    workspaceId,
    restriction: parsed.ok ? parsed.value : null,
    problem,
  };
}

export function isRailwayConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const config = readRailwayConfig(env);
  return config.enabled && config.problem === null;
}

function problemMessage(problem: RailwayProblem): string {
  switch (problem) {
    case "disabled":
      return "Railway customer publishing is not enabled on this deployment. Set MAVLY_RAILWAY_HOSTING_ENABLED=1 and redeploy Mavly.";
    case "missing_token":
      return "Railway customer publishing is missing its server-only RAILWAY_API_TOKEN.";
    case "missing_workspace":
      return "Railway customer publishing is missing its server-only RAILWAY_WORKSPACE_ID.";
    case "invalid_restriction":
      return "MAVLY_RAILWAY_PROJECTS is invalid. Use comma-separated project ids, or leave it unset so every eligible project can publish.";
  }
}

/**
 * Decide whether this owned project may use Railway customer hosting.
 *
 * This is an OPERATOR-LEVEL eligibility decision only. It does not prove
 * ownership, a deployable runtime, plan entitlement, or a free concurrency slot;
 * the publish path enforces each of those separately. Callers must not treat
 * `eligible: true` as authorization to deploy.
 */
export function railwayProjectEligibility(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
): RailwayEligibility {
  const config = readRailwayConfig(env);
  if (!config.enabled || config.problem !== null) {
    const problem = config.problem ?? "disabled";
    return {
      eligible: false,
      status: 503,
      code: problem === "disabled" ? "RAILWAY_HOSTING_DISABLED" : "RAILWAY_CONFIGURATION_ERROR",
      error: problemMessage(problem),
    };
  }

  if (config.restriction && !config.restriction.has(projectId.trim().toLowerCase())) {
    return {
      eligible: false,
      status: 503,
      code: "RAILWAY_PROJECT_RESTRICTED",
      error:
        "Railway customer publishing is temporarily restricted to another project set. Ask the operator to remove MAVLY_RAILWAY_PROJECTS or add this project id.",
    };
  }

  return { eligible: true, config };
}

/**
 * Eligibility for a project that ALREADY has a Railway deployment mapping.
 *
 * Removing a project from an optional canary — or turning the global switch off
 * while keeping valid credentials — must not strand an existing customer site on
 * a retired static path. The row stays on the Railway contract; only missing or
 * invalid provider credentials can block republish/status operations. Ownership
 * and runtime/admission checks remain the publish path's responsibility.
 */
export function railwayExistingDeploymentEligibility(
  env: NodeJS.ProcessEnv = process.env,
): RailwayEligibility {
  const config = readRailwayConfig(env);
  if (!config.token || !config.workspaceId) {
    const problem: RailwayProblem = !config.token ? "missing_token" : "missing_workspace";
    return {
      eligible: false,
      status: 503,
      code: "RAILWAY_CONFIGURATION_ERROR",
      error: problemMessage(problem),
    };
  }
  return { eligible: true, config };
}
