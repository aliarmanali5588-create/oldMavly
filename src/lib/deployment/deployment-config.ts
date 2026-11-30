/**
 * ═══ DEPLOYMENT CONFIGURATION ═══════════════════════════════════════════════
 *
 * Server-only switches for the deployment surface. Every flag defaults to OFF, so
 * merging this code changes nothing until an operator turns it on.
 *
 * ── WHY FLAGS AT ALL ────────────────────────────────────────────────────────
 *
 * The brief's Phase 19 asks for a gradual rollout behind feature flags. The
 * existing publish pipeline is already live, so the new surface must be able to
 * appear beside it without changing what the old one does. Each flag gates one
 * capability, so a problem with previews cannot take down publishing.
 *
 * ⚠️ NO `NEXT_PUBLIC_` PREFIX. These are read on the server only.
 */

const ENABLED_VALUES = new Set(["1", "true", "yes", "on"]);

function flag(env: NodeJS.ProcessEnv, name: string): boolean {
  return ENABLED_VALUES.has((env[name] ?? "").trim().toLowerCase());
}

export interface DeploymentConfig {
  /**
   * The unified deployment API (`/api/deployments/*`). Off by default: the
   * existing `/api/vcaas/.../deployments/*` routes keep working either way.
   */
  unifiedApiEnabled: boolean;
  /** Build and runtime log retrieval. */
  logsEnabled: boolean;
  /** Preview/staging environments. */
  environmentsEnabled: boolean;
  /** Cancel, stop and redeploy as owner actions. */
  controlsEnabled: boolean;
  /** Deployment event log and usage counters. */
  observabilityEnabled: boolean;
  /** Maximum log lines returned in one response. */
  maxLogLines: number;
  /** How many deployments a history page returns. */
  historyPageSize: number;
  /** Maximum history page size a caller may request. */
  historyPageSizeMax: number;
}

const DEFAULT_MAX_LOG_LINES = 200;
const DEFAULT_HISTORY_PAGE_SIZE = 20;
const DEFAULT_HISTORY_PAGE_SIZE_MAX = 100;

function boundedInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

export function readDeploymentConfig(env: NodeJS.ProcessEnv = process.env): DeploymentConfig {
  return {
    unifiedApiEnabled: flag(env, "MAVLY_DEPLOYMENT_API_ENABLED"),
    logsEnabled: flag(env, "MAVLY_DEPLOYMENT_LOGS_ENABLED"),
    environmentsEnabled: flag(env, "MAVLY_DEPLOYMENT_ENVIRONMENTS_ENABLED"),
    controlsEnabled: flag(env, "MAVLY_DEPLOYMENT_CONTROLS_ENABLED"),
    observabilityEnabled: flag(env, "MAVLY_DEPLOYMENT_OBSERVABILITY_ENABLED"),
    maxLogLines: boundedInt(env.MAVLY_DEPLOYMENT_MAX_LOG_LINES, DEFAULT_MAX_LOG_LINES, 1, 500),
    historyPageSize: boundedInt(
      env.MAVLY_DEPLOYMENT_HISTORY_PAGE_SIZE,
      DEFAULT_HISTORY_PAGE_SIZE,
      1,
      DEFAULT_HISTORY_PAGE_SIZE_MAX,
    ),
    historyPageSizeMax: boundedInt(
      env.MAVLY_DEPLOYMENT_HISTORY_PAGE_SIZE_MAX,
      DEFAULT_HISTORY_PAGE_SIZE_MAX,
      1,
      200,
    ),
  };
}

/**
 * The environment names Mavly will create on a provider.
 *
 * Deliberately a closed list. The brief says not to introduce custom environments
 * unless the provider and product model support them; Railway supports arbitrary
 * names, but Mavly's product model has exactly these three, and an open list would
 * let a client create an unbounded number of environments.
 */
export const DEPLOYMENT_ENVIRONMENT_TYPES = ["preview", "staging", "production"] as const;

export type DeploymentEnvironmentType = (typeof DEPLOYMENT_ENVIRONMENT_TYPES)[number];

export function isDeploymentEnvironmentType(
  value: unknown,
): value is DeploymentEnvironmentType {
  return (
    typeof value === "string" &&
    (DEPLOYMENT_ENVIRONMENT_TYPES as readonly string[]).includes(value)
  );
}

/**
 * The provider environment NAME Mavly uses for each type.
 *
 * ⚠️ `production` maps to the environment the existing publish pipeline already
 * created and deployed into. It is NOT a new environment — reusing the existing
 * one is what keeps every live customer site where it is.
 */
export const PROVIDER_ENVIRONMENT_NAMES: Record<DeploymentEnvironmentType, string> = {
  production: "production",
  staging: "staging",
  preview: "preview",
};

/** Environments whose deletion is refused outright. */
export function isProtectedEnvironment(type: DeploymentEnvironmentType): boolean {
  return type === "production";
}

/** How many preview environments one project may hold at once. */
export const MAX_PREVIEW_ENVIRONMENTS_PER_PROJECT = 3;

/** Preview environments older than this are eligible for cleanup. */
export const PREVIEW_ENVIRONMENT_RETENTION_HOURS = 72;
