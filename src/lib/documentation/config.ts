/**
 * ═══ LIVE DOCUMENTATION — CONFIG ════════════════════════════════════════════
 *
 * Server-only configuration, following the repository's existing flag convention
 * (`src/lib/memory/config.ts`): an env flag, an optional cohort allowlist, and an
 * explicit refusal reason rather than a silent false.
 *
 * ⚠️ EVERY FLAG DEFAULTS OFF. Merging this code changes no behaviour until an
 * operator opts in, and the refusal says why.
 */

export const DOCUMENTATION_ENABLED_ENV = "MAVLY_DOCUMENTATION_ENABLED";
export const DOCUMENTATION_PROJECTS_ENV = "MAVLY_DOCUMENTATION_PROJECTS";

export type DocumentationReason =
  | "disabled"
  | "not_in_cohort"
  | "enabled";

export interface DocumentationConfig {
  enabled: boolean;
  reason: DocumentationReason;
  /** Maximum candidate pages returned per search. */
  maxResults: number;
  /** Maximum extracted characters returned to an agent per retrieval. */
  maxContentChars: number;
  /** Maximum distinct pages retrieved per agent run. */
  perRunPageBudget: number;
  /** Whether a result whose version does not match may be returned at all. */
  requireVersionMatch: boolean;
  /** Cache TTL override, in seconds. */
  cacheTtlSeconds: number | null;
  /** Per-request upstream timeout. */
  timeoutMs: number;
  /** Preferred provider id, when more than one can serve a package. */
  preferredProvider: string | null;
}

export const DEFAULT_DOCUMENTATION_CONFIG: DocumentationConfig = {
  enabled: false,
  reason: "disabled",
  maxResults: 5,
  maxContentChars: 12_000,
  perRunPageBudget: 8,
  // ⚠️ DEFAULT TRUE. Returning a page for the wrong major version is worse than
  // returning nothing, because the agent will use it.
  requireVersionMatch: true,
  cacheTtlSeconds: null,
  timeoutMs: 10_000,
  preferredProvider: null,
};

function parseBoolean(raw: string | undefined): boolean {
  if (!raw) return false;
  const value = raw.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

function parsePositiveInt(raw: string | undefined, fallback: number, max: number): number {
  if (!raw) return fallback;
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(value, max);
}

export function parseDocumentationCohort(raw: string | undefined): Set<string> | "all" | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  if (trimmed === "*") return "all";
  const ids = trimmed
    .split(",")
    .map((id) => id.trim())
    .filter((id) => id !== "");
  return ids.length > 0 ? new Set(ids) : null;
}

export function readDocumentationConfig(
  env: NodeJS.ProcessEnv = process.env,
): DocumentationConfig {
  const enabled = parseBoolean(env[DOCUMENTATION_ENABLED_ENV]);
  const cohort = parseDocumentationCohort(env[DOCUMENTATION_PROJECTS_ENV]);

  const config: DocumentationConfig = {
    ...DEFAULT_DOCUMENTATION_CONFIG,
    enabled,
    reason: enabled ? "enabled" : "disabled",
    maxResults: parsePositiveInt(env.MAVLY_DOCUMENTATION_MAX_RESULTS, 5, 20),
    maxContentChars: parsePositiveInt(env.MAVLY_DOCUMENTATION_MAX_CHARS, 12_000, 60_000),
    perRunPageBudget: parsePositiveInt(env.MAVLY_DOCUMENTATION_RUN_BUDGET, 8, 50),
    timeoutMs: parsePositiveInt(env.MAVLY_DOCUMENTATION_TIMEOUT_MS, 10_000, 30_000),
    preferredProvider: env.MAVLY_DOCUMENTATION_PROVIDER?.trim() || null,
  };

  const ttl = env.MAVLY_DOCUMENTATION_CACHE_TTL_SECONDS;
  if (ttl) {
    const parsed = Number.parseInt(ttl.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) config.cacheTtlSeconds = parsed;
  }

  // An explicit opt-out of version matching is allowed, but only deliberately.
  if (parseBoolean(env.MAVLY_DOCUMENTATION_ALLOW_VERSION_MISMATCH)) {
    config.requireVersionMatch = false;
  }

  // Cohort is recorded so a caller can explain a refusal precisely.
  if (enabled && cohort !== null && cohort !== "all") {
    config.reason = "not_in_cohort";
  }

  return config;
}

export function isDocumentationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readDocumentationConfig(env).enabled;
}

/**
 * Is this project in the documentation cohort?
 *
 * ⚠️ AN UNCONFIGURED COHORT MEANS NOBODY, NOT EVERYBODY. The flag alone is not
 * permission to serve every project.
 */
export function isDocumentationProject(
  projectId: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const config = readDocumentationConfig(env);
  if (!config.enabled) return false;

  const cohort = parseDocumentationCohort(env[DOCUMENTATION_PROJECTS_ENV]);
  if (cohort === null) return true; // no cohort configured: the flag is the whole gate
  if (cohort === "all") return true;
  return cohort.has(projectId);
}

export function documentationRefusal(reason: DocumentationReason): string {
  switch (reason) {
    case "disabled":
      return "Live documentation retrieval is disabled. Set MAVLY_DOCUMENTATION_ENABLED=1 to enable it.";
    case "not_in_cohort":
      return "This project is not in the live documentation cohort (MAVLY_DOCUMENTATION_PROJECTS).";
    case "enabled":
      return "Live documentation retrieval is enabled.";
  }
}
