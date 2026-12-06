/**
 * ═══ MAVLY OPENHANDS BENCH — SERVER CONFIGURATION ═══════════════════════════
 *
 * Experimental, ADMIN-ONLY. This module is imported only by the admin route
 * and the server-side client. It never reaches a browser component.
 *
 *   MAVLY_OPENHANDS_BENCH_ENABLED   1/true/yes/on
 *   MAVLY_OPENHANDS_BENCH_URL       sidecar origin, https (http only for
 *                                   localhost in a non-production build)
 *   MAVLY_OPENHANDS_BENCH_TOKEN     internal bearer, >= 32 chars, server-only
 *   MAVLY_OPENHANDS_BENCH_TIMEOUT_SECONDS   per sidecar call (5..30, default 15)
 *   MAVLY_OPENHANDS_BENCH_WAIT_SECONDS      admin request wait (30..280, default 240)
 *   MAVLY_OPENHANDS_BENCH_POLL_MS           poll interval (1000..10000, default 3000)
 *   MAVLY_OPENHANDS_BENCH_MAX_PROMPT_CHARS  prompt cap (200..8000, default 6000)
 *
 * No database migration, generation queue, credit or payment code is involved.
 */

export const OPENHANDS_BENCH_ENABLED_ENV = "MAVLY_OPENHANDS_BENCH_ENABLED";
export const OPENHANDS_BENCH_URL_ENV = "MAVLY_OPENHANDS_BENCH_URL";
export const OPENHANDS_BENCH_TOKEN_ENV = "MAVLY_OPENHANDS_BENCH_TOKEN";
export const OPENHANDS_BENCH_TIMEOUT_ENV = "MAVLY_OPENHANDS_BENCH_TIMEOUT_SECONDS";
export const OPENHANDS_BENCH_WAIT_ENV = "MAVLY_OPENHANDS_BENCH_WAIT_SECONDS";
export const OPENHANDS_BENCH_POLL_ENV = "MAVLY_OPENHANDS_BENCH_POLL_MS";
export const OPENHANDS_BENCH_MAX_PROMPT_ENV = "MAVLY_OPENHANDS_BENCH_MAX_PROMPT_CHARS";

export const MIN_BENCH_TOKEN_LENGTH = 32;
export const MAX_BENCH_WAIT_SECONDS = 280;
export const MAX_BENCH_PROMPT_CHARS = 8_000;

export type OpenHandsBenchProblem =
  | "disabled"
  | "missing_url"
  | "invalid_url"
  | "missing_token"
  | "invalid_token"
  | "invalid_limit";

export interface OpenHandsBenchConfig {
  requested: boolean;
  ready: boolean;
  problems: OpenHandsBenchProblem[];
  /** Origin with no trailing slash. Never returned to the browser. */
  baseUrl: string;
  /** Server-only bearer. Never serialize. */
  token: string | null;
  requestTimeoutMs: number;
  startWaitSeconds: number;
  pollIntervalMs: number;
  maxPromptChars: number;
}

type BenchEnvironment = Record<string, string | undefined>;

function isOn(value: string | undefined): boolean {
  return typeof value === "string" && /^(1|true|yes|on)$/i.test(value.trim());
}

function bounded(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  problems: OpenHandsBenchProblem[],
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    problems.push("invalid_limit");
    return fallback;
  }
  return parsed;
}

function parseOrigin(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  if (url.pathname !== "/" && url.pathname !== "") return null;
  const localhost =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]" ||
    url.hostname === "::1";
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && localhost && process.env.NODE_ENV !== "production") {
    return url.origin;
  }
  return null;
}

export function parseOpenHandsBenchConfig(env: BenchEnvironment): OpenHandsBenchConfig {
  const requested = isOn(env[OPENHANDS_BENCH_ENABLED_ENV]);
  const problems: OpenHandsBenchProblem[] = [];
  if (!requested) problems.push("disabled");

  const rawUrl = (env[OPENHANDS_BENCH_URL_ENV] ?? "").trim();
  const baseUrl = rawUrl ? parseOrigin(rawUrl) : null;
  if (!rawUrl) problems.push("missing_url");
  else if (!baseUrl) problems.push("invalid_url");

  const rawToken = (env[OPENHANDS_BENCH_TOKEN_ENV] ?? "").trim();
  const token = rawToken.length >= MIN_BENCH_TOKEN_LENGTH ? rawToken : null;
  if (!rawToken) problems.push("missing_token");
  else if (!token) problems.push("invalid_token");

  const timeoutSeconds = bounded(
    env[OPENHANDS_BENCH_TIMEOUT_ENV],
    15,
    5,
    30,
    problems,
  );
  const waitSeconds = bounded(
    env[OPENHANDS_BENCH_WAIT_ENV],
    240,
    30,
    MAX_BENCH_WAIT_SECONDS,
    problems,
  );
  const pollMs = bounded(env[OPENHANDS_BENCH_POLL_ENV], 3_000, 1_000, 10_000, problems);
  const maxPromptChars = bounded(
    env[OPENHANDS_BENCH_MAX_PROMPT_ENV],
    6_000,
    200,
    MAX_BENCH_PROMPT_CHARS,
    problems,
  );

  return {
    requested,
    ready: problems.length === 0,
    problems,
    baseUrl: baseUrl ?? "",
    token,
    requestTimeoutMs: timeoutSeconds * 1_000,
    startWaitSeconds: waitSeconds,
    pollIntervalMs: pollMs,
    maxPromptChars,
  };
}

export function openHandsBenchConfig(): OpenHandsBenchConfig {
  return parseOpenHandsBenchConfig(process.env);
}

export function openHandsBenchProblemSummary(config: OpenHandsBenchConfig): string {
  if (config.ready) return "The OpenHands benchmark is configured.";
  if (config.problems.includes("disabled")) {
    return "The OpenHands benchmark is switched off for this deployment.";
  }
  if (config.problems.includes("missing_url")) {
    return "Set MAVLY_OPENHANDS_BENCH_URL to the Railway sidecar origin.";
  }
  if (config.problems.includes("invalid_url")) {
    return "MAVLY_OPENHANDS_BENCH_URL must be an https origin (http is allowed only for localhost outside production).";
  }
  if (config.problems.includes("missing_token") || config.problems.includes("invalid_token")) {
    return "Set MAVLY_OPENHANDS_BENCH_TOKEN to the sidecar bearer token (at least 32 characters).";
  }
  return `The OpenHands benchmark is not ready: ${config.problems.join(", ")}.`;
}
