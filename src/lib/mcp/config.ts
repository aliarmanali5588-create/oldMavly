/**
 * ═══ MAVLY MCP — CONFIG ═════════════════════════════════════════════════════
 *
 * Server-only configuration for the MCP surface. Follows the repository's flag
 * convention: env flag, optional cohort, explicit refusal reason.
 *
 * ⚠️ DISABLED BY DEFAULT. The route refuses before doing any work when the flag is
 * off, so a deployment that has not opted in has no MCP surface at all — not a
 * surface that answers with an error, and certainly not an unauthenticated one.
 */

export const MCP_ENABLED_ENV = "MAVLY_MCP_ENABLED";
export const MCP_PROJECTS_ENV = "MAVLY_MCP_PROJECTS";

export type McpReason = "disabled" | "not_in_cohort" | "enabled";

export interface McpConfig {
  enabled: boolean;
  reason: McpReason;
  /** Server name reported during initialization. */
  serverName: string;
  /** Server version reported during initialization. */
  serverVersion: string;
  /** Maximum tool invocations per principal per window. */
  rateLimitPerWindow: number;
  /** Rate-limit window, in seconds. */
  rateLimitWindowSeconds: number;
  /** Per-invocation timeout. */
  toolTimeoutMs: number;
  /** Maximum serialized tool output, in bytes. */
  maxOutputBytes: number;
  /** Whether tools that mutate state may run at all. */
  allowMutations: boolean;
  /** Whether production-affecting operations may run at all. */
  allowProductionOperations: boolean;
  /**
   * Origins permitted to call the endpoint.
   *
   * ⚠️ EMPTY MEANS SAME-ORIGIN ONLY, NOT "ANY ORIGIN". An empty allowlist that
   * admitted everything would be the single worst default in this file.
   */
  allowedOrigins: string[];
}

export const MCP_SERVER_NAME = "mavly-mcp";
export const MCP_SERVER_VERSION = "1.0.0";

export const DEFAULT_MCP_CONFIG: McpConfig = {
  enabled: false,
  reason: "disabled",
  serverName: MCP_SERVER_NAME,
  serverVersion: MCP_SERVER_VERSION,
  rateLimitPerWindow: 120,
  rateLimitWindowSeconds: 60,
  toolTimeoutMs: 30_000,
  maxOutputBytes: 256 * 1024,
  // ⚠️ MUTATIONS AND PRODUCTION OPERATIONS ARE OFF UNTIL EXPLICITLY ENABLED.
  // A read-only MCP surface is useful on its own and is the safe default.
  allowMutations: false,
  allowProductionOperations: false,
  allowedOrigins: [],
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

export function parseMcpCohort(raw: string | undefined): Set<string> | "all" | null {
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

export function readMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig {
  const enabled = parseBoolean(env[MCP_ENABLED_ENV]);
  const cohort = parseMcpCohort(env[MCP_PROJECTS_ENV]);

  const origins = (env.MAVLY_MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin !== "");

  const config: McpConfig = {
    ...DEFAULT_MCP_CONFIG,
    enabled,
    reason: enabled ? "enabled" : "disabled",
    rateLimitPerWindow: parsePositiveInt(env.MAVLY_MCP_RATE_LIMIT, 120, 1000),
    rateLimitWindowSeconds: parsePositiveInt(env.MAVLY_MCP_RATE_WINDOW_SECONDS, 60, 3600),
    toolTimeoutMs: parsePositiveInt(env.MAVLY_MCP_TOOL_TIMEOUT_MS, 30_000, 120_000),
    maxOutputBytes: parsePositiveInt(env.MAVLY_MCP_MAX_OUTPUT_BYTES, 256 * 1024, 1024 * 1024),
    allowMutations: parseBoolean(env.MAVLY_MCP_ALLOW_MUTATIONS),
    allowProductionOperations: parseBoolean(env.MAVLY_MCP_ALLOW_PRODUCTION),
    allowedOrigins: origins,
  };

  if (enabled && cohort !== null && cohort !== "all") {
    config.reason = "not_in_cohort";
  }

  return config;
}

export function isMcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return readMcpConfig(env).enabled;
}

export function isMcpProject(projectId: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const config = readMcpConfig(env);
  if (!config.enabled) return false;
  const cohort = parseMcpCohort(env[MCP_PROJECTS_ENV]);
  if (cohort === null) return true;
  if (cohort === "all") return true;
  return cohort.has(projectId);
}

export function mcpRefusal(reason: McpReason): string {
  switch (reason) {
    case "disabled":
      return "The Mavly MCP server is disabled. Set MAVLY_MCP_ENABLED=1 to enable it.";
    case "not_in_cohort":
      return "This project is not in the MCP cohort (MAVLY_MCP_PROJECTS).";
    case "enabled":
      return "The Mavly MCP server is enabled.";
  }
}
