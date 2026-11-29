/**
 * ═══ OPT-IN ADAPTIVE AGENTS FOR NORMAL DURABLE GENERATION ═════════════════════
 *
 * The separate engineering-review API is unchanged. This configuration controls
 * a DIFFERENT, deliberately opt-in surface: extra Architect / Reviewer / Tester
 * calls attached to an existing worker-dispatched generation run.
 *
 * ⚠️ THE CODER IS STILL `generateApp`. Enabling this does not create a second
 * generation pipeline, does not change the fixed model catalog, and does not
 * touch credit pricing or the credit ledger. The extra calls are real paid
 * provider calls, so they require an explicit flag AND an explicit project
 * cohort. `*` and an empty entry are refused.
 *
 * This module is pure. It reads no environment unless `normalGenerationAgentsConfig()`
 * is called explicitly.
 */

export const NORMAL_GENERATION_AGENTS_ENABLED_ENV =
  "MAVLY_NORMAL_GENERATION_AGENTS_ENABLED";
export const NORMAL_GENERATION_AGENTS_PROJECTS_ENV =
  "MAVLY_NORMAL_GENERATION_AGENTS_PROJECTS";
export const NORMAL_GENERATION_AGENTS_MAX_INVOCATIONS_ENV =
  "MAVLY_NORMAL_GENERATION_AGENTS_MAX_INVOCATIONS";
export const NORMAL_GENERATION_AGENTS_MAX_REWORK_CYCLES_ENV =
  "MAVLY_NORMAL_GENERATION_AGENTS_MAX_REWORK_CYCLES";

export type NormalGenerationAgentsProblem =
  | "explicit_cohort_required"
  | "invalid_max_invocations"
  | "invalid_max_rework_cycles";

export interface NormalGenerationAgentsConfig {
  /** True only when the flag and at least one valid explicit project id are present. */
  enabled: boolean;
  requested: boolean;
  projects: readonly string[];
  maxInvocations: number;
  maxReworkCycles: number;
  problems: readonly NormalGenerationAgentsProblem[];
}

export type NormalGenerationAgentEnvironment = Readonly<
  Record<string, string | undefined>
>;

const DEFAULT_MAX_INVOCATIONS = 6;
const DEFAULT_MAX_REWORK_CYCLES = 1;
const MAX_INVOCATIONS_CEILING = 20;
const MAX_REWORK_CYCLES_CEILING = 2;

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

function integerEnv(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): { value: number; valid: boolean } {
  const text = (value ?? "").trim();
  if (!text) return { value: fallback, valid: true };
  if (!/^\d+$/.test(text)) return { value: fallback, valid: false };
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { value: fallback, valid: false };
  }
  return { value: parsed, valid: true };
}

/** Deterministic, secret-free parse used by both the worker and focused tests. */
export function parseNormalGenerationAgentsConfig(
  env: NormalGenerationAgentEnvironment,
): NormalGenerationAgentsConfig {
  const requested = truthy(env[NORMAL_GENERATION_AGENTS_ENABLED_ENV]);
  const entries = (env[NORMAL_GENERATION_AGENTS_PROJECTS_ENV] ?? "")
    .split(",")
    .map((item) => item.trim());
  /**
   * `*` is never a project id and a blank entry is never a valid project id.
   * Both refuse the whole cohort rather than being silently dropped: an operator
   * typo must not quietly narrow a wildcard into one paid project.
   */
  const explicitCohortInvalid =
    requested && entries.some((item) => item.length === 0 || item === "*");
  const projects = entries.filter((item) => item.length > 0 && item !== "*");
  const invocations = integerEnv(
    env[NORMAL_GENERATION_AGENTS_MAX_INVOCATIONS_ENV],
    DEFAULT_MAX_INVOCATIONS,
    1,
    MAX_INVOCATIONS_CEILING,
  );
  const rework = integerEnv(
    env[NORMAL_GENERATION_AGENTS_MAX_REWORK_CYCLES_ENV],
    DEFAULT_MAX_REWORK_CYCLES,
    0,
    MAX_REWORK_CYCLES_CEILING,
  );

  const problems: NormalGenerationAgentsProblem[] = [];
  if (requested && (explicitCohortInvalid || projects.length === 0)) {
    problems.push("explicit_cohort_required");
  }
  if (!invocations.valid) problems.push("invalid_max_invocations");
  if (!rework.valid) problems.push("invalid_max_rework_cycles");

  return {
    enabled: requested && projects.length > 0 && problems.length === 0,
    requested,
    projects: [...new Set(projects)].sort(),
    maxInvocations: invocations.value,
    maxReworkCycles: rework.value,
    problems,
  };
}

/** This deployment's configuration, parsed at call time on the generation worker. */
export function normalGenerationAgentsConfig(): NormalGenerationAgentsConfig {
  return parseNormalGenerationAgentsConfig(process.env);
}

export interface NormalGenerationAgentsCapability {
  enabled: boolean;
  reason: string | null;
}

/** A truthful, non-enumerating capability answer for one owned project. */
export function normalGenerationAgentsCapability(
  projectId: string,
  config: NormalGenerationAgentsConfig = normalGenerationAgentsConfig(),
): NormalGenerationAgentsCapability {
  if (!config.requested) return { enabled: false, reason: "disabled" };
  if (!config.enabled) {
    return { enabled: false, reason: config.problems[0] ?? "disabled" };
  }
  if (!config.projects.includes(projectId)) {
    return { enabled: false, reason: "project_not_in_cohort" };
  }
  return { enabled: true, reason: null };
}
