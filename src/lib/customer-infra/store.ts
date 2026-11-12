/**
 * ═══ CUSTOMER INFRASTRUCTURE STORE ══════════════════════════════════════════
 *
 * Typed wrappers for the migration-62 RPCs and the reads the orchestrator,
 * the admin surface and the customer-worker API need.
 *
 * ⚠️ THIS MODULE USES THE SERVICE-ROLE CLIENT, which is confined to trusted
 * server code (`src/lib/supabase/worker.ts`). Every mutating RPC re-verifies
 * `(project_id, user_id)` in SQL; this module therefore requires a `userId`
 * argument that the caller must have obtained from an authenticated session —
 * never from a request body.
 * ⚠️ NO FUNCTION HERE RETURNS A CONNECTION REFERENCE except
 * `readPostgresReference`, whose only callers are the provisioning service and
 * the data gateway. It is never mapped into a route response.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import { createSupabaseCustomerInfraClient } from "@/lib/supabase/worker";

import type {
  BackupView,
  CustomerJobView,
  CustomerResourceView,
  CustomerWorkerView,
  IngressMode,
  JobStatus,
  MigrationJobView,
  MigrationStage,
  MigrationStatus,
  ResourceKind,
  ResourceProvider,
  ResourceStatus,
  WorkerHealth,
  WorkerStatus,
} from "./types";
import { resourceState } from "./types";

export type StoreFailureCode = "migration_required" | "unavailable" | "conflict" | "unknown";

export type StoreResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: StoreFailureCode; error: string };

const MISSING_CODES = new Set(["42P01", "42703", "42883", "PGRST202", "PGRST204", "PGRST205"]);

export function isStoreFailure<T>(
  result: StoreResult<T>,
): result is { ok: false; code: StoreFailureCode; error: string } {
  return result.ok === false;
}

function client(): SupabaseClient | null {
  return createSupabaseCustomerInfraClient();
}

function fail(error: { code?: string; message?: string }): StoreResult<never> {
  if (MISSING_CODES.has(error.code ?? "")) {
    return {
      ok: false,
      code: "migration_required",
      error: "The customer-infrastructure migration is not applied on this deployment.",
    };
  }
  if (error.code === "23505") {
    return { ok: false, code: "conflict", error: "That resource already exists." };
  }
  if (error.code === "42501") {
    return { ok: false, code: "unknown", error: "The infrastructure write was refused." };
  }
  return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
}

// ── Row normalisation ───────────────────────────────────────────────────────

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function iso(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

interface ResourceRow {
  id?: string;
  project_id: string;
  provider: ResourceProvider;
  resource_kind: ResourceKind;
  resource_name: string;
  provider_project_id: string | null;
  service_id: string | null;
  environment_id: string | null;
  volume_id?: string | null;
  database_name: string | null;
  role_name: string | null;
  region: string | null;
  mount_path?: string | null;
  ingress_mode?: IngressMode;
  public_host?: string | null;
  public_port?: number | null;
  status: ResourceStatus;
  provisioned_at?: string | null;
  last_verified_at?: string | null;
  credential_rotated_at?: string | null;
  last_error: string | null;
  encrypted_connection_reference?: string | null;
  encryption_key_version?: number | null;
}

const RESOURCE_COLUMNS = [
  "id",
  "project_id",
  "provider",
  "resource_kind",
  "resource_name",
  "provider_project_id",
  "service_id",
  "environment_id",
  "volume_id",
  "database_name",
  "role_name",
  "region",
  "mount_path",
  "ingress_mode",
  "public_host",
  "public_port",
  "status",
  "provisioned_at",
  "last_verified_at",
  "credential_rotated_at",
  "last_error",
].join(",");

function resourceView(row: ResourceRow): CustomerResourceView {
  return {
    id: row.id ?? `${row.project_id}:${row.resource_kind}:${row.resource_name}`,
    projectId: row.project_id,
    provider: row.provider,
    resourceKind: row.resource_kind,
    resourceName: row.resource_name,
    providerProjectId: row.provider_project_id,
    serviceId: row.service_id,
    environmentId: row.environment_id,
    volumeId: row.volume_id ?? null,
    databaseName: row.database_name,
    roleName: row.role_name,
    region: row.region,
    mountPath: row.mount_path ?? null,
    ingressMode: row.ingress_mode ?? "private",
    publicHost: row.public_host ?? null,
    publicPort: row.public_port ?? null,
    status: row.status,
    provisionedAt: row.provisioned_at ?? null,
    lastVerifiedAt: row.last_verified_at ?? null,
    credentialRotatedAt: row.credential_rotated_at ?? null,
    lastError: row.last_error,
    state: resourceState(row.status),
  };
}

// ── Reads (service role; the caller already proved ownership) ───────────────

export async function listResources(projectId: string): Promise<StoreResult<CustomerResourceView[]>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase
    .from("project_railway_resources")
    .select(RESOURCE_COLUMNS)
    .eq("project_id", projectId)
    .order("resource_kind", { ascending: true });
  if (error) return fail(error);
  return { ok: true, data: ((data ?? []) as unknown as ResourceRow[]).map(resourceView) };
}

export async function readResource(input: {
  projectId: string;
  resourceKind: ResourceKind;
  resourceName?: string;
}): Promise<StoreResult<ResourceRow | null>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  let query = supabase
    .from("project_railway_resources")
    .select(
      `${RESOURCE_COLUMNS},encrypted_connection_reference,encryption_key_version,gateway_secret_hash,worker_secret_hash`,
    )
    .eq("project_id", input.projectId)
    .eq("resource_kind", input.resourceKind)
    .limit(1);
  if (input.resourceName) query = query.eq("resource_name", input.resourceName);
  const { data, error } = await query.maybeSingle();
  if (error) return fail(error);
  return { ok: true, data: (data as unknown as ResourceRow | null) ?? null };
}

/**
 * ⚠️ SERVER-ONLY. Returns the encrypted reference and its key version. The value
 * is passed straight into `decryptSecret`; it must never reach a route payload,
 * a log line or an error message.
 */
export async function readPostgresReference(
  projectId: string,
): Promise<
  StoreResult<{
    reference: string;
    keyVersion: number | null;
    ingressMode: IngressMode;
    resource: CustomerResourceView;
  } | null>
> {
  const row = await readResource({ projectId, resourceKind: "postgres" });
  if (isStoreFailure(row)) return row;
  if (!row.data) return { ok: true, data: null };
  const reference = row.data.encrypted_connection_reference;
  if (!reference) return { ok: true, data: null };
  return {
    ok: true,
    data: {
      reference,
      keyVersion: row.data.encryption_key_version ?? null,
      ingressMode: row.data.ingress_mode ?? "private",
      resource: resourceView(row.data),
    },
  };
}

interface WorkerRow {
  id: string;
  project_id: string;
  worker_name: string;
  railway_project_id: string | null;
  service_id: string | null;
  environment_id: string | null;
  deployment_id: string | null;
  repository: string;
  branch: string;
  start_command: string;
  build_command: string | null;
  status: WorkerStatus;
  deployment_status: string | null;
  health_url: string | null;
  health_status: WorkerHealth;
  last_health_at: string | null;
  queue_enabled: boolean;
  last_error: string | null;
}

export async function listWorkers(projectId: string): Promise<StoreResult<CustomerWorkerView[]>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase
    .from("project_customer_workers")
    .select(
      "id,project_id,worker_name,railway_project_id,service_id,environment_id,deployment_id,repository,branch,start_command,build_command,status,deployment_status,health_url,health_status,last_health_at,queue_enabled,last_error",
    )
    .eq("project_id", projectId)
    .order("created_at", { ascending: true });
  if (error) return fail(error);

  const heartbeats = await listHeartbeats(projectId);
  const heartbeatByWorker = new Map<string, string>();
  if (heartbeats.ok) {
    for (const entry of heartbeats.data) {
      if (entry.last_seen_at) heartbeatByWorker.set(entry.worker_name, entry.last_seen_at);
    }
  }

  return {
    ok: true,
    data: ((data ?? []) as unknown as WorkerRow[]).map((row) => ({
      id: row.id,
      projectId: row.project_id,
      workerName: row.worker_name,
      railwayProjectId: row.railway_project_id,
      serviceId: row.service_id,
      environmentId: row.environment_id,
      deploymentId: row.deployment_id,
      repository: row.repository,
      branch: row.branch,
      startCommand: row.start_command,
      buildCommand: row.build_command,
      status: row.status,
      deploymentStatus: row.deployment_status,
      healthUrl: row.health_url,
      healthStatus: row.health_status,
      lastHealthAt: row.last_health_at,
      queueEnabled: Boolean(row.queue_enabled),
      lastHeartbeatAt: heartbeatByWorker.get(row.worker_name) ?? null,
      lastError: row.last_error,
    })),
  };
}

export async function listHeartbeats(
  projectId: string,
): Promise<StoreResult<Array<{ worker_name: string; last_seen_at: string | null; detail: unknown }>>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase
    .from("project_customer_worker_heartbeats")
    .select("worker_name,last_seen_at,detail")
    .eq("project_id", projectId);
  if (error) return fail(error);
  return {
    ok: true,
    data: (data ?? []) as Array<{
      worker_name: string;
      last_seen_at: string | null;
      detail: unknown;
    }>,
  };
}

interface MigrationRow {
  id: string;
  project_id: string;
  status: MigrationStatus;
  stage: MigrationStage;
  source_provider: string;
  target_provider: string;
  retry_count: number;
  max_retries: number;
  source_reference: string | null;
  target_reference: string | null;
  backup_reference: string | null;
  last_error: string | null;
  started_at: string;
  finished_at: string | null;
  cutover_at: string | null;
  rolled_back_at: string | null;
}

function migrationView(row: MigrationRow): MigrationJobView {
  return {
    id: row.id,
    projectId: row.project_id,
    status: row.status,
    stage: row.stage,
    sourceProvider: row.source_provider,
    targetProvider: row.target_provider,
    retryCount: row.retry_count,
    maxRetries: row.max_retries,
    hasSourceReference: Boolean(row.source_reference),
    hasTargetReference: Boolean(row.target_reference),
    hasBackup: Boolean(row.backup_reference),
    lastError: row.last_error,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    cutoverAt: row.cutover_at,
    rolledBackAt: row.rolled_back_at,
  };
}

export async function listMigrationJobs(
  projectId: string,
): Promise<StoreResult<MigrationJobView[]>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase
    .from("project_neon_migration_jobs")
    .select(
      "id,project_id,status,stage,source_provider,target_provider,retry_count,max_retries,source_reference,target_reference,backup_reference,last_error,started_at,finished_at,cutover_at,rolled_back_at",
    )
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) return fail(error);
  return { ok: true, data: ((data ?? []) as unknown as MigrationRow[]).map(migrationView) };
}

/** Server-only: the decrypted-input reader for a durable migration job. */
export async function readMigrationJobReferences(jobId: string): Promise<
  StoreResult<{
    projectId: string;
    sourceReference: string | null;
    targetReference: string | null;
    keyVersion: number | null;
    status: MigrationStatus;
    stage: MigrationStage;
    retryCount: number;
    evidence: Record<string, unknown>;
    backupReference: string | null;
  } | null>
> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase
    .from("project_neon_migration_jobs")
    .select(
      "id,project_id,status,stage,retry_count,source_reference,target_reference,encryption_key_version,evidence,backup_reference",
    )
    .eq("id", jobId)
    .maybeSingle();
  if (error) return fail(error);
  if (!data) return { ok: true, data: null };
  const row = data as unknown as {
    project_id: string;
    status: MigrationStatus;
    stage: MigrationStage;
    retry_count: number;
    source_reference: string | null;
    target_reference: string | null;
    encryption_key_version: number | null;
    evidence: unknown;
    backup_reference: string | null;
  };
  return {
    ok: true,
    data: {
      projectId: row.project_id,
      sourceReference: row.source_reference,
      targetReference: row.target_reference,
      keyVersion: row.encryption_key_version,
      status: row.status,
      stage: row.stage,
      retryCount: row.retry_count,
      evidence:
        row.evidence && typeof row.evidence === "object" && !Array.isArray(row.evidence)
          ? (row.evidence as Record<string, unknown>)
          : {},
      backupReference: row.backup_reference,
    },
  };
}

export async function listBackups(projectId: string): Promise<StoreResult<BackupView[]>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase
    .from("project_database_backups")
    .select(
      "id,project_id,provider,backup_kind,byte_size,sha256,encryption,status,verified_at,expires_at,created_at",
    )
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(20);
  if (error) return fail(error);
  return {
    ok: true,
    data: ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      projectId: String(row.project_id),
      provider: row.provider as ResourceProvider,
      backupKind: row.backup_kind as "dump" | "pre_restore",
      byteSize: num(row.byte_size),
      sha256: str(row.sha256),
      encryption: row.encryption as "aes256-gcm" | "provider",
      status: row.status as BackupView["status"],
      verifiedAt: iso(row.verified_at),
      expiresAt: iso(row.expires_at),
      createdAt: String(row.created_at),
    })),
  };
}

export async function listJobs(
  projectId: string,
  limit = 20,
): Promise<StoreResult<CustomerJobView[]>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase
    .from("project_customer_jobs")
    .select(
      "id,project_id,worker_name,job_type,status,attempts,max_attempts,idempotency_key,available_at,claimed_at,lease_expires_at,timeout_ms,last_error,finished_at,created_at",
    )
    .eq("project_id", projectId)
    .order("created_at", { ascending: false })
    .limit(Math.min(Math.max(limit, 1), 50));
  if (error) return fail(error);
  return {
    ok: true,
    data: ((data ?? []) as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      projectId: String(row.project_id),
      workerName: String(row.worker_name),
      jobType: String(row.job_type),
      status: row.status as JobStatus,
      attempts: num(row.attempts) ?? 0,
      maxAttempts: num(row.max_attempts) ?? 3,
      idempotencyKey: str(row.idempotency_key),
      availableAt: String(row.available_at),
      claimedAt: iso(row.claimed_at),
      leaseExpiresAt: iso(row.lease_expires_at),
      timeoutMs: num(row.timeout_ms) ?? 60_000,
      lastError: str(row.last_error),
      finishedAt: iso(row.finished_at),
      createdAt: String(row.created_at),
    })),
  };
}

/** Aggregate queue depth for the admin surface. No payload is read. */
export async function queueDepth(projectId: string): Promise<StoreResult<Record<JobStatus, number>>> {
  const jobs = await listJobs(projectId, 50);
  if (isStoreFailure(jobs)) return jobs;
  const depth: Record<JobStatus, number> = {
    queued: 0,
    claimed: 0,
    running: 0,
    succeeded: 0,
    failed: 0,
    cancelled: 0,
    dead_letter: 0,
  };
  for (const job of jobs.data) depth[job.status] += 1;
  return { ok: true, data: depth };
}

// ── Writes ──────────────────────────────────────────────────────────────────

export interface ResourceWriteInput {
  projectId: string;
  userId: string;
  provider: ResourceProvider;
  resourceKind: ResourceKind;
  resourceName: string;
  providerProjectId: string | null;
  serviceId: string | null;
  environmentId: string | null;
  volumeId: string | null;
  databaseName: string | null;
  roleName: string | null;
  region: string | null;
  mountPath: string | null;
  ingressMode: IngressMode;
  publicHost: string | null;
  publicPort: number | null;
  connectionReference: string | null;
  encryptionKeyVersion: number | null;
  status: ResourceStatus;
  lastError: string | null;
  dataModel: unknown | null;
}

export async function writeResource(
  input: ResourceWriteInput,
): Promise<StoreResult<string>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("upsert_customer_railway_resource", {
    p_project_id: input.projectId,
    p_user_id: input.userId,
    p_provider: input.provider,
    p_resource_kind: input.resourceKind,
    p_resource_name: input.resourceName,
    p_provider_project_id: input.providerProjectId,
    p_service_id: input.serviceId,
    p_environment_id: input.environmentId,
    p_volume_id: input.volumeId,
    p_database_name: input.databaseName,
    p_role_name: input.roleName,
    p_region: input.region,
    p_mount_path: input.mountPath,
    p_ingress_mode: input.ingressMode,
    p_public_host: input.publicHost,
    p_public_port: input.publicPort,
    p_connection_reference: input.connectionReference,
    p_encryption_key_version: input.encryptionKeyVersion,
    p_status: input.status,
    p_last_error: input.lastError,
    p_data_model: input.dataModel,
  });
  if (error) return fail(error);
  return { ok: true, data: String(data) };
}

export async function markResourceVerified(input: {
  projectId: string;
  userId: string;
  resourceKind: ResourceKind;
  resourceName: string;
  status: ResourceStatus;
  lastError: string | null;
}): Promise<StoreResult<boolean>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("mark_customer_resource_verified", {
    p_project_id: input.projectId,
    p_user_id: input.userId,
    p_resource_kind: input.resourceKind,
    p_resource_name: input.resourceName,
    p_status: input.status,
    p_last_error: input.lastError,
  });
  if (error) return fail(error);
  return { ok: true, data: data === true };
}

export async function writeMigrationJob(input: {
  projectId: string;
  userId: string;
  sourceReference: string;
  targetReference: string;
  encryptionKeyVersion: number;
}): Promise<StoreResult<string>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("record_customer_migration_job", {
    p_project_id: input.projectId,
    p_user_id: input.userId,
    p_source_provider: "neon",
    p_target_provider: "railway_postgres",
    p_source_reference: input.sourceReference,
    p_target_reference: input.targetReference,
    p_encryption_key_version: input.encryptionKeyVersion,
  });
  if (error) return fail(error);
  return { ok: true, data: String(data) };
}

export async function updateMigrationJob(input: {
  jobId: string;
  projectId: string;
  userId: string;
  status: MigrationStatus;
  stage: MigrationStage;
  backupReference?: string | null;
  evidence?: Record<string, unknown> | null;
  lastError?: string | null;
  incrementRetry?: boolean;
}): Promise<StoreResult<boolean>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("update_customer_migration_job", {
    p_job_id: input.jobId,
    p_project_id: input.projectId,
    p_user_id: input.userId,
    p_status: input.status,
    p_stage: input.stage,
    p_backup_reference: input.backupReference ?? null,
    p_evidence: input.evidence ?? null,
    p_last_error: input.lastError ?? null,
    p_increment_retry: Boolean(input.incrementRetry),
  });
  if (error) return fail(error);
  return { ok: true, data: data === true };
}

export async function writeWorker(input: {
  projectId: string;
  userId: string;
  workerName: string;
  railwayProjectId: string | null;
  serviceId: string | null;
  environmentId: string | null;
  deploymentId: string | null;
  repository: string;
  branch: string;
  startCommand: string;
  buildCommand: string | null;
  sourceCommitSha: string | null;
  status: WorkerStatus;
  deploymentStatus: string | null;
  healthCheckPath: string | null;
  healthUrl: string | null;
  queueEnabled: boolean;
  lastError: string | null;
}): Promise<StoreResult<string>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("record_customer_worker", {
    p_project_id: input.projectId,
    p_user_id: input.userId,
    p_worker_name: input.workerName,
    p_railway_project_id: input.railwayProjectId,
    p_service_id: input.serviceId,
    p_environment_id: input.environmentId,
    p_deployment_id: input.deploymentId,
    p_repository: input.repository,
    p_branch: input.branch,
    p_start_command: input.startCommand,
    p_build_command: input.buildCommand,
    p_source_commit_sha: input.sourceCommitSha,
    p_status: input.status,
    p_deployment_status: input.deploymentStatus,
    p_health_check_path: input.healthCheckPath,
    p_health_url: input.healthUrl,
    p_queue_enabled: input.queueEnabled,
    p_last_error: input.lastError,
  });
  if (error) return fail(error);
  return { ok: true, data: String(data) };
}

export async function writeWorkerHealth(input: {
  projectId: string;
  workerName: string;
  healthStatus: WorkerHealth;
  status: WorkerStatus;
  detail?: Record<string, unknown> | null;
}): Promise<StoreResult<boolean>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("record_customer_worker_health", {
    p_project_id: input.projectId,
    p_worker_name: input.workerName,
    p_health_status: input.healthStatus,
    p_status: input.status,
    p_detail: input.detail ?? null,
  });
  if (error) return fail(error);
  return { ok: true, data: data === true };
}

export async function writeBackup(input: {
  projectId: string;
  provider: ResourceProvider;
  backupKind: "dump" | "pre_restore";
  storagePath: string;
  byteSize: number | null;
  sha256: string | null;
  encryption: "aes256-gcm" | "provider";
  expiresAt: string | null;
}): Promise<StoreResult<string>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("record_database_backup", {
    p_project_id: input.projectId,
    p_provider: input.provider,
    p_backup_kind: input.backupKind,
    p_storage_path: input.storagePath,
    p_byte_size: input.byteSize,
    p_sha256: input.sha256,
    p_encryption: input.encryption,
    p_expires_at: input.expiresAt,
  });
  if (error) return fail(error);
  return { ok: true, data: String(data) };
}

export async function markBackupVerified(input: {
  backupId: string;
  status: "verified" | "failed" | "deleted";
  lastError?: string | null;
}): Promise<StoreResult<boolean>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("mark_database_backup_verified", {
    p_backup_id: input.backupId,
    p_status: input.status,
    p_last_error: input.lastError ?? null,
  });
  if (error) return fail(error);
  return { ok: true, data: data === true };
}

export async function enqueueJob(input: {
  projectId: string;
  workerName: string;
  jobType: string;
  payload: Record<string, unknown>;
  idempotencyKey: string | null;
  maxAttempts?: number;
  timeoutMs?: number;
  availableAt?: string | null;
}): Promise<StoreResult<string>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("enqueue_customer_job", {
    p_project_id: input.projectId,
    p_worker_name: input.workerName,
    p_job_type: input.jobType,
    p_payload: input.payload,
    p_idempotency_key: input.idempotencyKey,
    p_max_attempts: input.maxAttempts ?? 3,
    p_timeout_ms: input.timeoutMs ?? 60_000,
    p_available_at: input.availableAt ?? null,
  });
  if (error) return fail(error);
  return { ok: true, data: String(data) };
}

export interface ClaimedJob {
  id: string;
  projectId: string;
  workerName: string;
  jobType: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  timeoutMs: number;
  leaseExpiresAt: string | null;
}

export async function claimJob(input: {
  projectId: string;
  workerName: string;
  claimedBy: string;
  leaseSeconds: number;
}): Promise<StoreResult<ClaimedJob | null>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("claim_customer_job", {
    p_project_id: input.projectId,
    p_worker_name: input.workerName,
    p_claimed_by: input.claimedBy,
    p_lease_seconds: input.leaseSeconds,
  });
  if (error) return fail(error);
  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object") return { ok: true, data: null };
  const record = row as Record<string, unknown>;
  return {
    ok: true,
    data: {
      id: String(record.id),
      projectId: String(record.project_id),
      workerName: String(record.worker_name),
      jobType: String(record.job_type),
      payload:
        record.payload && typeof record.payload === "object"
          ? (record.payload as Record<string, unknown>)
          : {},
      attempts: num(record.attempts) ?? 1,
      maxAttempts: num(record.max_attempts) ?? 3,
      timeoutMs: num(record.timeout_ms) ?? 60_000,
      leaseExpiresAt: iso(record.lease_expires_at),
    },
  };
}

export async function completeJob(input: {
  jobId: string;
  projectId: string;
  workerName: string;
  claimedBy: string;
  succeeded: boolean;
  error?: string | null;
  retryable?: boolean;
}): Promise<StoreResult<JobStatus>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("complete_customer_job", {
    p_job_id: input.jobId,
    p_project_id: input.projectId,
    p_worker_name: input.workerName,
    p_claimed_by: input.claimedBy,
    p_succeeded: input.succeeded,
    p_error: input.error ?? null,
    p_retryable: Boolean(input.retryable),
  });
  if (error) return fail(error);
  return { ok: true, data: String(data) as JobStatus };
}

export async function heartbeat(input: {
  projectId: string;
  workerName: string;
  detail?: Record<string, unknown> | null;
}): Promise<StoreResult<boolean>> {
  const supabase = client();
  if (!supabase) {
    return { ok: false, code: "unavailable", error: "The infrastructure store is unavailable." };
  }
  const { data, error } = await supabase.rpc("heartbeat_customer_worker", {
    p_project_id: input.projectId,
    p_worker_name: input.workerName,
    p_detail: input.detail ?? null,
  });
  if (error) return fail(error);
  return { ok: true, data: data === true };
}
