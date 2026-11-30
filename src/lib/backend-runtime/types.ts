/**
 * ═══ GENERATED BACKEND RUNTIME — SHARED VOCABULARY ═══════════════════════════
 *
 * Client-safe types. The runtime is the project's existing isolated Railway
 * service (migrations 56/72/76); this layer is its control plane, not a second
 * executor. No generated code runs in the Mavly process.
 */

export const RUNTIME_STATUSES = [
  "not_created",
  "provisioning",
  "building",
  "deploying",
  "starting",
  "healthy",
  "unhealthy",
  "stopped",
  "failed",
  "deleting",
] as const;

export type RuntimeStatus = (typeof RUNTIME_STATUSES)[number];

export type RuntimeFramework = "next-app-router" | "vite-static" | "expo-web";

export const RUNTIME_FRAMEWORKS: readonly RuntimeFramework[] = [
  "next-app-router",
  "vite-static",
  "expo-web",
];

export type RuntimeEventType =
  | "deploy_requested"
  | "deploy_started"
  | "deploy_failed"
  | "deploy_succeeded"
  | "health_check"
  | "runtime_status"
  | "cron_run"
  | "webhook_received"
  | "webhook_delivered"
  | "webhook_failed"
  | "config_changed"
  | "lifecycle";

export type RuntimeSeverity = "info" | "warning" | "error";

export type RuntimeVisibility = "plain" | "secret";

export interface RuntimeCronDeclaration {
  id: string;
  schedule: string;
  timezone: string;
  endpoint: string;
  enabled: boolean;
}

export interface RuntimeWebhookDeclaration {
  id: string;
  path: string;
  enabled: boolean;
}

/** The versioned manifest contract (`mavly.runtime.json`). */
export interface RuntimeManifest {
  schemaVersion: 1;
  framework: RuntimeFramework;
  runtime: "nodejs";
  runtimeVersion: "22" | "24" | "26";
  buildCommand?: string;
  startCommand?: string;
  healthCheckPath: string;
  port: 3000;
  cronJobs: RuntimeCronDeclaration[];
  webhooks: RuntimeWebhookDeclaration[];
}

export interface RuntimeManifestSummary {
  framework: RuntimeFramework;
  runtimeVersion: string;
  healthCheckPath: string;
  cronJobCount: number;
  webhookCount: number;
  source: "declared" | "derived";
}

export interface RuntimeLimits {
  maxCronJobsPerProject: number;
  maxWebhooksPerProject: number;
  maxWebhookAttempts: number;
  eventRetentionDays: number;
  maxEventMetadataBytes: number;
}

export const DEFAULT_RUNTIME_LIMITS: RuntimeLimits = {
  maxCronJobsPerProject: 20,
  maxWebhooksPerProject: 20,
  maxWebhookAttempts: 5,
  eventRetentionDays: 30,
  maxEventMetadataBytes: 4096,
};

export interface RuntimeRow {
  id: string;
  project_id: string;
  user_id: string;
  provider: "railway";
  provider_project_id: string | null;
  provider_environment_id: string | null;
  provider_service_id: string | null;
  provider_deployment_id: string | null;
  previous_deployment_id: string | null;
  runtime_url: string | null;
  status: RuntimeStatus;
  framework: RuntimeFramework | null;
  runtime_version: string | null;
  manifest: Record<string, unknown> | null;
  configuration: Record<string, unknown> | null;
  health_status: string | null;
  health_checked_at: string | null;
  last_deployed_at: string | null;
  error_code: string | null;
  error_summary: string | null;
  created_at: string;
  updated_at: string;
}

export interface RuntimeDeploymentProjection {
  provider: string | null;
  status: string | null;
  url: string | null;
  railway_project_id: string | null;
  railway_environment_id: string | null;
  railway_service_id: string | null;
  railway_deployment_id: string | null;
  railway_previous_deployment_id: string | null;
  last_published_at: string | null;
}

export interface RuntimeView {
  runtimeId: string | null;
  projectId: string;
  provider: "railway";
  status: RuntimeStatus;
  framework: RuntimeFramework | null;
  runtimeVersion: string | null;
  runtimeUrl: string | null;
  healthStatus: string | null;
  healthCheckedAt: string | null;
  lastDeployedAt: string | null;
  deployment: RuntimeDeploymentProjection;
  manifest: RuntimeManifestSummary | null;
  error: { code: string; summary: string } | null;
}

export interface RuntimeEnvView {
  id: string;
  key: string;
  visibility: RuntimeVisibility;
  createdAt: string;
  updatedAt: string;
}

export interface RuntimeCronView {
  id: string;
  key: string;
  schedule: string;
  timezone: string;
  endpoint: string;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

export interface RuntimeCronExecutionView {
  id: string;
  jobId: string;
  scheduledFor: string;
  startedAt: string;
  completedAt: string | null;
  status: "running" | "succeeded" | "failed" | "skipped";
  attempt: number;
  responseCode: number | null;
  errorSummary: string | null;
}

export interface RuntimeWebhookView {
  id: string;
  key: string;
  endpoint: string;
  enabled: boolean;
  ingressPath: string;
  createdAt: string;
}

export interface RuntimeWebhookDeliveryView {
  id: string;
  webhookId: string;
  eventId: string | null;
  status: "received" | "delivering" | "delivered" | "failed" | "dead";
  attempt: number;
  responseCode: number | null;
  errorSummary: string | null;
  receivedAt: string;
  deliveredAt: string | null;
}

export interface RuntimeEventView {
  id: number;
  eventType: RuntimeEventType;
  severity: RuntimeSeverity;
  message: string;
  metadata: Record<string, unknown>;
  deploymentId: string | null;
  createdAt: string;
}
