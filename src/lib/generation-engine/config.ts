/**
 * ═══ GENERATION ENGINE CONFIGURATION — AUTOMATIC, KILL-SWITCHED, SERVER-ONLY ══
 *
 * The independent engine is OPT-IN but AUTOMATICALLY ROUTED once enabled. It is
 * never enabled by a single boolean: a half-configured deployment that dispatches
 * a run to a service which cannot finish it would strand the user's request, so
 * every prerequisite is required together and the caller gets an exact reason.
 *
 *   MAVLY_GENERATION_ENGINE_ENABLED          1/true/yes/on — MASTER KILL SWITCH
 *   MAVLY_GENERATION_ENGINE_URL              sidecar origin (https, or http on localhost)
 *   MAVLY_GENERATION_ENGINE_TOKEN            internal bearer, >= 32 chars, server-only
 *   MAVLY_GENERATION_ENGINE_PROJECTS         OPTIONAL canary restriction (comma/semicolon)
 *   MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS  explicit per-project opt-out (comma/semicolon)
 *   MAVLY_GENERATION_ENGINE_TIMEOUT_SECONDS  per engine call (5..30, default 15)
 *   MAVLY_GENERATION_ENGINE_POLL_MS          status poll (1000..15000, default 2000)
 *   MAVLY_GENERATION_ENGINE_MAX_WAIT_SECONDS platform-side wait for one run (30..280)
 *   MAVLY_GENERATION_ENGINE_MAX_PROMPT_CHARS prompt bound (200..8000, default 6000)
 *
 * ═══ ROUTING POLICY ═════════════════════════════════════════════════════════
 *
 * `MAVLY_GENERATION_ENGINE_ENABLED` remains the emergency kill switch. When it
 * is off, nothing is ever routed to the engine.
 *
 * When it is on:
 *   · `MAVLY_GENERATION_ENGINE_PROJECTS` is EMPTY/UNSET ⇒ every eligible project
 *     is routed automatically. No manual project-id maintenance is required.
 *   · `MAVLY_GENERATION_ENGINE_PROJECTS` is NON-EMPTY ⇒ it is a canary
 *     restriction: only those projects are routed (staging / gradual rollout).
 *   · `MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS` always wins: a listed project is
 *     never routed, even when the list above is empty.
 *
 * There is no wildcard token. An empty restriction list means "automatic",
 * a non-empty one is an exact allowlist, and the opt-out list is an exact denylist.
 * Eligibility (website only, supported framework, new project, bounded prompt) is
 * enforced separately in `eligibility.ts`; this module only answers the policy.
 *
 * ⚠️ THE TOKEN IS NEVER SERIALIZED. `engineConfigView()` exists for diagnostics
 * and deliberately omits it.
 */

export const ENGINE_ENABLED_ENV = "MAVLY_GENERATION_ENGINE_ENABLED";
export const ENGINE_PROJECTS_ENV = "MAVLY_GENERATION_ENGINE_PROJECTS";
export const ENGINE_OPTOUT_ENV = "MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS";
export const ENGINE_URL_ENV = "MAVLY_GENERATION_ENGINE_URL";
export const ENGINE_TOKEN_ENV = "MAVLY_GENERATION_ENGINE_TOKEN";
export const ENGINE_TIMEOUT_ENV = "MAVLY_GENERATION_ENGINE_TIMEOUT_SECONDS";
export const ENGINE_POLL_ENV = "MAVLY_GENERATION_ENGINE_POLL_MS";
export const ENGINE_MAX_WAIT_ENV = "MAVLY_GENERATION_ENGINE_MAX_WAIT_SECONDS";
export const ENGINE_MAX_PROMPT_ENV = "MAVLY_GENERATION_ENGINE_MAX_PROMPT_CHARS";

export const MIN_ENGINE_TOKEN_LENGTH = 32;
export const MAX_ENGINE_COHORT = 500;
export const MAX_ENGINE_OPTOUT = 500;
export const MAX_ENGINE_WAIT_SECONDS = 280;
export const MIN_ENGINE_PROMPT_CHARS = 200;
export const MAX_ENGINE_PROMPT_CHARS = 8_000;

/** The absolute ceiling for one engine run, independent of any provider. */
export const ENGINE_MAX_WALL_CLOCK_MS = 300_000;
export const ENGINE_MAX_PROVIDER_ATTEMPTS = 24;
export const ENGINE_MAX_FILES = 80;
export const ENGINE_MAX_FILE_BYTES = 256 * 1024;
export const ENGINE_MAX_TOTAL_BYTES = 1_500_000;

export type EngineConfigProblem =
  | "disabled"
  | "missing_url"
  | "invalid_url"
  | "missing_token"
  | "invalid_token"
  | "invalid_limit"
  | "invalid_cohort";

/**
 * How a project is treated by the routing policy, independent of whether the
 * service is configured. `blind` is never a result: an opted-out project is
 * always reported as such.
 */
export type EngineProjectPolicy = "eligible" | "not_in_canary" | "opted_out";

export interface EngineConfig {
  requested: boolean;
  ready: boolean;
  problems: EngineConfigProblem[];
  /** Origin with no trailing slash. Server-only; safe to log. */
  baseUrl: string;
  /** Server-only bearer. Never serialize, log or pass to a client. */
  token: string | null;
  /** Optional canary restriction. Empty means "every eligible project". */
  cohort: string[];
  /** Explicit opt-out. Always consulted. */
  optOut: string[];
  /** `automatic` when no canary restriction is configured. */
  policy: "automatic" | "restricted";
  requestTimeoutMs: number;
  pollIntervalMs: number;
  maxWaitSeconds: number;
  maxPromptChars: number;
}

type EngineEnvironment = Record<string, string | undefined>;

function isOn(value: string | undefined): boolean {
  return typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim());
}

function splitList(raw: string, limit: number): string[] {
  const entries = raw
    .split(/[,;]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const unique: string[] = [];
  for (const entry of entries) {
    if (!unique.includes(entry)) unique.push(entry);
  }
  return unique.slice(0, limit);
}

/**
 * A list entry is a project id (a routable slug). Refusing anything else stops
 * a typo or a wildcard from silently authorizing every project.
 */
function isListEntry(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(value);
}

function parseOrigin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  if (url.search || url.hash) return null;
  if (url.protocol === "https:") return url.origin;
  // Plain HTTP is accepted only for an explicitly local origin.
  if (
    url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]")
  ) {
    return url.origin;
  }
  return null;
}

function bounded(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  problems: EngineConfigProblem[],
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    problems.push("invalid_limit");
    return fallback;
  }
  return parsed;
}

/** Pure configuration parse. Reads no environment of its own. */
export function parseEngineConfig(env: EngineEnvironment): EngineConfig {
  const requested = isOn(env[ENGINE_ENABLED_ENV]);
  const problems: EngineConfigProblem[] = [];
  if (!requested) problems.push("disabled");

  const rawUrl = (env[ENGINE_URL_ENV] ?? "").trim();
  const baseUrl = rawUrl ? parseOrigin(rawUrl) : null;
  if (!rawUrl) problems.push("missing_url");
  else if (!baseUrl) problems.push("invalid_url");

  const token = (env[ENGINE_TOKEN_ENV] ?? "").trim();
  if (!token) problems.push("missing_token");
  else if (token.length < MIN_ENGINE_TOKEN_LENGTH) problems.push("invalid_token");

  /**
   * ⚠️ NEITHER LIST IS REQUIRED. An empty restriction list means automatic
   * routing for every eligible project; an empty opt-out list opts nothing out.
   * Only a MALFORMED entry is a configuration problem.
   */
  const cohort = splitList(env[ENGINE_PROJECTS_ENV] ?? "", MAX_ENGINE_COHORT);
  const optOut = splitList(env[ENGINE_OPTOUT_ENV] ?? "", MAX_ENGINE_OPTOUT);
  if (
    cohort.some((projectId) => !isListEntry(projectId)) ||
    optOut.some((projectId) => !isListEntry(projectId))
  ) {
    problems.push("invalid_cohort");
  }

  const requestTimeoutMs =
    bounded(env[ENGINE_TIMEOUT_ENV], 15, 5, 30, problems) * 1_000;
  const pollIntervalMs = bounded(env[ENGINE_POLL_ENV], 2_000, 1_000, 15_000, problems);
  const maxWaitSeconds = bounded(
    env[ENGINE_MAX_WAIT_ENV],
    240,
    30,
    MAX_ENGINE_WAIT_SECONDS,
    problems,
  );
  const maxPromptChars = bounded(
    env[ENGINE_MAX_PROMPT_ENV],
    6_000,
    MIN_ENGINE_PROMPT_CHARS,
    MAX_ENGINE_PROMPT_CHARS,
    problems,
  );

  return {
    requested,
    // A disabled engine is never "ready", even if everything else is correct.
    ready: requested && problems.length === 0,
    problems,
    baseUrl: baseUrl ?? "",
    token: token.length >= MIN_ENGINE_TOKEN_LENGTH ? token : null,
    cohort,
    optOut,
    policy: cohort.length === 0 ? "automatic" : "restricted",
    requestTimeoutMs,
    pollIntervalMs,
    maxWaitSeconds,
    maxPromptChars,
  };
}

/** This deployment's engine configuration, read at call time. */
export function engineConfig(): EngineConfig {
  return parseEngineConfig(process.env);
}

/**
 * Apply the routing policy to one project. Configuration readiness is the
 * caller's concern; this answers only "is this project opted in?".
 *
 * ⚠️ OPT-OUT WINS OVER EVERYTHING. A canary restriction and an opt-out list can
 * both name the same project; the project is then NOT routed. There is no branch
 * where a malformed or unexpected id becomes eligible.
 */
export function engineProjectPolicy(
  projectId: string,
  config: EngineConfig,
): EngineProjectPolicy {
  const id = (projectId ?? "").trim().toLowerCase();
  if (!id) return "not_in_canary";
  if (config.optOut.includes(id)) return "opted_out";
  if (config.cohort.length > 0 && !config.cohort.includes(id)) return "not_in_canary";
  return "eligible";
}

/** Diagnostics view. Deliberately omits the token. */
export function engineConfigView(config: EngineConfig = engineConfig()): {
  requested: boolean;
  ready: boolean;
  problems: EngineConfigProblem[];
  baseUrl: string;
  policy: "automatic" | "restricted";
  cohort: number;
  optOut: number;
  requestTimeoutMs: number;
  pollIntervalMs: number;
  maxWaitSeconds: number;
  maxPromptChars: number;
} {
  return {
    requested: config.requested,
    ready: config.ready,
    problems: config.problems,
    baseUrl: config.baseUrl,
    policy: config.policy,
    cohort: config.cohort.length,
    optOut: config.optOut.length,
    requestTimeoutMs: config.requestTimeoutMs,
    pollIntervalMs: config.pollIntervalMs,
    maxWaitSeconds: config.maxWaitSeconds,
    maxPromptChars: config.maxPromptChars,
  };
}

/**
 * True only when the deployment is ready AND the project's policy is eligible.
 * Kept for callers that only need a boolean; `engineProjectPolicy` carries the
 * reason so eligibility can report `cohort_mismatch` vs `opted_out`.
 */
export function isProjectInEngineCohort(
  projectId: string,
  config: EngineConfig = engineConfig(),
): boolean {
  return config.ready && engineProjectPolicy(projectId, config) === "eligible";
}
