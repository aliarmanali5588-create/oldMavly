/**
 * ═══ CUSTOMER JOB QUEUE (DEDICATED — NOT MAVLY'S GENERATION QUEUE) ══════════
 *
 * A customer application's background work uses `project_customer_jobs`, never
 * `project_runs`. The queue is project-scoped, lease-claimed, retried with
 * backoff, dead-lettered on exhaustion, idempotent per key and audited in
 * `project_customer_job_events`.
 *
 * ⚠️ TWO CREDENTIALS ARE REQUIRED FOR A WORKER REQUEST. A project API key with
 * the `worker:claim` scope identifies the project; the server-only
 * `MAVLY_CUSTOMER_WORKER_RPC_SECRET` must ALSO hash-match the worker resource's
 * stored `worker_secret_hash`. An API key alone cannot drain a customer queue.
 * ⚠️ THE PROJECT ID IN THE PATH IS NOT TRUSTED. The key's project must equal the
 * path project; a mismatch is a 401, not a fallback.
 */

import { timingSafeEqual } from "node:crypto";

import { safeInfraError, proofHash } from "@/lib/customer-infra/crypto";
import {
  claimJob,
  completeJob,
  enqueueJob,
  heartbeat,
  isStoreFailure,
  readResource,
  type ClaimedJob,
} from "@/lib/customer-infra/store";
import type { JobStatus } from "@/lib/customer-infra/types";
import { hashApiKey } from "@/lib/project-api-keys/crypto";
import { createSupabaseCustomerInfraClient } from "@/lib/supabase/worker";

export const CUSTOMER_QUEUE_WORKER_SCOPE = "worker:claim";
export const MAX_JOB_PAYLOAD_BYTES = 16_384;
const API_KEY_PATTERN = /^tlm_pk_[a-f0-9]{64}$/;
const JOB_TYPE_PATTERN = /^[a-z][a-z0-9_.-]{0,63}$/;

export type QueueFailureCode =
  | "unauthorized"
  | "not_configured"
  | "invalid_input"
  | "conflict"
  | "unavailable";

export type QueueResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: QueueFailureCode; message: string; status: number };

function refuse(
  status: number,
  code: QueueFailureCode,
  message: string,
): QueueResult<never> {
  return { ok: false, status, code, message };
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

export interface WorkerContext {
  projectId: string;
  userId: string;
  workerName: string;
  serviceId: string | null;
}

/**
 * Resolve a worker request. Returns `unauthorized` for every failure so the route
 * cannot be used to enumerate projects or keys.
 */
export async function authenticateCustomerWorker(input: {
  projectId: string;
  authorization: string | null;
  env?: NodeJS.ProcessEnv;
}): Promise<QueueResult<WorkerContext>> {
  const env = input.env ?? process.env;
  if (!/^[a-z][a-z0-9-]{3,62}$/.test(input.projectId)) {
    return refuse(401, "unauthorized", "A project API key with the worker scope is required.");
  }

  const header = (input.authorization ?? "").trim();
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const key = match?.[1]?.trim() ?? "";
  if (!API_KEY_PATTERN.test(key)) {
    return refuse(401, "unauthorized", "A project API key with the worker scope is required.");
  }

  const secretHash = proofHash(
    (env.MAVLY_CUSTOMER_WORKER_RPC_SECRET ?? "").trim(),
  );
  if (!secretHash) {
    /**
     * Fail closed: without the server-only proof secret a worker request cannot be
     * authenticated, so the queue is unavailable rather than open.
     */
    return refuse(
      503,
      "not_configured",
      "The customer worker endpoint is not configured on this deployment.",
    );
  }

  const client = createSupabaseCustomerInfraClient();
  if (!client) {
    return refuse(503, "unavailable", "The customer queue is unavailable.");
  }

  const { data, error } = await client
    .from("project_api_keys")
    .select("project_id,scopes,revoked_at")
    .eq("key_hash", hashApiKey(key))
    .maybeSingle();
  if (error) {
    return refuse(503, "unavailable", "The customer queue is unavailable.");
  }
  const row = data as unknown as
    | { project_id: string; scopes: unknown; revoked_at: string | null }
    | null;
  if (!row || row.revoked_at !== null || row.project_id !== input.projectId) {
    return refuse(401, "unauthorized", "A project API key with the worker scope is required.");
  }
  const scopes = Array.isArray(row.scopes) ? row.scopes : [];
  if (
    !scopes.includes(CUSTOMER_QUEUE_WORKER_SCOPE) &&
    !scopes.includes("worker:*")
  ) {
    return refuse(401, "unauthorized", "A project API key with the worker scope is required.");
  }

  const resource = await readResource({
    projectId: input.projectId,
    resourceKind: "worker",
  });
  if (isStoreFailure(resource) || !resource.data) {
    return refuse(401, "unauthorized", "A project API key with the worker scope is required.");
  }

  const storedHash =
    (resource.data as unknown as { worker_secret_hash?: string | null }).worker_secret_hash ?? null;
  if (!storedHash || !constantTimeEqualHex(storedHash, secretHash)) {
    return refuse(
      401,
      "unauthorized",
      "A project API key with the worker scope is required.",
    );
  }
  if (resource.data.status !== "ready" && resource.data.status !== "degraded") {
    return refuse(409, "conflict", "This worker is not currently eligible to claim jobs.");
  }

  const { data: projectRow, error: projectError } = await client
    .from("projects")
    .select("user_id")
    .eq("project_id", input.projectId)
    .maybeSingle();
  if (projectError || !projectRow) {
    return refuse(401, "unauthorized", "A project API key with the worker scope is required.");
  }

  return {
    ok: true,
    data: {
      projectId: input.projectId,
      userId: String((projectRow as { user_id: string }).user_id),
      workerName: resource.data.resource_name,
      serviceId: resource.data.service_id,
    },
  };
}

export function jobTypeRejectionReason(jobType: unknown): string | null {
  if (typeof jobType !== "string" || !JOB_TYPE_PATTERN.test(jobType)) {
    return "The job type must be a lowercase identifier such as `report.generate`.";
  }
  return null;
}

/** Payloads are bounded and must be a plain JSON object. */
export function validateJobPayload(payload: unknown): { ok: true; value: Record<string, unknown> }
  | { ok: false; message: string } {
  if (payload === undefined || payload === null) return { ok: true, value: {} };
  if (typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, message: "The job payload must be a JSON object." };
  }
  let encoded: string;
  try {
    encoded = JSON.stringify(payload);
  } catch {
    return { ok: false, message: "The job payload could not be encoded." };
  }
  if (Buffer.byteLength(encoded, "utf8") > MAX_JOB_PAYLOAD_BYTES) {
    return { ok: false, message: "The job payload is too large." };
  }
  return { ok: true, value: payload as Record<string, unknown> };
}

/**
 * Enqueue one job for the caller's own project. The caller must already have
 * proved ownership; the RPC re-verifies it in SQL.
 */
export async function enqueueProjectJob(input: {
  projectId: string;
  userId: string;
  workerName: string;
  jobType: string;
  payload: unknown;
  idempotencyKey: string | null;
  maxAttempts?: number;
  timeoutMs?: number;
}): Promise<QueueResult<{ jobId: string }>> {
  const typeProblem = jobTypeRejectionReason(input.jobType);
  if (typeProblem) return refuse(422, "invalid_input", typeProblem);
  const payload = validateJobPayload(input.payload);
  if (payload.ok === false) return refuse(422, "invalid_input", payload.message);

  const key = input.idempotencyKey?.trim() ?? "";
  if (key && !/^[A-Za-z0-9._:-]{1,200}$/.test(key)) {
    return refuse(422, "invalid_input", "The idempotency key has an invalid format.");
  }

  const result = await enqueueJob({
    projectId: input.projectId,
    workerName: input.workerName,
    jobType: input.jobType,
    payload: payload.value,
    idempotencyKey: key || null,
    maxAttempts: input.maxAttempts,
    timeoutMs: input.timeoutMs,
  });
  if (isStoreFailure(result)) {
    return refuse(
      result.code === "migration_required" ? 503 : 503,
      result.code === "migration_required" ? "not_configured" : "unavailable",
      result.error,
    );
  }
  return { ok: true, data: { jobId: result.data } };
}

export interface WorkerClaim {
  jobId: string;
  jobType: string;
  payload: Record<string, unknown>;
  attempts: number;
  maxAttempts: number;
  timeoutMs: number;
  leaseExpiresAt: string | null;
  claimedBy: string;
}

/**
 * Claim one job for the authenticated worker. `claimedBy` is the worker's own
 * instance id and is required so a completion cannot be replayed by another
 * instance of the same worker.
 */
export async function claimWorkerJob(input: {
  context: WorkerContext;
  claimedBy: string;
  leaseSeconds: number;
}): Promise<QueueResult<{ job: WorkerClaim | null }>> {
  if (!/^[A-Za-z0-9._:-]{1,100}$/.test(input.claimedBy)) {
    return refuse(422, "invalid_input", "A valid `claimedBy` instance id is required.");
  }
  const claimed: { ok: true; data: ClaimedJob | null } | { ok: false; code: string; error: string } =
    await claimJob({
      projectId: input.context.projectId,
      workerName: input.context.workerName,
      claimedBy: input.claimedBy,
      leaseSeconds: input.leaseSeconds,
    });
  if (claimed.ok === false) {
    return refuse(
      503,
      claimed.code === "migration_required" ? "not_configured" : "unavailable",
      claimed.error,
    );
  }
  if (!claimed.data) return { ok: true, data: { job: null } };
  const job = claimed.data;
  return {
    ok: true,
    data: {
      job: {
        jobId: job.id,
        jobType: job.jobType,
        payload: job.payload,
        attempts: job.attempts,
        maxAttempts: job.maxAttempts,
        timeoutMs: job.timeoutMs,
        leaseExpiresAt: job.leaseExpiresAt,
        claimedBy: input.claimedBy,
      },
    },
  };
}

export async function completeWorkerJob(input: {
  context: WorkerContext;
  jobId: string;
  claimedBy: string;
  succeeded: boolean;
  error?: string | null;
  retryable?: boolean;
}): Promise<QueueResult<{ status: JobStatus }>> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.jobId)) {
    return refuse(422, "invalid_input", "A valid job id is required.");
  }
  const result = await completeJob({
    jobId: input.jobId,
    projectId: input.context.projectId,
    workerName: input.context.workerName,
    claimedBy: input.claimedBy,
    succeeded: input.succeeded,
    error: (input.error ?? "").slice(0, 300) || null,
    retryable: Boolean(input.retryable),
  });
  if (isStoreFailure(result)) {
    return refuse(
      409,
      result.code === "conflict" ? "conflict" : "unavailable",
      result.error,
    );
  }
  return { ok: true, data: { status: result.data } };
}

export async function workerHeartbeat(input: {
  context: WorkerContext;
  detail?: Record<string, unknown> | null;
}): Promise<QueueResult<{ recorded: true }>> {
  const result = await heartbeat({
    projectId: input.context.projectId,
    workerName: input.context.workerName,
    detail: input.detail ?? null,
  });
  if (isStoreFailure(result)) {
    return refuse(503, "unavailable", safeInfraError(result.error, "The heartbeat was not recorded."));
  }
  return { ok: true, data: { recorded: true } };
}
