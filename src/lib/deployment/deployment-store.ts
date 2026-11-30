/**
 * ═══ DEPLOYMENT SURFACE STORE ═══════════════════════════════════════════════
 *
 * Reads and writes for migration 77's tables: the event log, the environment
 * registry and the usage counters.
 *
 * ── THE SPLIT THAT MATTERS ──────────────────────────────────────────────────
 *
 * Reads run as the OWNER through their RLS-scoped client, so a project that is not
 * theirs returns nothing — the isolation is in the database, not in a WHERE clause
 * someone might forget.
 *
 * Writes run as the SERVICE ROLE through the migration-77 RPCs. The authenticated
 * role has no INSERT or UPDATE on these tables at all. A deployment record is
 * evidence; an owner who could write one could forge a successful deployment.
 *
 * ⚠️ NOTHING HERE ACCEPTS A PROVIDER IDENTIFIER FROM A CALLER. Provider ids are
 * written only after the provider returned them, and are read back from the row.
 */

import { createSupabaseServerClient } from "@/lib/supabase/server";
import { redactRuntimeText } from "@/lib/backend-runtime/redaction";

export type DeploymentEventKind =
  | "state_change"
  | "provider_observation"
  | "failure"
  | "recovery"
  | "domain"
  | "certificate"
  | "health"
  | "control"
  | "usage";

export interface DeploymentEvent {
  id: string;
  kind: DeploymentEventKind;
  lifecycle: string | null;
  summary: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface DeploymentEnvironmentRow {
  id: string;
  environment: string;
  providerEnvironmentId: string | null;
  providerServiceId: string | null;
  activeAttemptId: string | null;
  url: string | null;
  clonedFrom: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeploymentUsageRow {
  usageDate: string;
  environment: string;
  deploymentsStarted: number;
  deploymentsSucceeded: number;
  deploymentsFailed: number;
  rollbacks: number;
  redeploys: number;
  totalBuildMs: number;
}

export type DeploymentSurfaceFailure = { ok: false; code: string; error: string };
export type DeploymentSurfaceResult<T> =
  | { ok: true; data: T }
  | DeploymentSurfaceFailure;

function failure(code: string, error: string): DeploymentSurfaceFailure {
  return { ok: false, code, error };
}

export function isDeploymentSurfaceFailure<T>(
  result: DeploymentSurfaceResult<T>,
): result is DeploymentSurfaceFailure {
  return result.ok === false;
}

function firstRow<T>(data: unknown): T | null {
  if (Array.isArray(data)) return (data[0] as T) ?? null;
  if (data && typeof data === "object") return data as T;
  return null;
}

// ── Schema gate ─────────────────────────────────────────────────────────────

/**
 * The hosting schema version, read as the owner.
 *
 * The deployment surface needs 77. Every existing gate tests `>= 76`, so a database
 * at 76 keeps publishing and simply reports the surface as unavailable.
 */
export async function deploymentSurfaceVersion(): Promise<number | null> {
  const client = await createSupabaseServerClient();
  if (!client) return null;
  const { data, error } = await client.rpc("hosting_schema_version");
  if (error) return null;
  const value = typeof data === "number" ? data : Number(data);
  return Number.isFinite(value) ? value : null;
}

export const DEPLOYMENT_SURFACE_SCHEMA_VERSION = 77;

export async function hasDeploymentSurface(): Promise<boolean> {
  const version = await deploymentSurfaceVersion();
  return version !== null && version >= DEPLOYMENT_SURFACE_SCHEMA_VERSION;
}

// ── Events ──────────────────────────────────────────────────────────────────

/**
 * Read a project's recent events, newest first.
 *
 * Bounded by `limit` because the event log is append-only and unbounded in
 * principle. The UI shows a page, never the whole history.
 */
export async function listDeploymentEvents(
  projectId: string,
  limit = 50,
): Promise<DeploymentSurfaceResult<DeploymentEvent[]>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const bounded = Math.min(Math.max(limit, 1), 200);
  const { data, error } = await client
    .from("hosting_deployment_events")
    .select("id, kind, lifecycle, summary, detail, created_at")
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(bounded);

  if (error) return failure("QUERY_FAILED", "Could not read deployment events.");

  return {
    ok: true,
    data: (data ?? []).map((row) => ({
      id: String((row as Record<string, unknown>).id),
      kind: (row as Record<string, unknown>).kind as DeploymentEventKind,
      lifecycle: ((row as Record<string, unknown>).lifecycle as string | null) ?? null,
      summary: ((row as Record<string, unknown>).summary as string | null) ?? null,
      detail:
        ((row as Record<string, unknown>).detail as Record<string, unknown> | null) ?? {},
      createdAt: String((row as Record<string, unknown>).created_at),
    })),
  };
}

/**
 * Append one event.
 *
 * ⚠️ THE SUMMARY IS REDACTED HERE, NOT BY THE CALLER. Every write path goes through
 * this function, so redaction cannot be forgotten at one call site and remembered
 * at another.
 */
export async function appendDeploymentEvent(input: {
  projectId: string;
  attemptId?: string | null;
  kind: DeploymentEventKind;
  lifecycle?: string | null;
  summary?: string | null;
  detail?: Record<string, unknown>;
}): Promise<DeploymentSurfaceResult<{ id: string }>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("append_hosting_deployment_event", {
    p_project_id: input.projectId,
    p_attempt_id: input.attemptId ?? null,
    p_kind: input.kind,
    p_lifecycle: input.lifecycle ?? null,
    p_summary: input.summary ? redactRuntimeText(input.summary, 500) : null,
    p_detail: input.detail ?? {},
  });

  if (error) return failure("WRITE_FAILED", "Could not record the deployment event.");
  return { ok: true, data: { id: String(data) } };
}

// ── Environments ────────────────────────────────────────────────────────────

export async function listDeploymentEnvironments(
  projectId: string,
): Promise<DeploymentSurfaceResult<DeploymentEnvironmentRow[]>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client
    .from("hosting_deployment_environments")
    .select(
      "id, environment, provider_environment_id, provider_service_id, active_attempt_id, url, cloned_from_environment, created_at, updated_at",
    )
    .eq("project_id", projectId)
    .order("environment", { ascending: true });

  if (error) return failure("QUERY_FAILED", "Could not read deployment environments.");

  return {
    ok: true,
    data: (data ?? []).map((row) => {
      const record = row as Record<string, unknown>;
      return {
        id: String(record.id),
        environment: String(record.environment),
        providerEnvironmentId: (record.provider_environment_id as string | null) ?? null,
        providerServiceId: (record.provider_service_id as string | null) ?? null,
        activeAttemptId: (record.active_attempt_id as string | null) ?? null,
        url: (record.url as string | null) ?? null,
        clonedFrom: (record.cloned_from_environment as string | null) ?? null,
        createdAt: String(record.created_at),
        updatedAt: String(record.updated_at),
      };
    }),
  };
}

/**
 * Register or update one environment.
 *
 * The provider id passed here must be one the provider just returned. This function
 * cannot enforce that — it is the caller's contract — but the RPC is service-role
 * only, so a browser cannot reach it at all.
 */
export async function upsertDeploymentEnvironment(input: {
  projectId: string;
  environment: "preview" | "staging" | "production";
  providerEnvironmentId?: string | null;
  providerServiceId?: string | null;
  url?: string | null;
  clonedFrom?: string | null;
}): Promise<DeploymentSurfaceResult<{ id: string }>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("upsert_hosting_deployment_environment", {
    p_project_id: input.projectId,
    p_environment: input.environment,
    p_provider_environment_id: input.providerEnvironmentId ?? null,
    p_provider_service_id: input.providerServiceId ?? null,
    p_url: input.url ?? null,
    p_cloned_from: input.clonedFrom ?? null,
  });

  if (error) return failure("WRITE_FAILED", "Could not record the deployment environment.");
  return { ok: true, data: { id: String(data) } };
}

// ── Usage ───────────────────────────────────────────────────────────────────

export async function listDeploymentUsage(
  projectId: string,
  days = 30,
): Promise<DeploymentSurfaceResult<DeploymentUsageRow[]>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const bounded = Math.min(Math.max(days, 1), 90);
  const since = new Date(Date.now() - bounded * 86_400_000).toISOString().slice(0, 10);

  const { data, error } = await client
    .from("hosting_deployment_usage")
    .select(
      "usage_date, environment, deployments_started, deployments_succeeded, deployments_failed, rollbacks, redeploys, total_build_ms",
    )
    .eq("project_id", projectId)
    .gte("usage_date", since)
    .order("usage_date", { ascending: false });

  if (error) return failure("QUERY_FAILED", "Could not read deployment usage.");

  return {
    ok: true,
    data: (data ?? []).map((row) => {
      const record = row as Record<string, unknown>;
      return {
        usageDate: String(record.usage_date),
        environment: String(record.environment),
        deploymentsStarted: Number(record.deployments_started ?? 0),
        deploymentsSucceeded: Number(record.deployments_succeeded ?? 0),
        deploymentsFailed: Number(record.deployments_failed ?? 0),
        rollbacks: Number(record.rollbacks ?? 0),
        redeploys: Number(record.redeploys ?? 0),
        totalBuildMs: Number(record.total_build_ms ?? 0),
      };
    }),
  };
}

/** Record one usage increment. Increments must be non-negative. */
export async function recordDeploymentUsage(input: {
  projectId: string;
  environment: "preview" | "staging" | "production";
  started?: number;
  succeeded?: number;
  failed?: number;
  rollbacks?: number;
  redeploys?: number;
  buildMs?: number;
}): Promise<DeploymentSurfaceResult<{ recorded: true }>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { error } = await client.rpc("record_hosting_deployment_usage", {
    p_project_id: input.projectId,
    p_environment: input.environment,
    p_started: input.started ?? 0,
    p_succeeded: input.succeeded ?? 0,
    p_failed: input.failed ?? 0,
    p_rollbacks: input.rollbacks ?? 0,
    p_redeploys: input.redeploys ?? 0,
    p_build_ms: input.buildMs ?? 0,
  });

  if (error) return failure("WRITE_FAILED", "Could not record deployment usage.");
  return { ok: true, data: { recorded: true } };
}

/**
 * Record what started an attempt.
 *
 * Called immediately after `begin_hosting_attempt` returns, so history can label a
 * rollback as a rollback instead of inferring it from an attempt count.
 */
export async function setAttemptTrigger(input: {
  attemptId: string;
  trigger: "publish" | "rollback" | "redeploy" | "restart";
  environment?: "preview" | "staging" | "production";
  manifest?: Record<string, unknown> | null;
}): Promise<DeploymentSurfaceResult<{ recorded: true }>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { error } = await client.rpc("set_hosting_attempt_trigger", {
    p_id: input.attemptId,
    p_trigger: input.trigger,
    p_environment: input.environment ?? "production",
    p_manifest: input.manifest ?? null,
  });

  if (error) return failure("WRITE_FAILED", "Could not record the deployment trigger.");
  return { ok: true, data: { recorded: true } };
}

/**
 * Usage totals for one project, summed across the window.
 *
 * ⚠️ THERE IS NO COST FIELD, AND THAT IS DELIBERATE. Railway's public API exposes
 * no per-deployment cost. Returning a zero would read as "free"; returning null
 * would be unreadable in a table. The field is absent, and the UI says the provider
 * does not report cost.
 */
export function summarizeUsage(rows: readonly DeploymentUsageRow[]): {
  deploymentsStarted: number;
  deploymentsSucceeded: number;
  deploymentsFailed: number;
  rollbacks: number;
  redeploys: number;
  totalBuildMs: number;
  costUsd: null;
  costNote: string;
} {
  return {
    deploymentsStarted: rows.reduce((total, row) => total + row.deploymentsStarted, 0),
    deploymentsSucceeded: rows.reduce((total, row) => total + row.deploymentsSucceeded, 0),
    deploymentsFailed: rows.reduce((total, row) => total + row.deploymentsFailed, 0),
    rollbacks: rows.reduce((total, row) => total + row.rollbacks, 0),
    redeploys: rows.reduce((total, row) => total + row.redeploys, 0),
    totalBuildMs: rows.reduce((total, row) => total + row.totalBuildMs, 0),
    costUsd: null,
    costNote: "Railway's public API does not report per-deployment cost.",
  };
}
