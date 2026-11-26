/**
 * ═══ CUSTOMER HOSTING PERSISTENCE (MIGRATION 72) ═════════════════════════════
 *
 * Two strictly separated halves:
 *
 *   · OWNER RPCs use the caller's session client. Every one of them re-checks
 *     `public.projects (project_id, user_id)` inside SQL, so a route that skipped
 *     its own ownership check still cannot read or begin another owner's attempt.
 *   · WORKER RPCs use the confined service-role client and are executable only by
 *     `service_role`. They are lease-fenced: a reconciler can advance only the row
 *     it claimed.
 *
 * No secret, provider token, DNS value or build log is stored here. Domain rows
 * contain hostnames and provider-visible DNS requirements only.
 */

import { WORKER_CLAIM_SECRET_ENV } from "@/lib/generation/worker-config";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { createSupabaseHostingWorkerClient } from "@/lib/supabase/worker";

import type { HostingLifecycle } from "./lifecycle";

export type HostingStoreFailure = { ok: false; code: string; error: string };
export type HostingStoreResult<T> = { ok: true; data: T } | HostingStoreFailure;

export function isHostingStoreFailure<T>(
  result: HostingStoreResult<T>,
): result is HostingStoreFailure {
  return result.ok === false;
}

function failure(code: string, error: string): HostingStoreFailure {
  return { ok: false, code, error };
}

function dbFailure(scope: string, error: { code?: string; message?: string }): HostingStoreFailure {
  console.error(`[customer-hosting] ${scope} failed`, { code: error.code ?? "UNKNOWN" });
  /**
   * Migration 72/76 RPCs and tables are operator prerequisites. Normalise every
   * spelling of "missing schema/function" to one code so callers cannot mistake
   * an unapplied migration for a DNS, capacity or generic database failure.
   */
  const raw = error.code ?? "UNKNOWN";
  const code =
    raw === "MIGRATION_REQUIRED" ||
    raw === "42P01" ||
    raw === "42883" ||
    raw === "PGRST202"
      ? "MIGRATION_REQUIRED"
      : raw;
  return failure(code, error.message ?? "The hosting record could not be saved.");
}

/**
 * The hosting worker reuses migration 71's private Railway claim proof. It is
 * read only here, passed only to the proof RPC, never logged or stored. A weak
 * or missing secret is refused before a claim RPC is attempted.
 */
function hostingClaimSecret(): string | null {
  const secret = process.env[WORKER_CLAIM_SECRET_ENV]?.trim() ?? "";
  return secret.length >= 32 ? secret : null;
}

/** Migration 76 capability preflight for the worker tick (after migration 72). */
export async function hostingSchemaVersion(): Promise<number | null> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return null;
  const { data, error } = await client.rpc("hosting_schema_version");
  if (error) return null;
  const version = typeof data === "number" ? data : Number(data);
  return Number.isInteger(version) ? version : null;
}

/**
 * The same marker through an owner-scoped client. `hosting_schema_version()` is
 * granted to `authenticated`, and the browser-facing publish/domain paths must
 * refuse work the worker would later refuse for a missing migration.
 */
export async function hostingSchemaVersionForOwner(): Promise<number | null> {
  const client = await createSupabaseServerClient();
  if (!client) return null;
  const { data, error } = await client.rpc("hosting_schema_version");
  if (error) return null;
  const version = typeof data === "number" ? data : Number(data);
  return Number.isInteger(version) ? version : null;
}

/** PostgREST serialises an RPC returning TABLE(...) as an array of rows. */
function firstRow<T>(data: unknown): T | null {
  if (Array.isArray(data)) return (data[0] as T) ?? null;
  if (data && typeof data === "object") return data as T;
  return null;
}

// ───────────────────────────── attempts (owner) ─────────────────────────────

export interface HostingAttemptSummary {
  id: string;
  lifecycle: HostingLifecycle;
  attempt: number;
  hostname: string | null;
  railwayDeploymentId: string | null;
  sourceCommitSha: string | null;
  dnsStatus: string | null;
  certificateStatus: string | null;
  healthStatus: string | null;
  errorCode: string | null;
  errorSummary: string | null;
  startedAt: string;
  finishedAt: string | null;
}

export async function beginHostingAttempt(input: {
  projectId: string;
  sourceCommitSha: string;
  hostname: string;
  sourceRepository?: string | null;
  sourceBranch?: string | null;
}): Promise<
  HostingStoreResult<{
    id: string;
    lifecycle: HostingLifecycle;
    attempt: number;
    reused: boolean;
  }>
> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("begin_hosting_attempt", {
    p_project_id: input.projectId,
    p_source_commit_sha: input.sourceCommitSha,
    p_hostname: input.hostname,
    p_source_repository: input.sourceRepository ?? null,
    p_source_branch: input.sourceBranch ?? null,
  });
  if (error) return dbFailure("begin attempt", error);

  const row = firstRow<{
    id: string;
    lifecycle: HostingLifecycle;
    attempt: number;
    reused: boolean;
  }>(data);
  if (!row?.id) return failure("INVALID_RESPONSE", "The hosting attempt could not be started.");
  return {
    ok: true,
    data: {
      id: row.id,
      lifecycle: row.lifecycle,
      attempt: Number(row.attempt ?? 1),
      reused: row.reused === true,
    },
  };
}

export async function listHostingAttempts(
  projectId: string,
  limit = 12,
): Promise<HostingStoreResult<HostingAttemptSummary[]>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("list_hosting_attempts", {
    p_project_id: projectId,
    p_limit: limit,
  });
  if (error) return dbFailure("list attempts", error);

  const rows = Array.isArray(data) ? data : [];
  return {
    ok: true,
    data: rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      lifecycle: row.lifecycle as HostingLifecycle,
      attempt: Number(row.attempt ?? 1),
      hostname: (row.hostname as string | null) ?? null,
      railwayDeploymentId: (row.railway_deployment_id as string | null) ?? null,
      sourceCommitSha: (row.source_commit_sha as string | null) ?? null,
      dnsStatus: (row.dns_status as string | null) ?? null,
      certificateStatus: (row.certificate_status as string | null) ?? null,
      healthStatus: (row.health_status as string | null) ?? null,
      errorCode: (row.error_code as string | null) ?? null,
      errorSummary: (row.error_summary as string | null) ?? null,
      startedAt: String(row.started_at ?? ""),
      finishedAt: (row.finished_at as string | null) ?? null,
    })),
  };
}

/**
 * Persist the provider identifiers a publish has just obtained. Owner-checked and
 * limited to the pre-readiness lifecycle states; readiness remains worker-owned.
 */
export async function recordHostingAttemptResources(input: {
  id: string;
  lifecycle: Exclude<
    HostingLifecycle,
    "ready" | "failed" | "cancelled" | "deleted" | "verifying_dns" | "issuing_certificate" | "verifying_site"
  >;
  fields: {
    railway_project_id?: string | null;
    railway_service_id?: string | null;
    railway_environment_id?: string | null;
    railway_deployment_id?: string | null;
    custom_domain_id?: string | null;
    previous_deployment_id?: string | null;
    source_repository?: string | null;
    source_branch?: string | null;
  };
}): Promise<HostingStoreResult<boolean>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("record_hosting_attempt_resources", {
    p_id: input.id,
    p_lifecycle: input.lifecycle,
    p_fields: input.fields,
  });
  if (error) return dbFailure("record attempt resources", error);
  return { ok: true, data: data === true };
}

/**
 * Record an owner-observed failure. A client can never mark an attempt ready;
 * success and readiness stay worker-owned.
 */
export async function failHostingAttempt(input: {
  id: string;
  errorCode: string;
  errorSummary: string;
}): Promise<HostingStoreResult<boolean>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("fail_hosting_attempt", {
    p_id: input.id,
    p_error_code: input.errorCode,
    p_error_summary: input.errorSummary,
  });
  if (error) return dbFailure("fail attempt", error);
  return { ok: true, data: data === true };
}

/** Re-open the SAME commit after a terminal failure (owner-initiated retry). */
export async function reopenHostingAttempt(
  attemptId: string,
): Promise<HostingStoreResult<boolean>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("reopen_hosting_attempt", { p_id: attemptId });
  if (error) return dbFailure("reopen attempt", error);
  return { ok: true, data: data === true };
}

// ────────────────────────── attempts (service role) ─────────────────────────

export interface ClaimedHostingAttempt {
  id: string;
  projectId: string;
  ownerId: string;
  lifecycle: HostingLifecycle;
  hostname: string | null;
  railwayProjectId: string | null;
  railwayServiceId: string | null;
  railwayEnvironmentId: string | null;
  railwayDeploymentId: string | null;
  customDomainId: string | null;
  sourceCommitSha: string | null;
  attempt: number;
  retryCount: number;
  startedAt: string;
}

function mapClaimed(row: Record<string, unknown>): ClaimedHostingAttempt {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    ownerId: String(row.owner_id),
    lifecycle: row.lifecycle as HostingLifecycle,
    hostname: (row.hostname as string | null) ?? null,
    railwayProjectId: (row.railway_project_id as string | null) ?? null,
    railwayServiceId: (row.railway_service_id as string | null) ?? null,
    railwayEnvironmentId: (row.railway_environment_id as string | null) ?? null,
    railwayDeploymentId: (row.railway_deployment_id as string | null) ?? null,
    customDomainId: (row.custom_domain_id as string | null) ?? null,
    sourceCommitSha: (row.source_commit_sha as string | null) ?? null,
    attempt: Number(row.attempt ?? 1),
    retryCount: Number(row.retry_count ?? 0),
    startedAt: String(row.started_at ?? ""),
  };
}

/**
 * Re-prove the attempt's owner through the service-role client before the worker
 * touches any provider or project state. The attempt row was created by an
 * owner-checked RPC, but the claim is a separate process and a compromised or
 * stale row must never let the worker write another owner's deployment.
 */
export async function verifyHostingAttemptOwner(
  projectId: string,
  ownerId: string,
): Promise<boolean> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return false;
  const { data, error } = await client
    .from("projects")
    .select("user_id")
    .eq("project_id", projectId)
    .maybeSingle();
  if (error || !data) return false;
  return String((data as { user_id?: unknown }).user_id ?? "") === ownerId;
}

export async function claimHostingAttempts(
  workerId: string,
  limit = 2,
  leaseSeconds = 120,
): Promise<HostingStoreResult<ClaimedHostingAttempt[]>> {
  const claimSecret = hostingClaimSecret();
  if (!claimSecret) {
    return failure("WORKER_CLAIM_UNAVAILABLE", "The Railway worker claim proof is not configured.");
  }
  const client = createSupabaseHostingWorkerClient();
  if (!client) return failure("UNAVAILABLE", "The hosting worker is not configured.");

  const { data, error } = await client.rpc("claim_hosting_attempts", {
    p_claim_secret: claimSecret,
    p_worker_id: workerId,
    p_limit: limit,
    p_lease_seconds: leaseSeconds,
  });
  if (error) {
    if (error.code === "42501") {
      return failure("WORKER_CLAIM_UNAUTHORIZED", "The Railway worker claim proof was refused.");
    }
    if (error.code === "55000" || error.code === "42883") {
      return failure("MIGRATION_REQUIRED", "Migration 71 is required before hosting claims.");
    }
    return dbFailure("claim attempts", error);
  }
  const rows = Array.isArray(data) ? data : [];
  return { ok: true, data: rows.map(mapClaimed) };
}

export interface HostingAttemptPatch {
  railway_project_id?: string | null;
  railway_service_id?: string | null;
  railway_environment_id?: string | null;
  railway_deployment_id?: string | null;
  previous_deployment_id?: string | null;
  custom_domain_id?: string | null;
  dns_status?: string | null;
  certificate_status?: string | null;
  health_status?: string | null;
  error_code?: string | null;
  error_summary?: string | null;
  retry_count?: number;
  next_retry_at?: string | null;
}

export async function advanceHostingAttempt(input: {
  id: string;
  workerId: string;
  lifecycle: HostingLifecycle;
  patch?: HostingAttemptPatch;
}): Promise<HostingStoreResult<boolean>> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return failure("UNAVAILABLE", "The hosting worker is not configured.");

  const { data, error } = await client.rpc("advance_hosting_attempt", {
    p_id: input.id,
    p_worker_id: input.workerId,
    p_lifecycle: input.lifecycle,
    p_fields: input.patch ?? {},
  });
  if (error) return dbFailure("advance attempt", error);
  return { ok: true, data: data === true };
}

export async function releaseHostingAttempt(input: {
  id: string;
  workerId: string;
  delaySeconds: number;
  errorCode: string;
  errorSummary: string;
}): Promise<HostingStoreResult<boolean>> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return failure("UNAVAILABLE", "The hosting worker is not configured.");

  const { data, error } = await client.rpc("release_hosting_attempt", {
    p_id: input.id,
    p_worker_id: input.workerId,
    p_delay_seconds: input.delaySeconds,
    p_error_code: input.errorCode,
    p_error_summary: input.errorSummary,
  });
  if (error) return dbFailure("release attempt", error);
  return { ok: true, data: data === true };
}

/**
 * Fenced write of an attempt AND the project's current deployment mapping.
 * Used only by the reconciler; it reuses the attempt's worker lease.
 */
export async function applyHostingAttemptResult(input: {
  id: string;
  workerId: string;
  lifecycle: HostingLifecycle;
  patch?: HostingAttemptPatch;
}): Promise<HostingStoreResult<boolean>> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return failure("UNAVAILABLE", "The hosting worker is not configured.");

  const { data, error } = await client.rpc("apply_hosting_attempt_result", {
    p_attempt_id: input.id,
    p_worker_id: input.workerId,
    p_lifecycle: input.lifecycle,
    p_fields: input.patch ?? {},
  });
  if (error) return dbFailure("apply attempt result", error);
  return { ok: true, data: data === true };
}

/**
 * Route metadata write from the worker. The SQL function is service-role
 * executable and server-only; the origin is validated against the Railway
 * hostname shape before it is stored.
 */
export async function syncHostRouteAsWorker(input: {
  projectId: string;
  hostname: string;
  railwayOrigin: string | null;
  active: boolean;
  secretHash: string;
}): Promise<HostingStoreResult<boolean>> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return failure("UNAVAILABLE", "The hosting worker is not configured.");

  const { data, error } = await client.rpc("sync_customer_host_route", {
    p_project_id: input.projectId,
    p_hostname: input.hostname,
    p_railway_origin: input.railwayOrigin,
    p_active: input.active,
    p_secret_hash: input.secretHash,
  });
  if (error) return dbFailure("sync host route", error);
  return { ok: true, data: data === true };
}

// ───────────────────────── domain state (owner + worker) ────────────────────

export type CustomerDomainReadiness = "pending" | "verified" | "live" | "failed" | "removing";

export interface CustomerDomainRecord {
  hostname: string;
  /** Ownership: the customer's TXT record was proven. */
  ownershipStatus: "pending_verification" | "verified";
  /** Ownership challenge shown only to the project owner. */
  verificationToken: string;
  readiness: CustomerDomainReadiness;
  railwayDomainId: string | null;
  dnsTarget: string | null;
  routingRecords: Array<{ type: string; name: string; value: string }>;
  dnsStatus: string | null;
  certificateStatus: string | null;
  failureCode: string | null;
  failureMessage: string | null;
  createdAt: string;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
}

function routingRecordsOf(value: unknown): Array<{ type: string; name: string; value: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string" || typeof record.value !== "string") return [];
    return [
      {
        type: typeof record.type === "string" ? record.type : "CNAME",
        name: record.name,
        value: record.value,
      },
    ];
  });
}

export async function listCustomerDomains(
  projectId: string,
): Promise<HostingStoreResult<CustomerDomainRecord[]>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("list_customer_custom_domains", {
    p_project_id: projectId,
  });
  if (error) return dbFailure("list customer domains", error);

  const rows = Array.isArray(data) ? data : [];
  return {
    ok: true,
    data: rows.map((row: Record<string, unknown>) => ({
      hostname: String(row.hostname),
      ownershipStatus: (row.status as CustomerDomainRecord["ownershipStatus"]) ?? "pending_verification",
      verificationToken: String(row.verification_token ?? ""),
      readiness: (row.readiness as CustomerDomainReadiness) ?? "pending",
      railwayDomainId: (row.railway_domain_id as string | null) ?? null,
      dnsTarget: (row.dns_target as string | null) ?? null,
      routingRecords: routingRecordsOf(row.routing_records),
      dnsStatus: (row.dns_status as string | null) ?? null,
      certificateStatus: (row.certificate_status as string | null) ?? null,
      failureCode: (row.failure_code as string | null) ?? null,
      failureMessage: (row.failure_message as string | null) ?? null,
      createdAt: String(row.created_at ?? ""),
      verifiedAt: (row.verified_at as string | null) ?? null,
      lastCheckedAt: (row.last_checked_at as string | null) ?? null,
    })),
  };
}

export interface CustomerDomainStatePatch {
  projectId: string;
  hostname: string;
  railwayDomainId?: string | null;
  dnsTarget?: string | null;
  routingRecords?: Array<{ type: string; name: string; value: string }> | null;
  dnsStatus?: string | null;
  certificateStatus?: string | null;
  readiness: CustomerDomainReadiness;
  failureCode?: string | null;
  failureMessage?: string | null;
  /** Server-only migration-59 proof hash; never browser-supplied. */
  secretHash: string;
  /** Mavly's own HTTPS probe result; `live` requires true. */
  healthOk: boolean | null;
}

export async function setCustomerDomainState(
  patch: CustomerDomainStatePatch,
): Promise<HostingStoreResult<boolean>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("set_customer_domain_provider_state", {
    p_project_id: patch.projectId,
    p_hostname: patch.hostname,
    p_railway_domain_id: patch.railwayDomainId ?? null,
    p_dns_target: patch.dnsTarget ?? null,
    p_routing_records: patch.routingRecords ?? null,
    p_dns_status: patch.dnsStatus ?? null,
    p_certificate_status: patch.certificateStatus ?? null,
    p_readiness: patch.readiness,
    p_failure_code: patch.failureCode ?? null,
    p_failure_message: patch.failureMessage ?? null,
    p_secret_hash: patch.secretHash,
    p_health_ok: patch.healthOk === true,
  });
  if (error) return dbFailure("set customer domain state", error);
  return { ok: true, data: data === true };
}

export async function requestCustomerDomain(input: {
  projectId: string;
  hostname: string;
}): Promise<HostingStoreResult<{ hostname: string; token: string; status: string }>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("request_customer_custom_domain", {
    p_project_id: input.projectId,
    p_hostname: input.hostname,
  });
  if (error) {
    return failure(error.code ?? "DOMAIN_REGISTRATION_REFUSED", error.message);
  }
  const row = firstRow<{ hostname: string; verification_token: string; status: string }>(data);
  if (!row?.verification_token) {
    return failure("INVALID_RESPONSE", "The domain registration result was invalid.");
  }
  return {
    ok: true,
    data: { hostname: row.hostname, token: row.verification_token, status: row.status },
  };
}

export async function verifyCustomerDomainOwnership(input: {
  projectId: string;
  hostname: string;
  secretHash: string;
}): Promise<HostingStoreResult<boolean>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("verify_customer_custom_domain_ownership", {
    p_project_id: input.projectId,
    p_hostname: input.hostname,
    p_secret_hash: input.secretHash,
  });
  if (error) return dbFailure("verify customer domain ownership", error);
  return { ok: true, data: data === true };
}

export async function detachCustomerDomain(input: {
  projectId: string;
  hostname: string;
}): Promise<HostingStoreResult<boolean>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("detach_customer_custom_domain", {
    p_project_id: input.projectId,
    p_hostname: input.hostname,
  });
  if (error) return dbFailure("detach customer domain", error);
  return { ok: true, data: data === true };
}

// ───────────────────────────── DNS registry ─────────────────────────────────

export async function recordHostingDnsRecord(input: {
  projectId: string;
  hostname: string;
  recordName: string;
  recordType: "CNAME" | "TXT";
  recordValue: string;
  providerRecordId?: string | null;
}): Promise<void> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return;
  const { error } = await client.rpc("record_hosting_dns_record", {
    p_project_id: input.projectId,
    p_hostname: input.hostname,
    p_record_name: input.recordName,
    p_record_type: input.recordType,
    p_record_value: input.recordValue,
    p_provider_record_id: input.providerRecordId ?? null,
  });
  if (error) {
    console.warn("[customer-hosting] DNS registry write failed", { code: error.code ?? "UNKNOWN" });
  }
}

export async function markHostingDnsRecordRemoved(
  hostname: string,
  recordType: "CNAME" | "TXT",
): Promise<void> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return;
  const { error } = await client.rpc("mark_hosting_dns_record_removed", {
    p_hostname: hostname,
    p_record_type: recordType,
  });
  if (error) {
    console.warn("[customer-hosting] DNS registry removal failed", { code: error.code ?? "UNKNOWN" });
  }
}

// ─────────────────────────── provider operations ────────────────────────────

export async function recordHostingProviderOperation(input: {
  operationKey: string;
  projectId: string;
  kind:
    | "railway_project"
    | "railway_environment"
    | "railway_service"
    | "github_repository"
    | "github_commit"
    | "railway_domain"
    | "railway_deployment"
    | "cloudflare_record"
    | "cleanup";
  status: "pending" | "completed" | "failed";
  providerId?: string | null;
  errorCode?: string | null;
}): Promise<void> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return;
  const { error } = await client.rpc("record_hosting_provider_operation", {
    p_operation_key: input.operationKey,
    p_project_id: input.projectId,
    p_kind: input.kind,
    p_status: input.status,
    p_provider_id: input.providerId ?? null,
    p_error_code: input.errorCode ?? null,
  });
  if (error) {
    console.warn("[customer-hosting] provider-operation record failed", {
      code: error.code ?? "UNKNOWN",
    });
  }
}

// ──────────────────────────── cleanup outbox ────────────────────────────────

export async function enqueueHostingCleanup(input: {
  projectId: string;
  kind: "unpublish" | "delete";
  hostname: string;
  railwayProjectId?: string | null;
  railwayServiceId?: string | null;
  railwayEnvironmentId?: string | null;
  railwayDomainIds?: string[];
}): Promise<HostingStoreResult<string>> {
  const client = await createSupabaseServerClient();
  if (!client) return failure("UNAVAILABLE", "Supabase is not configured.");

  const { data, error } = await client.rpc("enqueue_hosting_cleanup", {
    p_project_id: input.projectId,
    p_kind: input.kind,
    p_hostname: input.hostname,
    p_railway_project_id: input.railwayProjectId ?? null,
    p_railway_service_id: input.railwayServiceId ?? null,
    p_railway_environment_id: input.railwayEnvironmentId ?? null,
    p_railway_domain_ids: input.railwayDomainIds ?? [],
  });
  if (error) return dbFailure("enqueue cleanup", error);
  if (typeof data !== "string") return failure("INVALID_RESPONSE", "The cleanup job was not created.");
  return { ok: true, data };
}

export interface ClaimedCleanupJob {
  id: string;
  projectId: string | null;
  kind: "unpublish" | "delete";
  hostname: string;
  railwayProjectId: string | null;
  railwayServiceId: string | null;
  railwayEnvironmentId: string | null;
  railwayDomainIds: string[];
  attempts: number;
}

export async function claimHostingCleanupJobs(
  workerId: string,
  limit = 2,
  leaseSeconds = 120,
): Promise<HostingStoreResult<ClaimedCleanupJob[]>> {
  const claimSecret = hostingClaimSecret();
  if (!claimSecret) {
    return failure("WORKER_CLAIM_UNAVAILABLE", "The Railway worker claim proof is not configured.");
  }
  const client = createSupabaseHostingWorkerClient();
  if (!client) return failure("UNAVAILABLE", "The hosting worker is not configured.");

  const { data, error } = await client.rpc("claim_hosting_cleanup_jobs", {
    p_claim_secret: claimSecret,
    p_worker_id: workerId,
    p_limit: limit,
    p_lease_seconds: leaseSeconds,
  });
  if (error) {
    if (error.code === "42501") {
      return failure("WORKER_CLAIM_UNAUTHORIZED", "The Railway worker claim proof was refused.");
    }
    if (error.code === "55000" || error.code === "42883") {
      return failure("MIGRATION_REQUIRED", "Migration 71 is required before hosting claims.");
    }
    return dbFailure("claim cleanup jobs", error);
  }
  const rows = Array.isArray(data) ? data : [];
  return {
    ok: true,
    data: rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      projectId: (row.project_id as string | null) ?? null,
      kind: row.kind === "delete" ? "delete" : "unpublish",
      hostname: String(row.hostname),
      railwayProjectId: (row.railway_project_id as string | null) ?? null,
      railwayServiceId: (row.railway_service_id as string | null) ?? null,
      railwayEnvironmentId: (row.railway_environment_id as string | null) ?? null,
      railwayDomainIds: Array.isArray(row.railway_domain_ids)
        ? row.railway_domain_ids.filter((id): id is string => typeof id === "string")
        : [],
      attempts: Number(row.attempts ?? 0),
    })),
  };
}

export async function finishHostingCleanupJob(input: {
  id: string;
  workerId: string;
  state: "done" | "pending" | "failed";
  delaySeconds?: number;
  errorCode?: string | null;
  errorSummary?: string | null;
}): Promise<HostingStoreResult<boolean>> {
  const client = createSupabaseHostingWorkerClient();
  if (!client) return failure("UNAVAILABLE", "The hosting worker is not configured.");

  const { data, error } = await client.rpc("finish_hosting_cleanup_job", {
    p_id: input.id,
    p_worker_id: input.workerId,
    p_state: input.state,
    p_delay_seconds: input.delaySeconds ?? 60,
    p_error_code: input.errorCode ?? null,
    p_error_summary: input.errorSummary ?? null,
  });
  if (error) return dbFailure("finish cleanup job", error);
  return { ok: true, data: data === true };
}
