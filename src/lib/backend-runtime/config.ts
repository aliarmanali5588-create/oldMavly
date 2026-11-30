/**
 * ═══ GENERATED BACKEND RUNTIME CONFIGURATION ════════════════════════════════
 *
 * One explicit operator switch, plus fixed safety bounds. Provider credentials
 * and the project-secret encryption key are read by their existing modules and
 * are never copied or returned here.
 *
 * `MAVLY_BACKEND_RUNTIME_ENABLED` is server-only and off unless truthy. Without
 * it every control-plane route fails closed with RUNTIME_DISABLED and the public
 * ingress returns 404 (it does not reveal whether a key exists).
 */

export const RUNTIME_ENABLED_ENV = "MAVLY_BACKEND_RUNTIME_ENABLED";

export const RUNTIME_WEBHOOK_MAX_BODY_BYTES = 256 * 1024;
export const RUNTIME_WEBHOOK_TIMEOUT_MS = 8_000;
export const RUNTIME_WEBHOOK_INLINE_ATTEMPTS = 3;
export const RUNTIME_INGRESS_RATE_WINDOW_MS = 60_000;
export const RUNTIME_INGRESS_RATE_MAX = 120;
export const RUNTIME_CRON_TIMEOUT_MS = 15_000;
export const RUNTIME_LOG_PAGE_SIZE = 50;
export const RUNTIME_LOG_PAGE_SIZE_MAX = 100;

export interface RuntimeFeatureState {
  enabled: boolean;
  problem: string | null;
}

export function runtimeFeatureState(env: NodeJS.ProcessEnv = process.env): RuntimeFeatureState {
  const raw = (env[RUNTIME_ENABLED_ENV] ?? "").trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(raw)) {
    return { enabled: true, problem: null };
  }
  return {
    enabled: false,
    problem: `The generated backend runtime is disabled. Set ${RUNTIME_ENABLED_ENV}=true on the server.`,
  };
}

/** The fixed generated-app cron authentication header (same scheme as webhooks). */
export const RUNTIME_CRON_SECRET_ENV = "RUNTIME_CRON_SECRET";

export function isRuntimeBuildableFramework(framework: string): boolean {
  return framework === "next-app-router";
}
