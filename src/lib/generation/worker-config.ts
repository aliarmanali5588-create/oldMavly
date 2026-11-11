/**
 * Platform-wide generation worker configuration.
 *
 * Production deployments dispatch eligible runs to the durable queue. A
 * dedicated Railway dispatcher invokes the bounded Vercel tick endpoint;
 * worker execution and all queue access remain in the existing application.
 *
 * ⚠️ THE EXECUTION MODEL IS BOUNDED AND RESUMABLE, NOT LONG-LIVED.
 * One invocation claims exactly one job, executes the existing generation
 * pipeline inside its own generation budget (240 s, below the route's 300 s
 * function limit), and checkpoints every batch. If the budget ends mid-run the
 * pipeline's existing retry path returns the run to `retry_wait` with its
 * verified checkpoints intact; the next tick resumes the remaining paths. No
 * run state, lease fence, retry policy or credit settlement changes.
 *
 * ⚠️ TWO EXECUTION HOSTS ARE SUPPORTED, NEVER AT ONCE.
 *
 *   1. `runtime` (Phase 15): the Railway worker service builds this Next.js app,
 *      starts it on loopback only, and invokes the same authenticated tick route
 *      locally. Generation executes on Railway; Vercel keeps only the platform
 *      API. This is the target architecture.
 *   2. `remote` (legacy): the Railway dispatcher invokes the production Vercel
 *      tick over HTTPS. This is preserved, unchanged, so the transition can be
 *      verified and rolled back by stopping one Railway service — never by
 *      running two workers against the same queue.
 *
 * `project_runs` fencing makes an accidental overlap non-corrupting, but it is
 * still two consumers of one queue; the runbook requires exactly one.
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
    workerId: sanitizeWorkerId("platform-generation-worker"),
    production: env.NODE_ENV === "production" && productionRuntime,
    problems,
  };
}

/** This deployment's configuration, read at call time. */
export function generationWorkerConfig(): GenerationWorkerConfig {
  return parseWorkerConfig(process.env);
}

/**
 * True when this process was declared the self-hosted worker runtime.
 *
 * Pure. It is a marker, not a capability: the tick route still authenticates the
 * caller with `CRON_SECRET` and the worker still claims one fenced job at a time.
 */
export function isSelfHostedWorkerExecution(
  env: WorkerEnvironment = process.env,
): boolean {
  return (
    env[WORKER_EXECUTION_ENV]?.trim().toLowerCase() === WORKER_EXECUTION_RUNTIME &&
    env.NODE_ENV === "production"
  );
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
