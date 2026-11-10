/**
 * Platform-wide generation worker configuration.
 *
 * Production deployments dispatch eligible runs to the durable queue. The queue
 * is consumed by a bounded Vercel Cron invocation
 * (`/api/internal/generation-worker/tick`), not by a long-lived external host.
 *
 * ⚠️ THE EXECUTION MODEL IS BOUNDED AND RESUMABLE, NOT LONG-LIVED.
 * One invocation claims exactly one job, executes the existing generation
 * pipeline inside its own generation budget (240 s, below the route's 300 s
 * function limit), and checkpoints every batch. If the budget ends mid-run the
 * pipeline's existing retry path returns the run to `retry_wait` with its
 * verified checkpoints intact; the next tick resumes the remaining paths. No
 * run state, lease fence, retry policy or credit settlement changes.
 *
 * ⚠️ NO OTHER HOST EXISTS. AWS and Render were removed. There is no
 * `MAVLY_RENDER_WORKER`, no Cloudflare scheduler and no Railway worker for
 * Mavly's own queue — Railway is reserved for customer workloads.
 */

import { sanitizeWorkerId } from "./leases";

export const SERVICE_ROLE_ENV = "SUPABASE_SERVICE_ROLE_KEY";
export const SUPABASE_URL_ENV = "NEXT_PUBLIC_SUPABASE_URL";
/** Vercel sets this and signs its cron requests with `Authorization: Bearer`. */
export const CRON_SECRET_ENV = "CRON_SECRET";

export type WorkerConfigProblem = "missing_service_role" | "missing_supabase_url";

export interface GenerationWorkerConfig {
  /** Production dispatch is automatic; there is no worker feature flag. */
  requested: boolean;
  ready: boolean;
  workerId: string;
  production: boolean;
  problems: WorkerConfigProblem[];
}

export type WorkerEnvironment = Record<string, string | undefined>;

/** Pure configuration parse. Reads no environment of its own. */
export function parseWorkerConfig(env: WorkerEnvironment): GenerationWorkerConfig {
  const problems: WorkerConfigProblem[] = [];
  if (!env[SERVICE_ROLE_ENV]?.trim()) problems.push("missing_service_role");
  if (!env[SUPABASE_URL_ENV]?.trim()) problems.push("missing_supabase_url");

  const productionRuntime = env.VERCEL_ENV === "production";

  return {
    requested: true,
    ready: problems.length === 0,
    workerId: sanitizeWorkerId("vercel-cron-generation-worker"),
    production: env.NODE_ENV === "production" && productionRuntime,
    problems,
  };
}

/** This deployment's configuration, read at call time. */
export function generationWorkerConfig(): GenerationWorkerConfig {
  return parseWorkerConfig(process.env);
}

/**
 * Production runs use the durable worker globally; local development and
 * preview deployments preserve the existing inline path.
 */
export function dispatchModeForProject(
  _projectId: string,
  config: GenerationWorkerConfig = generationWorkerConfig(),
): "worker" | "inline" {
  return config.production ? "worker" : "inline";
}
