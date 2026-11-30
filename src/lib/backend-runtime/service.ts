/**
 * ═══ GENERATED BACKEND RUNTIME SERVICE ══════════════════════════════════════
 *
 * The control-plane service. It:
 *   · validates the runtime manifest BEFORE any provider mutation;
 *   · delegates deployment/rollback/status to the existing Railway customer
 *     hosting path (one isolated service per project, never the Mavly process);
 *   · persists a Mavly-side projection plus owner-scoped env/cron/webhook
 *     configuration;
 *   · reports `healthy` only when the hosting reconciler's provider + DNS +
 *     certificate + HTTPS probe evidence says so — never because a deployment
 *     API returned an accepted response.
 *
 * This module never executes generated code. It performs bounded HTTP only for a
 * manifest-declared cron endpoint and a registered webhook endpoint on the
 * project's own runtime URL.
 */

import { randomUUID } from "node:crypto";

import type { AgentFile } from "@/lib/ai/agent";
import { listFiles } from "@/lib/mavly/store";
import { runtimeEnvKeyRejectionReason } from "@/lib/hosting/customer-hosting/runtime-env";
import { readRailwayConfig } from "@/lib/hosting/railway/config";
import { deployServiceInstance } from "@/lib/hosting/railway/client";
import { BackendRuntimeError } from "./errors";
import {
  RUNTIME_CRON_TIMEOUT_MS,
  RUNTIME_LOG_PAGE_SIZE_MAX,
  RUNTIME_WEBHOOK_INLINE_ATTEMPTS,
  RUNTIME_WEBHOOK_TIMEOUT_MS,
  runtimeFeatureState,
} from "./config";
import { nextCronOccurrence } from "./cron";
import { resolveRuntimeManifest, summarizeManifest } from "./manifest";
import { boundedRuntimeMetadata, redactRuntimeText } from "./redaction";
import { railwayRuntimeProvider, projectProviderStatus } from "./railway-provider";
import {
  decryptRuntimeValue,
  encryptRuntimeValue,
  runtimeEnvSecretId,
  runtimeWebhookSecretId,
} from "./secrets";
import {
  beginRuntimeCronExecution,
  completeRuntimeCronExecution,
  completeRuntimeWebhookDelivery,
  deleteRuntimeEnv,
  deleteRuntimeWebhook,
  hasActiveGeneration,
  listRuntimeCron,
  listRuntimeCronExecutions,
  listRuntimeEnv,
  readRuntimeEvents,
  readDeploymentProjection,
  readRuntimeCronJob,
  readRuntimeEnvCiphertext,
  readRuntimeEnvForSync,
  readRuntimeOwner,
  readRuntimeUrl,
  readRuntimeRow,
  recordRuntimeEvent,
  recordRuntimeWebhookDelivery,
  registerRuntimeWebhook,
  resolveRuntimeWebhook,
  setRuntimeCronEnabled,
  syncRuntimeCron,
  syncRuntimeProjection,
  upsertRuntimeEnv,
  runtimeSchemaReady,
} from "./store";
import type {
  RuntimeCronView,
  RuntimeEnvView,
  RuntimeEventType,
  RuntimeManifest,
  RuntimeSeverity,
  RuntimeStatus,
  RuntimeView,
  RuntimeWebhookView,
} from "./types";
import { projectRuntimeStatus } from "./state-machine";
import { generateWebhookSecret, sha256Hex, verifyWebhookSignature } from "./webhook-security";

const MIGRATION_MESSAGE =
  "The backend runtime schema is not installed. Apply migration 96 before enabling this feature.";

function enabledOrThrow(): void {
  const state = runtimeFeatureState();
  if (!state.enabled) {
    throw new BackendRuntimeError("RUNTIME_DISABLED", state.problem ?? "The runtime is disabled.", 503);
  }
}

function providerOrThrow() {
  const config = readRailwayConfig();
  if (!config.enabled || !config.token || !config.workspaceId || config.problem) {
    throw new BackendRuntimeError(
      "RUNTIME_NOT_CONFIGURED",
      "Railway customer hosting is not configured. An operator must set MAVLY_RAILWAY_HOSTING_ENABLED, RAILWAY_API_TOKEN and RAILWAY_WORKSPACE_ID.",
      503,
    );
  }
  return config;
}

function boundedUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    url.hash = "";
    return url.origin;
  } catch {
    return null;
  }
}

async function projectFiles(projectId: string): Promise<AgentFile[]> {
  const result = await listFiles(projectId);
  if (!result.ok) {
    throw new BackendRuntimeError("RUNTIME_INTERNAL", "Could not read this project's files.", 500);
  }
  return result.data.map((file) => ({ path: file.path, content: file.content }));
}

function manifestFromRow(runtime: { manifest: Record<string, unknown> | null } | null) {
  if (!runtime?.manifest) return null;
  const manifest = runtime.manifest;
  if (manifest.schemaVersion !== 1) return null;
  return summarizeManifest(
    {
      schemaVersion: 1,
      framework: manifest.framework as RuntimeManifest["framework"],
      runtime: "nodejs",
      runtimeVersion: manifest.runtimeVersion as RuntimeManifest["runtimeVersion"],
      healthCheckPath: String(manifest.healthCheckPath ?? "/"),
      port: 3000,
      cronJobs: [],
      webhooks: [],
    },
    "declared",
  );
}

// ── Status ──────────────────────────────────────────────────────────────────

export async function getRuntimeView(projectId: string): Promise<RuntimeView> {
  enabledOrThrow();
  if (!(await runtimeSchemaReady())) {
    throw new BackendRuntimeError("MIGRATION_REQUIRED", MIGRATION_MESSAGE, 503);
  }

  const [runtime, deployment] = await Promise.all([
    readRuntimeRow(projectId),
    readDeploymentProjection(projectId),
  ]);

  const status: RuntimeStatus = projectRuntimeStatus({
    stored: runtime?.status ?? null,
    deploymentProvider: deployment?.provider ?? null,
    deploymentStatus: deployment?.status ?? null,
    healthStatus: runtime?.health_status ?? null,
  });

  return {
    runtimeId: runtime?.id ?? null,
    projectId,
    provider: "railway",
    status,
    framework: runtime?.framework ?? null,
    runtimeVersion: runtime?.runtime_version ?? null,
    runtimeUrl: runtime?.runtime_url ?? deployment?.url ?? null,
    healthStatus: runtime?.health_status ?? null,
    healthCheckedAt: runtime?.health_checked_at ?? null,
    lastDeployedAt: runtime?.last_deployed_at ?? deployment?.last_published_at ?? null,
    deployment: deployment ?? {
      provider: null,
      status: null,
      url: null,
      railway_project_id: null,
      railway_environment_id: null,
      railway_service_id: null,
      railway_deployment_id: null,
      railway_previous_deployment_id: null,
      last_published_at: null,
    },
    manifest: manifestFromRow(runtime),
    error: runtime?.error_code
      ? { code: runtime.error_code, summary: redactRuntimeText(runtime.error_summary ?? "") }
      : null,
  };
}

// ── Deploy / restart / rollback ─────────────────────────────────────────────

async function syncCronDeclarations(input: {
  projectId: string;
  runtimeId: string;
  manifest: RuntimeManifest;
}): Promise<void> {
  const jobs = input.manifest.cronJobs.map((job) => ({
    ...job,
    nextRunAt: job.enabled ? nextCronOccurrence(job.schedule, job.timezone)?.toISOString() ?? null : null,
  }));
  await syncRuntimeCron({ projectId: input.projectId, runtimeId: input.runtimeId, jobs });
}

async function injectRuntimeEnvironment(input: {
  projectId: string;
  providerProjectId: string;
  providerEnvironmentId: string;
  providerServiceId: string;
}): Promise<{ ok: boolean; injected: string[]; problem: string | null }> {
  const rows = await readRuntimeEnvForSync(input.projectId);
  const variables: Record<string, string> = {};
  for (const row of rows) {
    if (runtimeEnvKeyRejectionReason(row.key)) continue;
    const value = decryptRuntimeValue({
      userId: row.user_id,
      projectId: row.project_id,
      secretId: runtimeEnvSecretId(row.project_id, row.key),
      ciphertext: row.value_ciphertext,
    });
    if (value === null) {
      return { ok: false, injected: [], problem: `Could not decrypt ${row.key}; re-save it.` };
    }
    if (value.length > 8192 || value.includes("\u0000")) {
      return { ok: false, injected: [], problem: `${row.key} exceeds the runtime value bound.` };
    }
    variables[row.key] = value;
  }
  if (Object.keys(variables).length === 0) {
    return { ok: true, injected: [], problem: null };
  }

  const config = providerOrThrow();
  const result = await railwayRuntimeProvider.syncEnvironment(config, {
    projectId: input.providerProjectId,
    environmentId: input.providerEnvironmentId,
    serviceId: input.providerServiceId,
    variables,
  });
  if (!("missing" in result)) return { ok: true, injected: result.injected, problem: null };
  return {
    ok: false,
    injected: [],
    problem: `Railway did not verify ${result.missing.length || "the"} runtime variable(s); the deployment is unchanged.`,
  };
}

export async function deployRuntime(input: {
  userId: string;
  projectId: string;
}): Promise<{ runtime: RuntimeView; warnings: string[] }> {
  enabledOrThrow();
  if (!(await runtimeSchemaReady())) {
    throw new BackendRuntimeError("MIGRATION_REQUIRED", MIGRATION_MESSAGE, 503);
  }
  providerOrThrow();

  if (await hasActiveGeneration(input.projectId)) {
    throw new BackendRuntimeError(
      "RUNTIME_GENERATION_INCOMPLETE",
      "Generation is still running for this project. Wait for it to finish before deploying.",
      409,
    );
  }

  const files = await projectFiles(input.projectId);
  if (files.length === 0) {
    throw new BackendRuntimeError(
      "RUNTIME_GENERATION_INCOMPLETE",
      "This project has no generated source to deploy.",
      409,
    );
  }

  const resolved = resolveRuntimeManifest(files);
  if (resolved.ok === false) {
    throw new BackendRuntimeError(resolved.code, resolved.error, 422);
  }

  await recordRuntimeEvent({
    projectId: input.projectId,
    runtimeId: null,
    deploymentId: null,
    eventType: "deploy_requested",
    severity: "info",
    message: `Deployment requested using the ${resolved.source} manifest.`,
    metadata: { framework: resolved.manifest.framework, source: resolved.source },
  });

  const result = await railwayRuntimeProvider.publish(input.userId, input.projectId);
  if (result.ok === false) {
    const summary = redactRuntimeText(result.error);
    await recordRuntimeEvent({
      projectId: input.projectId,
      runtimeId: null,
      deploymentId: null,
      eventType: "deploy_failed",
      severity: "error",
      message: summary,
      metadata: { code: result.code, status: result.status },
    });
    throw new BackendRuntimeError("RUNTIME_PROVIDER_ERROR", summary, result.status >= 500 ? 502 : result.status);
  }

  const provider = projectProviderStatus(result.data);
  const deployment = await readDeploymentProjection(input.projectId);
  const ready = provider.phase === "ready" || provider.status === "success";
  const runtimeUrl = boundedUrl(provider.liveUrl) ?? boundedUrl(deployment?.url ?? null);

  await syncRuntimeProjection({
    projectId: input.projectId,
    providerProjectId: deployment?.railway_project_id ?? null,
    providerEnvironmentId: deployment?.railway_environment_id ?? null,
    providerServiceId: deployment?.railway_service_id ?? null,
    providerDeploymentId: deployment?.railway_deployment_id ?? provider.deploymentId ?? null,
    previousDeploymentId: deployment?.railway_previous_deployment_id ?? null,
    runtimeUrl,
    status: ready && runtimeUrl ? "healthy" : "deploying",
    framework: resolved.manifest.framework,
    manifest: resolved.manifest as unknown as Record<string, unknown>,
    healthStatus: ready && runtimeUrl ? "healthy" : null,
    errorCode: provider.errorCode,
    errorSummary: provider.errorMessage ? redactRuntimeText(provider.errorMessage) : null,
  });

  const runtime = await readRuntimeRow(input.projectId);
  const warnings: string[] = [];

  if (runtime) {
    try {
      await syncCronDeclarations({
        projectId: input.projectId,
        runtimeId: runtime.id,
        manifest: resolved.manifest,
      });
    } catch (error) {
      const summary = redactRuntimeText(error, 300);
      warnings.push(`Cron declarations were not saved: ${summary}`);
      await recordRuntimeEvent({
        projectId: input.projectId,
        runtimeId: runtime.id,
        deploymentId: provider.deploymentId,
        eventType: "deploy_failed",
        severity: "warning",
        message: warnings[warnings.length - 1],
        metadata: { stage: "cron_sync" },
      });
    }

    if (deployment?.railway_project_id && deployment.railway_environment_id && deployment.railway_service_id) {
      try {
        const env = await injectRuntimeEnvironment({
          projectId: input.projectId,
          providerProjectId: deployment.railway_project_id,
          providerEnvironmentId: deployment.railway_environment_id,
          providerServiceId: deployment.railway_service_id,
        });
        if (env.ok === false) {
          warnings.push(env.problem ?? "Runtime environment was not applied.");
          await recordRuntimeEvent({
            projectId: input.projectId,
            runtimeId: runtime.id,
            deploymentId: provider.deploymentId,
            eventType: "deploy_failed",
            severity: "warning",
            message: warnings[warnings.length - 1],
            metadata: { stage: "env_sync" },
          });
        }
      } catch (error) {
        warnings.push(`Runtime environment was not applied: ${redactRuntimeText(error, 200)}`);
      }
    }
  }

  await recordRuntimeEvent({
    projectId: input.projectId,
    runtimeId: runtime?.id ?? null,
    deploymentId: provider.deploymentId,
    eventType: ready ? "deploy_succeeded" : "deploy_started",
    severity: ready ? "info" : "info",
    message: ready
      ? "Railway and the hosting health check report this runtime ready."
      : "Railway accepted the deployment; Mavly is waiting for provider, DNS, certificate and health evidence.",
    metadata: { phase: provider.phase, hasUrl: Boolean(runtimeUrl) },
  });

  return { runtime: await getRuntimeView(input.projectId), warnings };
}

export async function restartRuntime(input: {
  userId: string;
  projectId: string;
}): Promise<RuntimeView> {
  enabledOrThrow();
  providerOrThrow();
  const runtime = await readRuntimeRow(input.projectId);
  if (!runtime) {
    throw new BackendRuntimeError("RUNTIME_NOT_FOUND", "Deploy this project before restarting it.", 404);
  }
  if (!runtime.provider_environment_id || !runtime.provider_service_id) {
    throw new BackendRuntimeError(
      "RUNTIME_NOT_DEPLOYED",
      "This runtime has no Railway service to restart yet.",
      409,
    );
  }

  const config = providerOrThrow();
  const accepted = await deployServiceInstance(config, {
    serviceId: runtime.provider_service_id,
    environmentId: runtime.provider_environment_id,
  });
  if (!accepted.accepted) {
    throw new BackendRuntimeError(
      "RUNTIME_PROVIDER_ERROR",
      "Railway did not accept the restart request.",
      502,
    );
  }

  await syncRuntimeProjection({
    projectId: input.projectId,
    providerProjectId: runtime.provider_project_id,
    providerEnvironmentId: runtime.provider_environment_id,
    providerServiceId: runtime.provider_service_id,
    providerDeploymentId: runtime.provider_deployment_id,
    previousDeploymentId: runtime.previous_deployment_id,
    runtimeUrl: runtime.runtime_url,
    status: "deploying",
    framework: runtime.framework,
    manifest: runtime.manifest ?? {},
    healthStatus: null,
    errorCode: null,
    errorSummary: null,
  });
  await recordRuntimeEvent({
    projectId: input.projectId,
    runtimeId: runtime.id,
    deploymentId: runtime.provider_deployment_id,
    eventType: "lifecycle",
    severity: "info",
    message: "Restart accepted by Railway; a running service is not yet a healthy one.",
    metadata: { action: "restart" },
  });
  return getRuntimeView(input.projectId);
}

export async function rollbackRuntime(input: {
  userId: string;
  projectId: string;
}): Promise<{ runtime: RuntimeView; warnings: string[] }> {
  enabledOrThrow();
  providerOrThrow();
  const runtime = await readRuntimeRow(input.projectId);
  if (!runtime?.provider_deployment_id) {
    throw new BackendRuntimeError("RUNTIME_NOT_DEPLOYED", "There is no current deployment to roll back.", 404);
  }
  if (!runtime.previous_deployment_id) {
    throw new BackendRuntimeError(
      "RUNTIME_NOT_DEPLOYED",
      "There is no previous Railway deployment to roll back to.",
      409,
    );
  }

  const result = await railwayRuntimeProvider.rollback(input.projectId);
  if (!result) {
    throw new BackendRuntimeError("RUNTIME_NOT_FOUND", "This project has no Railway deployment.", 404);
  }
  if (result.ok === false) {
    throw new BackendRuntimeError("RUNTIME_PROVIDER_ERROR", redactRuntimeText(result.error), result.status >= 500 ? 502 : result.status);
  }

  const provider = projectProviderStatus(result.data);
  const deployment = await readDeploymentProjection(input.projectId);
  await syncRuntimeProjection({
    projectId: input.projectId,
    providerProjectId: deployment?.railway_project_id ?? runtime.provider_project_id,
    providerEnvironmentId: deployment?.railway_environment_id ?? runtime.provider_environment_id,
    providerServiceId: deployment?.railway_service_id ?? runtime.provider_service_id,
    providerDeploymentId: deployment?.railway_deployment_id ?? provider.deploymentId ?? runtime.provider_deployment_id,
    previousDeploymentId: deployment?.railway_previous_deployment_id ?? null,
    runtimeUrl: boundedUrl(provider.liveUrl) ?? runtime.runtime_url,
    status: "deploying",
    framework: runtime.framework,
    manifest: runtime.manifest ?? {},
    healthStatus: null,
    errorCode: null,
    errorSummary: null,
  });
  await recordRuntimeEvent({
    projectId: input.projectId,
    runtimeId: runtime.id,
    deploymentId: provider.deploymentId,
    eventType: "deploy_started",
    severity: "info",
    message: "Rollback requested. Health must be re-verified by the hosting reconciler.",
    metadata: { action: "rollback" },
  });
  return { runtime: await getRuntimeView(input.projectId), warnings: [] };
}

// ── Environment ─────────────────────────────────────────────────────────────

export async function setRuntimeEnvironmentValue(input: {
  userId: string;
  projectId: string;
  key: string;
  value: string;
  visibility: "plain" | "secret";
}): Promise<{ env: RuntimeEnvView[]; appliedToProvider: boolean }> {
  enabledOrThrow();
  if (!(await runtimeSchemaReady())) {
    throw new BackendRuntimeError("MIGRATION_REQUIRED", MIGRATION_MESSAGE, 503);
  }
  const runtime = await readRuntimeRow(input.projectId);
  if (!runtime) {
    throw new BackendRuntimeError("RUNTIME_NOT_FOUND", "Deploy this project before adding runtime variables.", 404);
  }
  if (!/^[A-Z][A-Z0-9_]{0,127}$/.test(input.key)) {
    throw new BackendRuntimeError(
      "RUNTIME_ENV_KEY_INVALID",
      "Use uppercase letters, digits and underscores, starting with a letter.",
      400,
    );
  }
  const reserved = runtimeEnvKeyRejectionReason(input.key);
  if (reserved) {
    throw new BackendRuntimeError("RUNTIME_ENV_RESERVED", reserved, 422);
  }
  if (typeof input.value !== "string" || input.value.length > 8192 || input.value.includes("\u0000")) {
    throw new BackendRuntimeError("RUNTIME_ENV_VALUE_INVALID", "Runtime values are limited to 8192 characters and may not contain NUL.", 400);
  }
  if (input.visibility !== "plain" && input.visibility !== "secret") {
    throw new BackendRuntimeError("RUNTIME_ENV_VALUE_INVALID", "Visibility must be plain or secret.", 400);
  }

  const ciphertext = encryptRuntimeValue({
    userId: input.userId,
    projectId: input.projectId,
    secretId: runtimeEnvSecretId(input.projectId, input.key),
    value: input.value,
  });
  await upsertRuntimeEnv({
    projectId: input.projectId,
    runtimeId: runtime.id,
    key: input.key,
    ciphertext,
    visibility: input.visibility,
  });

  let appliedToProvider = false;
  if (
    runtime.provider_project_id &&
    runtime.provider_environment_id &&
    runtime.provider_service_id
  ) {
    try {
      const env = await injectRuntimeEnvironment({
        projectId: input.projectId,
        providerProjectId: runtime.provider_project_id,
        providerEnvironmentId: runtime.provider_environment_id,
        providerServiceId: runtime.provider_service_id,
      });
      appliedToProvider = env.ok;
      if (env.ok === false) {
        await recordRuntimeEvent({
          projectId: input.projectId,
          runtimeId: runtime.id,
          deploymentId: runtime.provider_deployment_id,
          eventType: "config_changed",
          severity: "warning",
          message: env.problem ?? "Railway did not verify the runtime environment.",
          metadata: { stage: "env_sync" },
        });
      }
    } catch (error) {
      await recordRuntimeEvent({
        projectId: input.projectId,
        runtimeId: runtime.id,
        deploymentId: runtime.provider_deployment_id,
        eventType: "config_changed",
        severity: "warning",
        message: `Railway environment sync failed: ${redactRuntimeText(error, 200)}`,
        metadata: { stage: "env_sync" },
      });
    }
  }

  await recordRuntimeEvent({
    projectId: input.projectId,
    runtimeId: runtime.id,
    deploymentId: null,
    eventType: "config_changed",
    severity: "info",
    message: `Runtime variable ${input.key} saved.`,
    metadata: { key: input.key, visibility: input.visibility, appliedToProvider },
  });
  return { env: await listRuntimeEnv(input.projectId), appliedToProvider };
}

export async function removeRuntimeEnvironmentValue(input: {
  projectId: string;
  envId: string;
}): Promise<boolean> {
  enabledOrThrow();
  const deleted = await deleteRuntimeEnv(input.envId);
  if (deleted) {
    await recordRuntimeEvent({
      projectId: input.projectId,
      runtimeId: null,
      deploymentId: null,
      eventType: "config_changed",
      severity: "info",
      message: "Runtime variable removed.",
      metadata: { visibility: "metadata-only" },
    });
  }
  return deleted;
}

// ── Cron ────────────────────────────────────────────────────────────────────

export async function getRuntimeCron(projectId: string): Promise<RuntimeCronView[]> {
  enabledOrThrow();
  return listRuntimeCron(projectId);
}

export async function setCronEnabled(input: {
  projectId: string;
  jobId: string;
  enabled: boolean;
}): Promise<boolean> {
  enabledOrThrow();
  const job = await readRuntimeCronJob(input.jobId);
  if (!job || job.projectId !== input.projectId) {
    throw new BackendRuntimeError("RUNTIME_CRON_NOT_FOUND", "That scheduled job does not exist.", 404);
  }
  const updated = await setRuntimeCronEnabled(input.jobId, input.enabled);
  if (updated) {
    await recordRuntimeEvent({
      projectId: input.projectId,
      runtimeId: null,
      deploymentId: null,
      eventType: "config_changed",
      severity: "info",
      message: `Scheduled job ${input.enabled ? "enabled" : "disabled"}.`,
      metadata: { jobId: input.jobId },
    });
  }
  return updated;
}

export async function getCronExecutions(projectId: string, jobId: string, limit: number) {
  enabledOrThrow();
  const job = await readRuntimeCronJob(jobId);
  if (!job || job.projectId !== projectId) {
    throw new BackendRuntimeError("RUNTIME_CRON_NOT_FOUND", "That scheduled job does not exist.", 404);
  }
  const bounded = Math.max(1, Math.min(limit, RUNTIME_LOG_PAGE_SIZE_MAX));
  return listRuntimeCronExecutions(jobId, bounded);
}

function runtimeOriginOrThrow(runtimeUrl: string | null): string {
  const origin = boundedUrl(runtimeUrl);
  if (!origin) {
    throw new BackendRuntimeError(
      "RUNTIME_NOT_DEPLOYED",
      "This runtime has no verified public URL yet.",
      409,
    );
  }
  return origin;
}

async function signedRuntimeFetch(input: {
  origin: string;
  endpoint: string;
  secret: string;
  timeoutMs: number;
  headers?: Record<string, string>;
  body: string;
}): Promise<{ ok: boolean; status: number; text: string }> {
  const url = new URL(input.endpoint, `${input.origin}/`);
  if (url.origin !== input.origin) {
    throw new BackendRuntimeError("RUNTIME_CRON_INVALID", "The declared endpoint leaves the runtime origin.", 422);
  }
  const timestamp = Math.floor(Date.now() / 1000);
  const body = input.body;
  const signature = (await import("./webhook-security")).webhookSignature(
    input.secret,
    timestamp,
    body,
  );
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), input.timeoutMs);
  try {
    const response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        "x-mavly-signature": `t=${timestamp},v1=${signature}`,
        ...input.headers,
      },
      body,
    });
    const text = (await response.text()).slice(0, 500);
    return { ok: response.ok, status: response.status, text };
  } catch (error) {
    return {
      ok: false,
      status: 0,
      text: error instanceof Error && error.name === "AbortError" ? "timeout" : "network failure",
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function runCronNow(input: {
  projectId: string;
  jobId: string;
}): Promise<{
  executionId: string;
  status: "succeeded" | "failed";
  responseCode: number | null;
  errorSummary: string | null;
}> {
  enabledOrThrow();
  const job = await readRuntimeCronJob(input.jobId);
  if (!job || job.projectId !== input.projectId) {
    throw new BackendRuntimeError("RUNTIME_CRON_NOT_FOUND", "That scheduled job does not exist.", 404);
  }
  if (!job.enabled) {
    throw new BackendRuntimeError("RUNTIME_CRON_DISABLED", "That scheduled job is disabled.", 409);
  }

  const owner = await readRuntimeOwner(input.projectId);
  if (!owner?.runtimeUrl) {
    throw new BackendRuntimeError("RUNTIME_NOT_DEPLOYED", "This runtime has no verified public URL yet.", 409);
  }

  const stored = await readRuntimeEnvCiphertext(input.projectId, "RUNTIME_CRON_SECRET");
  if (!stored) {
    throw new BackendRuntimeError(
      "RUNTIME_CRON_SECRET_MISSING",
      "Add a runtime secret named RUNTIME_CRON_SECRET; Mavly signs manual cron calls with it and your app verifies the same signature.",
      409,
    );
  }
  const secret = decryptRuntimeValue({
    userId: stored.userId,
    projectId: input.projectId,
    secretId: runtimeEnvSecretId(input.projectId, "RUNTIME_CRON_SECRET"),
    ciphertext: stored.ciphertext,
  });
  if (!secret) {
    throw new BackendRuntimeError(
      "RUNTIME_CRON_SECRET_MISSING",
      "The stored RUNTIME_CRON_SECRET could not be decrypted. Re-save it.",
      409,
    );
  }

  const scheduledFor = new Date().toISOString();
  const executionId = await beginRuntimeCronExecution(job.id, scheduledFor);
  const signed = await signedRuntimeFetch({
    origin: runtimeOriginOrThrow(owner.runtimeUrl),
    endpoint: job.endpoint,
    secret,
    timeoutMs: RUNTIME_CRON_TIMEOUT_MS,
    headers: { "x-mavly-cron-job": job.id },
    body: JSON.stringify({ jobId: job.id, scheduledFor }),
  });

  const status = signed.ok ? "succeeded" : "failed";
  const errorSummary = signed.ok ? null : redactRuntimeText(signed.text || `HTTP ${signed.status}`, 300);
  await completeRuntimeCronExecution({
    executionId,
    status,
    responseCode: signed.status || null,
    errorSummary,
  });
  await recordRuntimeEvent({
    projectId: input.projectId,
    runtimeId: owner.runtimeId,
    deploymentId: null,
    eventType: "cron_run",
    severity: signed.ok ? "info" : "error",
    message: signed.ok
      ? `Manual run of ${job.endpoint} succeeded.`
      : `Manual run of ${job.endpoint} failed.`,
    metadata: { jobId: job.id, responseCode: signed.status, status },
  });

  return {
    executionId,
    status,
    responseCode: signed.status || null,
    errorSummary,
  };
}

// ── Webhooks ────────────────────────────────────────────────────────────────

export async function createWebhook(input: {
  userId: string;
  projectId: string;
  endpoint: string;
}): Promise<{ webhook: RuntimeWebhookView; secret: string }> {
  enabledOrThrow();
  if (!(await runtimeSchemaReady())) {
    throw new BackendRuntimeError("MIGRATION_REQUIRED", MIGRATION_MESSAGE, 503);
  }
  const runtime = await readRuntimeRow(input.projectId);
  if (!runtime) {
    throw new BackendRuntimeError("RUNTIME_NOT_FOUND", "Deploy this project before registering a webhook.", 404);
  }
  if (
    typeof input.endpoint !== "string" ||
    !/^\/api\/[A-Za-z0-9/_-]*[A-Za-z0-9_-]$/.test(input.endpoint) ||
    input.endpoint.includes("..") ||
    input.endpoint.includes("//")
  ) {
    throw new BackendRuntimeError(
      "RUNTIME_WEBHOOK_PATH_INVALID",
      "The endpoint must be a safe local /api/... path.",
      422,
    );
  }

  const webhookId = randomUUID();
  const secret = generateWebhookSecret();
  const ciphertext = encryptRuntimeValue({
    userId: input.userId,
    projectId: input.projectId,
    secretId: runtimeWebhookSecretId(input.projectId, webhookId),
    value: secret,
  });
  const webhook = await registerRuntimeWebhook({
    projectId: input.projectId,
    runtimeId: runtime.id,
    webhookId,
    endpoint: input.endpoint,
    ciphertext,
  });
  await recordRuntimeEvent({
    projectId: input.projectId,
    runtimeId: runtime.id,
    deploymentId: null,
    eventType: "config_changed",
    severity: "info",
    message: "Webhook registered. The signing secret is shown once.",
    metadata: { webhookId: webhook.id, endpoint: webhook.endpoint },
  });
  return { webhook, secret };
}

export async function removeWebhook(input: {
  projectId: string;
  webhookId: string;
}): Promise<boolean> {
  enabledOrThrow();
  const deleted = await deleteRuntimeWebhook(input.webhookId);
  if (deleted) {
    await recordRuntimeEvent({
      projectId: input.projectId,
      runtimeId: null,
      deploymentId: null,
      eventType: "config_changed",
      severity: "info",
      message: "Webhook and its delivery history were removed.",
      metadata: { webhookId: input.webhookId },
    });
  }
  return deleted;
}

/** Deliver one accepted webhook to the project's own runtime, with bounded retries. */
export async function deliverRuntimeWebhook(input: {
  webhook: Awaited<ReturnType<typeof resolveRuntimeWebhook>>;
  deliveryId: string;
  rawBody: string;
  eventId: string | null;
}): Promise<void> {
  const webhook = input.webhook;
  if (!webhook) return;
  const secret = decryptRuntimeValue({
    userId: webhook.userId,
    projectId: webhook.projectId,
    secretId: runtimeWebhookSecretId(webhook.projectId, webhook.id),
    ciphertext: webhook.secretCiphertext,
  });
  if (!secret) {
    await completeRuntimeWebhookDelivery({
      id: input.deliveryId,
      status: "dead",
      attempt: RUNTIME_WEBHOOK_INLINE_ATTEMPTS,
      responseCode: null,
      errorSummary: "The webhook secret could not be decrypted; re-register the webhook.",
    });
    return;
  }

  let origin: string;
  try {
    origin = runtimeOriginOrThrow(await readRuntimeUrl(webhook.projectId));
  } catch {
    await completeRuntimeWebhookDelivery({
      id: input.deliveryId,
      status: "failed",
      attempt: 1,
      responseCode: null,
      errorSummary: "The runtime has no verified public URL.",
    });
    await recordRuntimeEvent({
      projectId: webhook.projectId,
      runtimeId: webhook.runtimeId,
      deploymentId: null,
      eventType: "webhook_failed",
      severity: "warning",
      message: "Webhook accepted but not delivered: the runtime has no public URL.",
      metadata: { webhookId: webhook.id },
      asService: true,
    });
    return;
  }

  let lastStatus = 0;
  let lastError = "network failure";
  for (let attempt = 1; attempt <= RUNTIME_WEBHOOK_INLINE_ATTEMPTS; attempt += 1) {
    await completeRuntimeWebhookDelivery({
      id: input.deliveryId,
      status: "delivering",
      attempt,
      responseCode: null,
      errorSummary: null,
    });
    const result = await signedRuntimeFetch({
      origin,
      endpoint: webhook.endpoint,
      secret,
      timeoutMs: RUNTIME_WEBHOOK_TIMEOUT_MS,
      headers: {
        "x-mavly-webhook-id": webhook.id,
        "x-mavly-delivery-id": input.deliveryId,
        ...(input.eventId ? { "x-mavly-event-id": input.eventId.slice(0, 200) } : {}),
      },
      body: input.rawBody,
    });
    lastStatus = result.status;
    lastError = result.text;

    if (result.ok) {
      await completeRuntimeWebhookDelivery({
        id: input.deliveryId,
        status: "delivered",
        attempt,
        responseCode: result.status,
        errorSummary: null,
      });
      await recordRuntimeEvent({
        projectId: webhook.projectId,
        runtimeId: webhook.runtimeId,
        deploymentId: null,
        eventType: "webhook_delivered",
        severity: "info",
        message: "Webhook delivered to the runtime.",
        metadata: { webhookId: webhook.id, attempt, responseCode: result.status },
        asService: true,
      });
      return;
    }

    // A 4xx is a deterministic refusal: retrying cannot help.
    if (result.status >= 400 && result.status < 500) break;
    if (attempt < RUNTIME_WEBHOOK_INLINE_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, attempt * 250));
    }
  }

  const summary = redactRuntimeText(lastError || `HTTP ${lastStatus}`, 300);
  await completeRuntimeWebhookDelivery({
    id: input.deliveryId,
    status: "failed",
    attempt: RUNTIME_WEBHOOK_INLINE_ATTEMPTS,
    responseCode: lastStatus || null,
    errorSummary: summary,
  });
  await recordRuntimeEvent({
    projectId: webhook.projectId,
    runtimeId: webhook.runtimeId,
    deploymentId: null,
    eventType: "webhook_failed",
    severity: "error",
    message: `Webhook delivery failed: ${summary}`,
    metadata: { webhookId: webhook.id, responseCode: lastStatus },
    asService: true,
  });
}

/** Ingress-only acceptance: verify, persist BEFORE acknowledging, then deliver. */
export async function acceptRuntimeWebhook(input: {
  key: string;
  rawBody: string;
  signatureHeader: string | null;
  eventId: string | null;
}): Promise<
  | { accepted: true; duplicate: boolean; deliveryId: string; webhook: Awaited<ReturnType<typeof resolveRuntimeWebhook>> }
  | { accepted: false; reason: "not_found" | "disabled" | "missing_signature" | "invalid_signature" | "timestamp_out_of_range" }
> {
  const webhook = await resolveRuntimeWebhook(input.key);
  if (!webhook) return { accepted: false, reason: "not_found" };
  if (!webhook.enabled) return { accepted: false, reason: "disabled" };

  const secret = decryptRuntimeValue({
    userId: webhook.userId,
    projectId: webhook.projectId,
    secretId: runtimeWebhookSecretId(webhook.projectId, webhook.id),
    ciphertext: webhook.secretCiphertext,
  });
  if (!secret) return { accepted: false, reason: "invalid_signature" };

  const verified = verifyWebhookSignature({
    secret,
    header: input.signatureHeader,
    rawBody: input.rawBody,
  });
  if (verified.ok === false) return { accepted: false, reason: verified.reason };

  const idempotencyKey = input.eventId?.trim()
    ? input.eventId.trim().slice(0, 128)
    : `sha256:${sha256Hex(input.rawBody)}`;
  const delivery = await recordRuntimeWebhookDelivery({
    webhookId: webhook.id,
    projectId: webhook.projectId,
    eventId: input.eventId,
    idempotencyKey,
    payloadSha256: sha256Hex(input.rawBody),
  });

  if (delivery.duplicate) {
    return { accepted: true, duplicate: true, deliveryId: delivery.id, webhook };
  }

  await recordRuntimeEvent({
    projectId: webhook.projectId,
    runtimeId: webhook.runtimeId,
    deploymentId: null,
    eventType: "webhook_received",
    severity: "info",
    message: "Webhook accepted for durable delivery.",
    metadata: boundedRuntimeMetadata({
      webhookId: webhook.id,
      deliveryId: delivery.id,
      payloadSha256: sha256Hex(input.rawBody),
    }),
    asService: true,
  });

  return { accepted: true, duplicate: false, deliveryId: delivery.id, webhook };
}

// ── Logs / events ───────────────────────────────────────────────────────────

export async function getRuntimeEvents(input: {
  projectId: string;
  limit: number;
  before: string | null;
  severity: RuntimeSeverity | null;
}) {
  enabledOrThrow();
  return readRuntimeEvents({
    projectId: input.projectId,
    limit: Math.max(1, Math.min(input.limit, RUNTIME_LOG_PAGE_SIZE_MAX)),
    before: input.before,
    severity: input.severity,
  });
}

export async function recordLifecycleEvent(input: {
  projectId: string;
  runtimeId: string | null;
  /** The deployment this event belongs to, when it belongs to one. */
  deploymentId?: string | null;
  eventType: RuntimeEventType;
  severity: RuntimeSeverity;
  message: string;
  metadata?: Record<string, unknown>;
}) {
  return recordRuntimeEvent({ ...input, deploymentId: input.deploymentId ?? null });
}
