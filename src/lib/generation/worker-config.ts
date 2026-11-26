/**
 * Platform-wide generation worker configuration.
 *
 * Mavly's Vercel platform writes production admissions to the durable
 * `project_runs` queue. Only the Railway generation-worker service executes
 * those runs: it starts this same Next.js app on loopback and invokes the
 * authenticated tick route locally. There is no AWS, Render or Vercel dispatch
 * target and no host-selection flag.
 *
 * ⚠️ THE EXECUTION MODEL IS BOUNDED AND RESUMABLE, NOT LONG-LIVED.
 * One invocation claims exactly one job, executes the existing generation
 * pipeline inside its own generation budget (240 s, below the route's 300 s
 * function limit), and checkpoints every batch. If the budget ends mid-run the
 * pipeline's existing retry path returns the run to `retry_wait` with its
 * verified checkpoints intact; the next tick resumes the remaining paths. No
 * run state, lease fence, retry policy or credit settlement changes.
 *
 * The worker identity is explicit so queue rows, leases and diagnostics identify
 * the Railway runtime instead of a removed legacy worker. Migration 71 requires a
 * Railway-only claim proof at the database boundary and preserves the existing
 * run/checkpoint model.
 */

import { sanitizeWorkerId } from "./leases";

export const SERVICE_ROLE_ENV = "SUPABASE_SERVICE_ROLE_KEY";
export const SUPABASE_URL_ENV = "NEXT_PUBLIC_SUPABASE_URL";
/** Shared manually configured bearer secret for the Railway dispatcher. */
export const CRON_SECRET_ENV = "CRON_SECRET";
/**
 * Declares that this process IS the generation worker runtime.
 *
 * Set to `runtime` only on the Railway worker service. It lets the tick route
 * authorize a self-hosted production process that has no `VERCEL_ENV`; the route
 * still requires the server-only bearer secret, and no request carries a run,
 * project or owner.
 */
export const WORKER_EXECUTION_ENV = "MAVLY_GENERATION_WORKER_EXECUTION";
export const WORKER_EXECUTION_RUNTIME = "runtime";
export const WORKER_CLAIM_SECRET_ENV = "MAVLY_GENERATION_WORKER_CLAIM_SECRET";
/** Explicit, log-safe identity written with claims and worker diagnostics. */
export const GENERATION_WORKER_ID = "railway-generation-worker";
const RAILWAY_RUNTIME_ID_ENV_VARS = [
  "RAILWAY_PROJECT_ID",
  "RAILWAY_ENVIRONMENT_ID",
  "RAILWAY_SERVICE_ID",
  "RAILWAY_DEPLOYMENT_ID",
] as const;

export type WorkerConfigProblem = "missing_service_role" | "missing_supabase_url";

export interface GenerationWorkerConfig {
  /** Production dispatch is automatic; there is no worker feature flag. */
  requested: boolean;
  ready: boolean;
  claimReady: boolean;
  railwayRuntime: boolean;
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
  const claimSecret = env[WORKER_CLAIM_SECRET_ENV]?.trim() ?? "";

  const productionRuntime = env.VERCEL_ENV === "production";

  return {
    requested: true,
    ready: problems.length === 0,
    claimReady: claimSecret.length >= 32,
    railwayRuntime: isSelfHostedWorkerExecution(env),
    workerId: sanitizeWorkerId(GENERATION_WORKER_ID),
    production: env.NODE_ENV === "production" && productionRuntime,
    problems,
  };
}

/** This deployment's configuration, read at call time. */
export function generationWorkerConfig(): GenerationWorkerConfig {
  return parseWorkerConfig(process.env);
}

/**
 * True only for a production self-hosted process with the explicit runtime
 * marker and all provider-injected Railway identity fields.
 *
 * Pure. The tick route still authenticates with `CRON_SECRET`; the claim RPC
 * independently requires the private Railway proof.
 */
export function isSelfHostedWorkerExecution(
  env: WorkerEnvironment = process.env,
): boolean {
  return (
    env[WORKER_EXECUTION_ENV]?.trim().toLowerCase() === WORKER_EXECUTION_RUNTIME &&
    env.NODE_ENV === "production" &&
    !env.VERCEL_ENV &&
    RAILWAY_RUNTIME_ID_ENV_VARS.every((name) => Boolean(env[name]?.trim()))
  );
}

/**
 * Production admissions use the durable worker globally. Railway must not need
 * a Vercel marker to be recognized: `railwayRuntime` is the positive Railway
 * signal. It still requires the runtime marker, production NODE_ENV, the absence
 * of Vercel identity and all four provider-injected Railway ids. The worker tick
 * routes separately refuse every Vercel process, so this is admission only.
 */
export function dispatchModeForProject(
  _projectId: string,
  config: GenerationWorkerConfig = generationWorkerConfig(),
): "worker" | "inline" {
  return config.production || config.railwayRuntime ? "worker" : "inline";
}
