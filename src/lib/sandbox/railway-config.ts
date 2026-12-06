/**
 * ═══ RAILWAY SANDBOX CONFIGURATION — EXPLICIT, AND DELIBERATELY GATED ═══════
 *
 * Railway Sandboxes are a real, capable product. This module makes Mavly's use
 * of them explicit and refuses to pretend they are equivalent to the current
 * providers where they are not.
 *
 * ═══ THE SECURITY GAP THAT GATES EVERYTHING ═════════════════════════════════
 *
 * Railway exposes exactly two network modes:
 *
 *   ISOLATED  → outbound internet, no private network   (the default)
 *   PRIVATE   → outbound internet AND the environment's private network
 *
 * Neither is a host allowlist, and neither can deny egress while the sandbox is
 * still alive. Mavly's current controls are stronger:
 *
 *   · verification allows exactly registry.npmjs.org, fonts.googleapis.com and
 *     fonts.gstatic.com (`VERIFICATION_ALLOWED_HOSTS`);
 *   · the live preview denies ALL egress after install (`denyOut: 0.0.0.0/0`);
 *   · the Android build runs with deny-all network.
 *
 * A build sandbox that can reach the whole internet is a real regression: a
 * generated dependency's install script could exfiltrate the workspace or reach
 * an arbitrary endpoint. The mission forbids weakening security for speed, so
 * Railway cannot be enabled for untrusted build execution by a single flag.
 *
 * `MAVLY_RAILWAY_SANDBOX_EGRESS_ACK` exists so the gap is an explicit, recorded
 * operator decision, and the config still reports `securityEquivalent: false`.
 * Nothing in the production verification path reads this module: it is used by
 * the admin diagnostic only until a host-level egress control exists.
 *
 *   MAVLY_RAILWAY_SANDBOX_ENABLED       1/true/yes/on
 *   MAVLY_RAILWAY_SANDBOX_TOKEN         project token (preferred, env-scoped)
 *   RAILWAY_API_TOKEN                   account/workspace token (needs env id)
 *   RAILWAY_ENVIRONMENT_ID              required with an account token
 *   MAVLY_RAILWAY_SANDBOX_IDLE_MINUTES  1..120 (default 30)
 *   MAVLY_RAILWAY_SANDBOX_CPU           0.5..8 (default 2)
 *   MAVLY_RAILWAY_SANDBOX_MEMORY_GB     0.5..16 (default 2)
 *   MAVLY_RAILWAY_SANDBOX_EGRESS_ACK    must be exactly `1` to authorize use
 *
 * ⚠️ THE TOKEN IS SERVER-ONLY. It is never serialized, logged or returned.
 */

export const RAILWAY_SANDBOX_ENABLED_ENV = "MAVLY_RAILWAY_SANDBOX_ENABLED";
/**
 * A DEDICATED name, not the bare `RAILWAY_TOKEN` many Railway CLIs export. A
 * host that happens to carry a CLI token must not silently authorize sandbox
 * creation, and this token must stay distinct from the customer-hosting
 * `RAILWAY_API_TOKEN` (different privilege scope, different blast radius).
 */
export const RAILWAY_PROJECT_TOKEN_ENV = "MAVLY_RAILWAY_SANDBOX_TOKEN";
export const RAILWAY_API_TOKEN_ENV = "RAILWAY_API_TOKEN";
export const RAILWAY_ENVIRONMENT_ID_ENV = "RAILWAY_ENVIRONMENT_ID";
export const RAILWAY_IDLE_MINUTES_ENV = "MAVLY_RAILWAY_SANDBOX_IDLE_MINUTES";
export const RAILWAY_CPU_ENV = "MAVLY_RAILWAY_SANDBOX_CPU";
export const RAILWAY_MEMORY_ENV = "MAVLY_RAILWAY_SANDBOX_MEMORY_GB";
export const RAILWAY_EGRESS_ACK_ENV = "MAVLY_RAILWAY_SANDBOX_EGRESS_ACK";

export const RAILWAY_MIN_IDLE_MINUTES = 1;
export const RAILWAY_MAX_IDLE_MINUTES = 120;
export const RAILWAY_MIN_CPU = 0.5;
export const RAILWAY_MAX_CPU = 8;
export const RAILWAY_MIN_MEMORY_GB = 0.5;
export const RAILWAY_MAX_MEMORY_GB = 16;

/** Published per-environment sandbox caps, by Railway plan. */
export const RAILWAY_SANDBOX_CAPS = {
  trial: 10,
  free: 10,
  hobby: 50,
  pro: 100,
} as const;

export interface RailwaySandboxCapabilities {
  provider: "railway";
  /** Can the sandbox be limited to an explicit host allowlist? */
  egressHostAllowlist: false;
  /** Can egress be denied entirely while the sandbox stays alive? */
  egressDenyAll: false;
  /** Is a per-command timeout native (rather than emulated by markers)? */
  commandTimeout: true;
  /** Do commands survive the client that started them? */
  detachedSessions: true;
  /** Can a custom image be pinned per sandbox (vs. a template)? */
  customImage: false;
  /** Largest published per-environment sandbox count. */
  maximumSandboxesPerEnvironment: number;
}

/**
 * The capability report is a constant, not a guess: it is the documented
 * Railway Sandbox surface at the time of the audit. It exists so a caller can
 * refuse a migration instead of discovering the gap in production.
 */
export function railwaySandboxCapabilities(): RailwaySandboxCapabilities {
  return {
    provider: "railway",
    egressHostAllowlist: false,
    egressDenyAll: false,
    commandTimeout: true,
    detachedSessions: true,
    customImage: false,
    maximumSandboxesPerEnvironment: RAILWAY_SANDBOX_CAPS.pro,
  };
}

/**
 * True when Railway cannot express the control the caller needs. Kept as a
 * function so a future Railway release that adds egress policy flips this in
 * one place instead of silently keeping an obsolete assumption.
 */
export function railwayEgressIsEquivalent(required: "allowlist" | "deny-all"): boolean {
  const capabilities = railwaySandboxCapabilities();
  return required === "allowlist" ? capabilities.egressHostAllowlist : capabilities.egressDenyAll;
}

export type RailwaySandboxProblem =
  | "disabled"
  | "missing_token"
  | "missing_environment"
  | "invalid_limit"
  | "egress_not_acknowledged";

export interface RailwaySandboxConfig {
  requested: boolean;
  ready: boolean;
  problems: RailwaySandboxProblem[];
  /** Server-only. Never serialize. */
  token: string | null;
  authType: "project-token" | "account-token";
  environmentId: string | null;
  idleTimeoutMinutes: number;
  cpu: number;
  memoryGB: number;
  /** True only when the operator explicitly accepted the egress gap. */
  egressAcknowledged: boolean;
  securityEquivalent: boolean;
  capabilities: RailwaySandboxCapabilities;
}

type RailwayEnvironment = Record<string, string | undefined>;

function isOn(value: string | undefined): boolean {
  return typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim());
}

function boundedNumber(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  problems: RailwaySandboxProblem[],
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    problems.push("invalid_limit");
    return fallback;
  }
  return parsed;
}

/** Pure parse. Reads no environment of its own. */
export function parseRailwaySandboxConfig(env: RailwayEnvironment): RailwaySandboxConfig {
  const requested = isOn(env[RAILWAY_SANDBOX_ENABLED_ENV]);
  const problems: RailwaySandboxProblem[] = [];
  if (!requested) problems.push("disabled");

  const projectToken = (env[RAILWAY_PROJECT_TOKEN_ENV] ?? "").trim();
  const accountToken = (env[RAILWAY_API_TOKEN_ENV] ?? "").trim();
  const environmentId = (env[RAILWAY_ENVIRONMENT_ID_ENV] ?? "").trim() || null;

  let token: string | null = null;
  let authType: "project-token" | "account-token" = "project-token";
  if (projectToken) {
    token = projectToken;
    authType = "project-token";
  } else if (accountToken) {
    token = accountToken;
    authType = "account-token";
    if (!environmentId) problems.push("missing_environment");
  } else {
    problems.push("missing_token");
  }

  const idleTimeoutMinutes = boundedNumber(
    env[RAILWAY_IDLE_MINUTES_ENV],
    30,
    RAILWAY_MIN_IDLE_MINUTES,
    RAILWAY_MAX_IDLE_MINUTES,
    problems,
  );
  const cpu = boundedNumber(env[RAILWAY_CPU_ENV], 2, RAILWAY_MIN_CPU, RAILWAY_MAX_CPU, problems);
  const memoryGB = boundedNumber(
    env[RAILWAY_MEMORY_ENV],
    2,
    RAILWAY_MIN_MEMORY_GB,
    RAILWAY_MAX_MEMORY_GB,
    problems,
  );

  /**
   * The acknowledgement is exact. "true", "yes" or "1 " is not enough for a
   * decision that removes a security control; the operator types `1`.
   */
  const egressAcknowledged = (env[RAILWAY_EGRESS_ACK_ENV] ?? "").trim() === "1";
  if (!egressAcknowledged) problems.push("egress_not_acknowledged");

  const capabilities = railwaySandboxCapabilities();

  return {
    requested,
    ready: requested && problems.length === 0,
    problems,
    token,
    authType,
    environmentId,
    idleTimeoutMinutes,
    cpu,
    memoryGB,
    egressAcknowledged,
    // Railway is never equivalent today; the field is explicit so a diagnostic
    // cannot imply otherwise.
    securityEquivalent: false,
    capabilities,
  };
}

export function railwaySandboxConfig(): RailwaySandboxConfig {
  return parseRailwaySandboxConfig(process.env);
}

/** Diagnostics view. Deliberately omits the token and environment id. */
export function railwaySandboxConfigView(config: RailwaySandboxConfig = railwaySandboxConfig()): {
  requested: boolean;
  ready: boolean;
  problems: RailwaySandboxProblem[];
  authType: "project-token" | "account-token";
  idleTimeoutMinutes: number;
  cpu: number;
  memoryGB: number;
  egressAcknowledged: boolean;
  securityEquivalent: boolean;
  capabilities: RailwaySandboxCapabilities;
} {
  return {
    requested: config.requested,
    ready: config.ready,
    problems: config.problems,
    authType: config.authType,
    idleTimeoutMinutes: config.idleTimeoutMinutes,
    cpu: config.cpu,
    memoryGB: config.memoryGB,
    egressAcknowledged: config.egressAcknowledged,
    securityEquivalent: config.securityEquivalent,
    capabilities: config.capabilities,
  };
}
