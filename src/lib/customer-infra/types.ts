/**
 * ═══ CUSTOMER INFRASTRUCTURE — SHARED VOCABULARY ════════════════════════════
 *
 * One set of states, shared by the API, the admin panel and the orchestrator, so
 * a status shown in the UI is the same string a server route returned.
 *
 * ⚠️ NOT_CONFIGURED / CONFIGURATION_INVALID / PROVIDER_UNVERIFIED are first-class
 * outcomes. They are never collapsed into READY and never hidden behind a
 * generic error.
 */

export type CustomerInfraState =
  | "NOT_CONFIGURED"
  | "CONFIGURATION_INVALID"
  | "PENDING"
  | "PROVISIONING"
  | "READY"
  | "DEGRADED"
  | "FAILED"
  | "MIGRATION_REQUIRED"
  | "PROVIDER_UNVERIFIED";

export type ResourceKind = "postgres" | "worker" | "migration";
export type ResourceProvider = "railway_postgres" | "railway_worker" | "neon";
export type IngressMode = "private" | "public_proxy";

export type ResourceStatus =
  | "pending"
  | "provisioning"
  | "ready"
  | "degraded"
  | "migrating"
  | "cutover_pending"
  | "cutover_done"
  | "failed"
  | "provider_unverified"
  | "reverting"
  | "deleting"
  | "deleted";

export type MigrationStatus =
  | "queued"
  | "discovering"
  | "backing_up"
  | "provisioning_target"
  | "restoring"
  | "validating"
  | "cutover_ready"
  | "cutover_done"
  | "failed"
  | "rolled_back"
  | "cancelled";

export type MigrationStage =
  | "discovered"
  | "source_verified"
  | "inventoried"
  | "compatible"
  | "target_provisioned"
  | "backup_verified"
  | "restored"
  | "schema_verified"
  | "data_verified"
  | "connectivity_verified"
  | "cutover_ready"
  | "cutover_done"
  | "rollback_window"
  | "rolled_back"
  | "failed";

export type WorkerStatus =
  | "requested"
  | "created"
  | "healthy"
  | "degraded"
  | "updating"
  | "stopped"
  | "failed"
  | "deleted";

export type WorkerHealth = "unknown" | "healthy" | "degraded" | "unhealthy" | "unreachable";

export type JobStatus =
  | "queued"
  | "claimed"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "dead_letter";

export type BackupStatus =
  | "requested"
  | "uploading"
  | "available"
  | "verified"
  | "failed"
  | "deleted";

/** The owner-safe projection of one resource row. Never contains a reference. */
export interface CustomerResourceView {
  id: string;
  projectId: string;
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
  status: ResourceStatus;
  provisionedAt: string | null;
  lastVerifiedAt: string | null;
  credentialRotatedAt: string | null;
  lastError: string | null;
  state: CustomerInfraState;
}

export interface CustomerWorkerView {
  id: string;
  projectId: string;
  workerName: string;
  railwayProjectId: string | null;
  serviceId: string | null;
  environmentId: string | null;
  deploymentId: string | null;
  repository: string;
  branch: string;
  startCommand: string;
  buildCommand: string | null;
  status: WorkerStatus;
  deploymentStatus: string | null;
  healthUrl: string | null;
  healthStatus: WorkerHealth;
  lastHealthAt: string | null;
  queueEnabled: boolean;
  lastHeartbeatAt: string | null;
  lastError: string | null;
}

export interface MigrationJobView {
  id: string;
  projectId: string;
  status: MigrationStatus;
  stage: MigrationStage;
  sourceProvider: string;
  targetProvider: string;
  retryCount: number;
  maxRetries: number;
  hasSourceReference: boolean;
  hasTargetReference: boolean;
  hasBackup: boolean;
  lastError: string | null;
  startedAt: string;
  finishedAt: string | null;
  cutoverAt: string | null;
  rolledBackAt: string | null;
}

export interface BackupView {
  id: string;
  projectId: string;
  provider: ResourceProvider;
  backupKind: "dump" | "pre_restore";
  byteSize: number | null;
  sha256: string | null;
  encryption: "aes256-gcm" | "provider";
  status: BackupStatus;
  verifiedAt: string | null;
  expiresAt: string | null;
  createdAt: string;
}

export interface CustomerJobView {
  id: string;
  projectId: string;
  workerName: string;
  jobType: string;
  status: JobStatus;
  attempts: number;
  maxAttempts: number;
  idempotencyKey: string | null;
  availableAt: string;
  claimedAt: string | null;
  leaseExpiresAt: string | null;
  timeoutMs: number;
  lastError: string | null;
  finishedAt: string | null;
  createdAt: string;
}

/** Map a durable resource status onto the shared UI state. */
export function resourceState(status: ResourceStatus): CustomerInfraState {
  switch (status) {
    case "ready":
    case "cutover_done":
      return "READY";
    case "degraded":
    case "reverting":
    case "deleting":
      return "DEGRADED";
    case "provisioning":
    case "migrating":
    case "cutover_pending":
      return "PROVISIONING";
    case "pending":
      return "PENDING";
    case "provider_unverified":
      return "PROVIDER_UNVERIFIED";
    case "deleted":
      return "NOT_CONFIGURED";
    case "failed":
    default:
      return "FAILED";
  }
}

export function workerState(worker: {
  status: WorkerStatus;
  healthStatus: WorkerHealth;
}): CustomerInfraState {
  if (worker.status === "deleted" || worker.status === "stopped") return "NOT_CONFIGURED";
  if (worker.status === "failed") return "FAILED";
  if (worker.status === "requested" || worker.status === "created") return "PENDING";
  if (worker.status === "updating") return "PROVISIONING";
  if (worker.healthStatus === "healthy") return "READY";
  if (worker.healthStatus === "unreachable" || worker.healthStatus === "unhealthy") {
    return "DEGRADED";
  }
  if (worker.status === "degraded") return "DEGRADED";
  return "PROVIDER_UNVERIFIED";
}

export function migrationState(job: {
  status: MigrationStatus;
  stage: MigrationStage;
}): CustomerInfraState {
  if (job.status === "cutover_done" && job.stage === "cutover_done") return "READY";
  if (job.status === "failed" || job.stage === "failed") return "FAILED";
  if (job.status === "rolled_back") return "DEGRADED";
  if (job.status === "cancelled") return "NOT_CONFIGURED";
  if (job.stage === "cutover_ready") return "DEGRADED";
  return "PROVISIONING";
}

/**
 * ⚠️ THE ONLY LEGAL RESOURCE TRANSITIONS. A provider failure may always move a
 * resource to `failed` or `provider_unverified`; nothing may move a `deleted`
 * resource back to a live state.
 */
const RESOURCE_TRANSITIONS: Record<ResourceStatus, readonly ResourceStatus[]> = {
  pending: ["provisioning", "failed", "provider_unverified", "deleting"],
  provisioning: ["ready", "failed", "provider_unverified", "deleting"],
  ready: ["degraded", "failed", "migrating", "cutover_pending", "provisioning", "deleting"],
  degraded: ["ready", "failed", "provisioning", "deleting"],
  migrating: ["cutover_pending", "ready", "failed", "degraded"],
  cutover_pending: ["cutover_done", "ready", "failed", "reverting"],
  cutover_done: ["ready", "degraded", "deleting"],
  failed: ["provisioning", "provider_unverified", "deleting"],
  provider_unverified: ["provisioning", "ready", "failed", "deleting"],
  reverting: ["ready", "degraded", "failed"],
  deleting: ["deleted", "failed"],
  deleted: [],
};

export function isValidResourceTransition(
  from: ResourceStatus,
  to: ResourceStatus,
): boolean {
  return RESOURCE_TRANSITIONS[from].includes(to);
}
