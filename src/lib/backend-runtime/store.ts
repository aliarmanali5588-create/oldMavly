/**
 * ═══ RUNTIME PERSISTENCE ════════════════════════════════════════════════════
 *
 * Owner reads use the caller's RLS-scoped Supabase client. Mutations go through
 * the SECURITY DEFINER RPCs from migration 96, which re-check ownership.
 *
 * The service-role client (`createSupabaseBackendRuntimeClient`) is used ONLY by
 * the trusted service after ownership has been proven, and by the public webhook
 * ingress to resolve one unguessable key. It never leaves the server.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { createSupabaseBackendRuntimeClient } from "@/lib/supabase/worker";
import { BackendRuntimeError, runtimeErrorFromRpc } from "./errors";
import type {
  RuntimeCronExecutionView,
  RuntimeCronView,
  RuntimeDeploymentProjection,
  RuntimeEnvView,
  RuntimeEventType,
  RuntimeEventView,
  RuntimeRow,
  RuntimeSeverity,
  RuntimeStatus,
  RuntimeWebhookDeliveryView,
  RuntimeWebhookView,
} from "./types";

const NOT_CONFIGURED = {
  code: "RUNTIME_NOT_CONFIGURED",
  status: 503,
  message: "Supabase is not configured on this deployment.",
} as const;

async function ownerClient(): Promise<SupabaseClient> {
  const client = await createSupabaseServerClient();
  if (!client) {
    throw new BackendRuntimeError(NOT_CONFIGURED.code, NOT_CONFIGURED.message, NOT_CONFIGURED.status);
  }
  return client;
}

export function workerClient(): SupabaseClient {
  const client = createSupabaseBackendRuntimeClient();
  if (!client) {
    throw new BackendRuntimeError("RUNTIME_NOT_CONFIGURED", NOT_CONFIGURED.message, 503);
  }
  return client;
}

function fail(error: { message?: string; code?: string } | null, fallback: string): never {
  throw runtimeErrorFromRpc(error?.message ?? fallback);
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function normalizeRuntime(row: Record<string, unknown>): RuntimeRow {
  return {
    id: String(row.id),
    project_id: String(row.project_id),
    user_id: String(row.user_id),
    provider: "railway",
    provider_project_id: asString(row.provider_project_id),
    provider_environment_id: asString(row.provider_environment_id),
    provider_service_id: asString(row.provider_service_id),
    provider_deployment_id: asString(row.provider_deployment_id),
    previous_deployment_id: asString(row.previous_deployment_id),
    runtime_url: asString(row.runtime_url),
    status: String(row.status) as RuntimeStatus,
    framework: (asString(row.framework) as RuntimeRow["framework"]) ?? null,
    runtime_version: asString(row.runtime_version),
    manifest: asRecord(row.manifest),
    configuration: asRecord(row.configuration),
    health_status: asString(row.health_status),
    health_checked_at: asString(row.health_checked_at),
    last_deployed_at: asString(row.last_deployed_at),
    error_code: asString(row.error_code),
    error_summary: asString(row.error_summary),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export async function readRuntimeRow(projectId: string): Promise<RuntimeRow | null> {
  const client = await ownerClient();
  const { data, error } = await client
    .from("project_runtimes")
    .select("*")
    .eq("project_id", projectId)
    .maybeSingle();
  if (error) fail(error, "RUNTIME_READ_FAILED");
  return data ? normalizeRuntime(data as Record<string, unknown>) : null;
}

export async function readDeploymentProjection(
  projectId: string,
): Promise<RuntimeDeploymentProjection | null> {
  const client = await ownerClient();
  const { data, error } = await client
    .from("project_deployments")
    .select(
      "provider,status,url,railway_project_id,railway_environment_id,railway_service_id,railway_deployment_id,railway_previous_deployment_id,last_published_at",
    )
    .eq("project_id", projectId)
    .maybeSingle();
  if (error) fail(error, "RUNTIME_DEPLOYMENT_READ_FAILED");
  if (!data) return null;
  const row = data as Record<string, unknown>;
  return {
    provider: asString(row.provider),
    status: asString(row.status),
    url: asString(row.url),
    railway_project_id: asString(row.railway_project_id),
    railway_environment_id: asString(row.railway_environment_id),
    railway_service_id: asString(row.railway_service_id),
    railway_deployment_id: asString(row.railway_deployment_id),
    railway_previous_deployment_id: asString(row.railway_previous_deployment_id),
    last_published_at: asString(row.last_published_at),
  };
}

export async function runtimeSchemaReady(): Promise<boolean> {
  const client = await ownerClient();
  const { data, error } = await client.rpc("backend_runtime_schema_version");
  if (error) return false;
  return Number(data) >= 96;
}

export async function syncRuntimeProjection(input: {
  projectId: string;
  providerProjectId: string | null;
  providerEnvironmentId: string | null;
  providerServiceId: string | null;
  providerDeploymentId: string | null;
  previousDeploymentId: string | null;
  runtimeUrl: string | null;
  status: RuntimeStatus;
  framework: string | null;
  manifest: Record<string, unknown>;
  healthStatus: string | null;
  errorCode: string | null;
  errorSummary: string | null;
}): Promise<void> {
  const client = workerClient();
  const { error } = await client.rpc("sync_project_runtime", {
    p_project_id: input.projectId,
    p_provider_project_id: input.providerProjectId,
    p_provider_environment_id: input.providerEnvironmentId,
    p_provider_service_id: input.providerServiceId,
    p_provider_deployment_id: input.providerDeploymentId,
    p_previous_deployment_id: input.previousDeploymentId,
    p_runtime_url: input.runtimeUrl,
    p_status: input.status,
    p_framework: input.framework,
    p_manifest: input.manifest,
    p_health_status: input.healthStatus,
    p_error_code: input.errorCode,
    p_error_summary: input.errorSummary,
  });
  if (error) fail(error, "RUNTIME_SYNC_FAILED");
}

export async function recordRuntimeEvent(input: {
  projectId: string;
  runtimeId: string | null;
  deploymentId: string | null;
  eventType: RuntimeEventType;
  severity: RuntimeSeverity;
  message: string;
  metadata?: Record<string, unknown>;
  asService?: boolean;
}): Promise<void> {
  const client = input.asService ? workerClient() : await ownerClient();
  const { error } = await client.rpc("record_runtime_event", {
    p_project_id: input.projectId,
    p_runtime_id: input.runtimeId,
    p_deployment_id: input.deploymentId,
    p_event_type: input.eventType,
    p_severity: input.severity,
    p_message: input.message,
    p_metadata: input.metadata ?? {},
  });
  if (error) fail(error, "RUNTIME_EVENT_FAILED");
}

export async function hasActiveGeneration(projectId: string): Promise<boolean> {
  const client = await ownerClient();
  const { data, error } = await client
    .from("project_runs")
    .select("stage")
    .eq("project_id", projectId)
    .in("stage", ["queued", "validating", "generating", "retrying", "retry_wait"])
    .limit(1);
  if (error) fail(error, "RUNTIME_RUN_READ_FAILED");
  return (data ?? []).length > 0;
}

export async function readRuntimeEvents(input: {
  projectId: string;
  limit: number;
  before: string | null;
  severity: RuntimeSeverity | null;
}): Promise<RuntimeEventView[]> {
  const client = await ownerClient();
  let query = client
    .from("runtime_events")
    .select("id,event_type,severity,message,metadata,deployment_id,created_at")
    .eq("project_id", input.projectId)
    .order("created_at", { ascending: false })
    .limit(input.limit);
  if (input.before) query = query.lt("created_at", input.before);
  if (input.severity) query = query.eq("severity", input.severity);
  const { data, error } = await query;
  if (error) fail(error, "RUNTIME_EVENTS_READ_FAILED");
  return (data ?? []).map((row) => {
    const record = row as Record<string, unknown>;
    return {
      id: Number(record.id),
      eventType: String(record.event_type) as RuntimeEventType,
      severity: String(record.severity) as RuntimeSeverity,
      message: String(record.message),
      metadata: asRecord(record.metadata) ?? {},
      deploymentId: asString(record.deployment_id),
      createdAt: String(record.created_at),
    };
  });
}

// ── Environment ─────────────────────────────────────────────────────────────

export async function listRuntimeEnv(projectId: string): Promise<RuntimeEnvView[]> {
  const client = await ownerClient();
  const { data, error } = await client
    .from("runtime_environment_variables")
    .select("id,key,visibility,created_at,updated_at")
    .eq("project_id", projectId)
    .order("key", { ascending: true });
  if (error) fail(error, "RUNTIME_ENV_READ_FAILED");
  return (data ?? []).map((row) => {
    const record = row as Record<string, unknown>;
    return {
      id: String(record.id),
      key: String(record.key),
      visibility: record.visibility === "plain" ? "plain" : "secret",
      createdAt: String(record.created_at),
      updatedAt: String(record.updated_at),
    };
  });
}

export async function upsertRuntimeEnv(input: {
  projectId: string;
  runtimeId: string;
  key: string;
  ciphertext: string;
  visibility: "plain" | "secret";
}): Promise<string> {
  const client = await ownerClient();
  const { data, error } = await client.rpc("upsert_runtime_env", {
    p_project_id: input.projectId,
    p_runtime_id: input.runtimeId,
    p_key: input.key,
    p_ciphertext: input.ciphertext,
    p_visibility: input.visibility,
  });
  if (error) fail(error, "RUNTIME_ENV_WRITE_FAILED");
  return String(data);
}

export async function deleteRuntimeEnv(id: string): Promise<boolean> {
  const client = await ownerClient();
  const { data, error } = await client.rpc("delete_runtime_env", { p_id: id });
  if (error) fail(error, "RUNTIME_ENV_DELETE_FAILED");
  return data === true;
}

export interface RuntimeEnvSyncRow {
  id: string;
  user_id: string;
  project_id: string;
  key: string;
  value_ciphertext: string;
}

/** Service-only read of ciphertext for injection into a Railway service. */
export async function readRuntimeEnvForSync(projectId: string): Promise<RuntimeEnvSyncRow[]> {
  const client = workerClient();
  const { data, error } = await client
    .from("runtime_environment_variables")
    .select("id,user_id,project_id,key,value_ciphertext")
    .eq("project_id", projectId)
    .order("key", { ascending: true });
  if (error) fail(error, "RUNTIME_ENV_SYNC_READ_FAILED");
  return (data ?? []).map((row) => {
    const record = row as Record<string, unknown>;
    return {
      id: String(record.id),
      user_id: String(record.user_id),
      project_id: String(record.project_id),
      key: String(record.key),
      value_ciphertext: String(record.value_ciphertext),
    };
  });
}

/** Service-only read of ONE env value (manual cron signing). */
export async function readRuntimeEnvCiphertext(
  projectId: string,
  key: string,
): Promise<{ id: string; userId: string; ciphertext: string } | null> {
  const client = workerClient();
  const { data, error } = await client
    .from("runtime_environment_variables")
    .select("id,user_id,value_ciphertext")
    .eq("project_id", projectId)
    .eq("key", key)
    .maybeSingle();
  if (error) fail(error, "RUNTIME_ENV_SYNC_READ_FAILED");
  if (!data) return null;
  const row = data as Record<string, unknown>;
  return { id: String(row.id), userId: String(row.user_id), ciphertext: String(row.value_ciphertext) };
}

// ── Cron ────────────────────────────────────────────────────────────────────

function normalizeCron(row: Record<string, unknown>): RuntimeCronView {
  return {
    id: String(row.id),
    key: String(row.job_key),
    schedule: String(row.schedule),
    timezone: String(row.timezone),
    endpoint: String(row.endpoint),
    enabled: row.enabled === true,
    nextRunAt: asString(row.next_run_at),
    lastRunAt: asString(row.last_run_at),
  };
}

export async function listRuntimeCron(projectId: string): Promise<RuntimeCronView[]> {
  const client = await ownerClient();
  const { data, error } = await client
    .from("runtime_cron_jobs")
    .select("id,job_key,schedule,timezone,endpoint,enabled,next_run_at,last_run_at")
    .eq("project_id", projectId)
    .order("job_key", { ascending: true });
  if (error) fail(error, "RUNTIME_CRON_READ_FAILED");
  return (data ?? []).map((row) => normalizeCron(row as Record<string, unknown>));
}

export async function syncRuntimeCron(input: {
  projectId: string;
  runtimeId: string;
  jobs: Array<{
    id: string;
    schedule: string;
    timezone: string;
    endpoint: string;
    enabled: boolean;
    nextRunAt: string | null;
  }>;
}): Promise<number> {
  const client = await ownerClient();
  const { data, error } = await client.rpc("sync_runtime_cron_jobs", {
    p_project_id: input.projectId,
    p_runtime_id: input.runtimeId,
    p_jobs: input.jobs.map((job) => ({
      id: job.id,
      schedule: job.schedule,
      timezone: job.timezone,
      endpoint: job.endpoint,
      enabled: job.enabled,
      nextRunAt: job.nextRunAt,
    })),
  });
  if (error) fail(error, "RUNTIME_CRON_SYNC_FAILED");
  return Number(data ?? 0);
}

export async function setRuntimeCronEnabled(id: string, enabled: boolean): Promise<boolean> {
  const client = await ownerClient();
  const { data, error } = await client.rpc("set_runtime_cron_enabled", {
    p_id: id,
    p_enabled: enabled,
  });
  if (error) fail(error, "RUNTIME_CRON_UPDATE_FAILED");
  return data === true;
}

export async function beginRuntimeCronExecution(
  jobId: string,
  scheduledFor: string,
): Promise<string> {
  const client = await ownerClient();
  const { data, error } = await client.rpc("begin_runtime_cron_execution", {
    p_job_id: jobId,
    p_scheduled_for: scheduledFor,
  });
  if (error) fail(error, "RUNTIME_CRON_EXECUTION_FAILED");
  return String(data);
}

export async function completeRuntimeCronExecution(input: {
  executionId: string;
  status: "succeeded" | "failed" | "skipped";
  responseCode: number | null;
  errorSummary: string | null;
}): Promise<void> {
  const client = await ownerClient();
  const { error } = await client.rpc("complete_runtime_cron_execution", {
    p_id: input.executionId,
    p_status: input.status,
    p_response_code: input.responseCode,
    p_error_summary: input.errorSummary,
  });
  if (error) fail(error, "RUNTIME_CRON_EXECUTION_FAILED");
}

export async function listRuntimeCronExecutions(
  jobId: string,
  limit: number,
): Promise<RuntimeCronExecutionView[]> {
  const client = await ownerClient();
  const { data, error } = await client
    .from("runtime_cron_executions")
    .select("id,job_id,scheduled_for,started_at,completed_at,status,attempt,response_code,error_summary")
    .eq("job_id", jobId)
    .order("started_at", { ascending: false })
    .limit(limit);
  if (error) fail(error, "RUNTIME_CRON_READ_FAILED");
  return (data ?? []).map((row) => {
    const record = row as Record<string, unknown>;
    return {
      id: String(record.id),
      jobId: String(record.job_id),
      scheduledFor: String(record.scheduled_for),
      startedAt: String(record.started_at),
      completedAt: asString(record.completed_at),
      status: String(record.status) as RuntimeCronExecutionView["status"],
      attempt: Number(record.attempt),
      responseCode: record.response_code === null ? null : Number(record.response_code),
      errorSummary: asString(record.error_summary),
    };
  });
}

export async function readRuntimeCronJob(jobId: string): Promise<{
  id: string;
  projectId: string;
  endpoint: string;
  enabled: boolean;
} | null> {
  const client = await ownerClient();
  const { data, error } = await client
    .from("runtime_cron_jobs")
    .select("id,project_id,endpoint,enabled")
    .eq("id", jobId)
    .maybeSingle();
  if (error) fail(error, "RUNTIME_CRON_READ_FAILED");
  if (!data) return null;
  const row = data as Record<string, unknown>;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    endpoint: String(row.endpoint),
    enabled: row.enabled === true,
  };
}

// ── Webhooks ────────────────────────────────────────────────────────────────

function normalizeWebhook(row: Record<string, unknown>): RuntimeWebhookView {
  const key = String(row.webhook_key);
  return {
    id: String(row.id),
    key,
    endpoint: String(row.endpoint),
    enabled: row.enabled === true,
    ingressPath: `/api/runtime-ingress/${key}`,
    createdAt: String(row.created_at),
  };
}

export async function listRuntimeWebhooks(projectId: string): Promise<RuntimeWebhookView[]> {
  const client = await ownerClient();
  const { data, error } = await client
    .from("runtime_webhooks")
    .select("id,webhook_key,endpoint,enabled,created_at")
    .eq("project_id", projectId)
    .order("created_at", { ascending: true });
  if (error) fail(error, "RUNTIME_WEBHOOK_READ_FAILED");
  return (data ?? []).map((row) => normalizeWebhook(row as Record<string, unknown>));
}

export async function registerRuntimeWebhook(input: {
  projectId: string;
  runtimeId: string;
  webhookId: string;
  endpoint: string;
  ciphertext: string;
}): Promise<RuntimeWebhookView> {
  const client = await ownerClient();
  const { data, error } = await client.rpc("register_runtime_webhook", {
    p_project_id: input.projectId,
    p_runtime_id: input.runtimeId,
    p_endpoint: input.endpoint,
    p_secret_ciphertext: input.ciphertext,
    p_id: input.webhookId,
  });
  if (error) fail(error, "RUNTIME_WEBHOOK_WRITE_FAILED");
  return normalizeWebhook(asRecord(data) ?? {});
}

export async function deleteRuntimeWebhook(id: string): Promise<boolean> {
  const client = await ownerClient();
  const { data, error } = await client.rpc("delete_runtime_webhook", { p_id: id });
  if (error) fail(error, "RUNTIME_WEBHOOK_DELETE_FAILED");
  return data === true;
}

export interface ResolvedRuntimeWebhook {
  id: string;
  projectId: string;
  userId: string;
  runtimeId: string;
  enabled: boolean;
  endpoint: string;
  webhookKey: string;
  secretCiphertext: string;
}

export async function resolveRuntimeWebhook(key: string): Promise<ResolvedRuntimeWebhook | null> {
  const client = workerClient();
  const { data, error } = await client.rpc("resolve_runtime_webhook", { p_key: key });
  if (error) fail(error, "RUNTIME_WEBHOOK_RESOLVE_FAILED");
  if (!data) return null;
  const row = data as Record<string, unknown>;
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    userId: String(row.user_id),
    runtimeId: String(row.runtime_id),
    enabled: row.enabled === true,
    endpoint: String(row.endpoint),
    webhookKey: String(row.webhook_key),
    secretCiphertext: String(row.secret_ciphertext),
  };
}

export async function recordRuntimeWebhookDelivery(input: {
  webhookId: string;
  projectId: string;
  eventId: string | null;
  idempotencyKey: string;
  payloadSha256: string;
}): Promise<{ id: string; status: string; attempt: number; duplicate: boolean }> {
  const client = workerClient();
  const { data, error } = await client.rpc("record_runtime_webhook_delivery", {
    p_webhook_id: input.webhookId,
    p_project_id: input.projectId,
    p_event_id: input.eventId,
    p_idempotency_key: input.idempotencyKey,
    p_payload_sha256: input.payloadSha256,
  });
  if (error) fail(error, "RUNTIME_WEBHOOK_DELIVERY_FAILED");
  const row = asRecord(data) ?? {};
  return {
    id: String(row.id),
    status: String(row.status),
    attempt: Number(row.attempt ?? 0),
    duplicate: String(row.status) !== "received",
  };
}

export async function completeRuntimeWebhookDelivery(input: {
  id: string;
  status: "delivering" | "delivered" | "failed" | "dead";
  attempt: number;
  responseCode: number | null;
  errorSummary: string | null;
}): Promise<void> {
  const client = workerClient();
  const { error } = await client.rpc("complete_runtime_webhook_delivery", {
    p_id: input.id,
    p_status: input.status,
    p_attempt: input.attempt,
    p_response_code: input.responseCode,
    p_error_summary: input.errorSummary,
  });
  if (error) fail(error, "RUNTIME_WEBHOOK_DELIVERY_FAILED");
}

export async function listRuntimeWebhookDeliveries(
  webhookId: string,
  limit: number,
): Promise<RuntimeWebhookDeliveryView[]> {
  const client = await ownerClient();
  const { data, error } = await client
    .from("runtime_webhook_deliveries")
    .select("id,webhook_id,event_id,status,attempt,response_code,error_summary,received_at,delivered_at")
    .eq("webhook_id", webhookId)
    .order("received_at", { ascending: false })
    .limit(limit);
  if (error) fail(error, "RUNTIME_WEBHOOK_READ_FAILED");
  return (data ?? []).map((row) => {
    const record = row as Record<string, unknown>;
    return {
      id: String(record.id),
      webhookId: String(record.webhook_id),
      eventId: asString(record.event_id),
      status: String(record.status) as RuntimeWebhookDeliveryView["status"],
      attempt: Number(record.attempt),
      responseCode: record.response_code === null ? null : Number(record.response_code),
      errorSummary: asString(record.error_summary),
      receivedAt: String(record.received_at),
      deliveredAt: asString(record.delivered_at),
    };
  });
}

export async function readRuntimeUrl(projectId: string): Promise<string | null> {
  const client = workerClient();
  const { data, error } = await client
    .from("project_runtimes")
    .select("runtime_url")
    .eq("project_id", projectId)
    .maybeSingle();
  if (error) fail(error, "RUNTIME_READ_FAILED");
  return data ? asString((data as Record<string, unknown>).runtime_url) : null;
}

export async function readRuntimeOwner(projectId: string): Promise<{
  userId: string;
  runtimeId: string;
  runtimeUrl: string | null;
} | null> {
  const client = workerClient();
  const { data, error } = await client
    .from("project_runtimes")
    .select("id,user_id,runtime_url")
    .eq("project_id", projectId)
    .maybeSingle();
  if (error) fail(error, "RUNTIME_READ_FAILED");
  if (!data) return null;
  const row = data as Record<string, unknown>;
  return {
    userId: String(row.user_id),
    runtimeId: String(row.id),
    runtimeUrl: asString(row.runtime_url),
  };
}
