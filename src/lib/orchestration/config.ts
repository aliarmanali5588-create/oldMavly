import { isRoutableProjectSlug } from "@/lib/project-slug";
import { parseWorkerConfig } from "@/lib/generation/worker-config";

export const DEPLOYMENT_APPROVAL_REQUIRED_ENV = "MAVLY_DEPLOYMENT_APPROVAL_REQUIRED";
export const DEPLOYMENT_APPROVAL_TTL_ENV = "MAVLY_DEPLOYMENT_APPROVAL_TTL_MINUTES";

/** Historical cohort variable retained only to avoid weakening its approval gate. */
const LEGACY_APPROVAL_COHORT_ENV = "MAVLY_MULTI_AGENT_PROJECTS";
const LEGACY_ORCHESTRATION_ENABLED_ENV = "MAVLY_MULTI_AGENT_ENABLED";
const LEGACY_OPENROUTER_KEY_ENV = "OPENROUTER_API_KEY";
const LEGACY_COHORT_LIMIT = 500;

export const DEFAULT_APPROVAL_TTL_MINUTES = 60;
export const MIN_APPROVAL_TTL_MINUTES = 5;
export const MAX_APPROVAL_TTL_MINUTES = 1_440;

export type DeploymentApprovalEnvironment = Record<string, string | undefined>;

function isOn(value: string | undefined): boolean {
  return typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim());
}

function boundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const parsed = Number(raw?.trim());
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function legacyApprovalCohortAllows(
  projectId: string,
  env: DeploymentApprovalEnvironment,
): boolean {
  if (!isOn(env[LEGACY_ORCHESTRATION_ENABLED_ENV])) return false;
  const rawCohort = env[LEGACY_APPROVAL_COHORT_ENV] ?? "";
  const cohort: string[] = [];
  for (const entry of rawCohort
    .split(/[,;]+/)
    .map((item) => item.trim().toLowerCase())) {
    if (entry && !cohort.includes(entry)) cohort.push(entry);
  }
  const boundedCohort = cohort.slice(0, LEGACY_COHORT_LIMIT);
  if (
    boundedCohort.length === 0 ||
    boundedCohort.some((entry) => !isRoutableProjectSlug(entry))
  ) {
    return false;
  }
  const worker = parseWorkerConfig(env);
  return (
    worker.ready &&
    !!env.SUPABASE_SERVICE_ROLE_KEY?.trim() &&
    !!env[LEGACY_OPENROUTER_KEY_ENV]?.trim() &&
    boundedCohort.includes(projectId.trim().toLowerCase())
  );
}

export interface DeploymentApprovalConfig {
  required: boolean;
  ttlMinutes: number;
}

export function parseDeploymentApprovalConfig(
  env: DeploymentApprovalEnvironment,
): DeploymentApprovalConfig {
  return {
    required: isOn(env[DEPLOYMENT_APPROVAL_REQUIRED_ENV]),
    ttlMinutes: boundedInt(
      env[DEPLOYMENT_APPROVAL_TTL_ENV],
      DEFAULT_APPROVAL_TTL_MINUTES,
      MIN_APPROVAL_TTL_MINUTES,
      MAX_APPROVAL_TTL_MINUTES,
    ),
  };
}

export function deploymentApprovalConfig(): DeploymentApprovalConfig {
  return parseDeploymentApprovalConfig(process.env);
}

/**
 * Preserve the old automatic approval gate for configurations that were
 * actually eligible for specialist orchestration; no specialist code is run.
 */
export function deploymentApprovalRequiredFor(
  projectId: string,
  env: DeploymentApprovalEnvironment = process.env,
): boolean {
  if (parseDeploymentApprovalConfig(env).required) return true;

  const project = projectId.trim().toLowerCase();
  if (!isRoutableProjectSlug(project)) return false;
  return legacyApprovalCohortAllows(project, env);
}
