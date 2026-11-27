import type { AdminPeriod } from "./overview";

/**
 * Client-safe types for the admin Overview API.
 *
 * These mirror `admin_overview` / `admin_generation_stream` after the route has
 * added measured health and configuration context. Nothing here is a mock: every
 * field is either a database aggregate, a measured probe result, server
 * configuration presence, or an explicit "unknown / not configured" marker.
 */

export type AdminHealthState =
  | "operational"
  | "degraded"
  | "down"
  | "unknown"
  | "not_configured";

export interface AdminHealthCheckRow {
  id: "app_server" | "database" | "worker_queue" | "ai_provider" | "domain" | "storage";
  label: string;
  description: string;
  state: AdminHealthState;
  /** Short factual context (counts, config presence). Never a secret or URL. */
  detail: string | null;
  latencyMs: number | null;
}

/** Which half of the two-model architecture a row belongs to. */
export type AdminAiModelCategory = "image-generation" | "engineering";

export interface AdminAiModelRow {
  /** Raw catalog id recorded on the run, e.g. `deepseek/deepseek-v4.1-flash`. */
  model: string;
  label: string;
  provider: string;
  /**
   * The registry category, or `null` when the id is not an active model. A
   * `null` category is a HISTORICAL row: it is kept and labelled legacy, never
   * presented as current and never counted toward the active model total.
   */
  category: AdminAiModelCategory | null;
  /**
   * What one unit of `requests` means for this row. An image asset and a
   * generation run are different units and are never summed into one figure
   * without saying so.
   */
  unit: "run" | "image";
  requests: number;
  completed: number;
  failed: number;
  /** Sum of persisted `total_tokens`; 0 means nothing recorded, not "unknown". */
  tokens: number;
  /** Provider-reported cost in USD for runs where `cost_known` is true. */
  costUsd: number;
  costKnownRuns: number;
  /** Share of the period's requests WITHIN this row's category, 0–100. */
  sharePercent: number;
  successRate: number | null;
  /** True when the id is in the active two-model registry. */
  active: boolean;
}

export interface AdminAiUsage {
  /** Engineering runs plus image assets. The two are separate tables. */
  totalRequests: number;
  /** Generation runs only (`project_runs`). */
  engineeringRequests: number;
  /** Image assets only (`project_image_assets`). */
  imageRequests: number;
  completed: number;
  failed: number;
  /** Success rate over terminal engineering runs; `null` with no terminal run. */
  successRate: number | null;
  /** Image success rate over terminal image assets; `null` when none exist. */
  imageSuccessRate: number | null;
  /** Text tokens. Image assets contribute none, by design. */
  tokens: number;
  costUsd: number;
  costKnownRuns: number;
  /** Image rows whose provider reported a cost / did not. */
  imageCostKnownAssets: number;
  imageCostUnknownAssets: number;
  models: AdminAiModelRow[];
  providers: string[];
  /** Registry-derived counts. Never hardcoded in a component. */
  activeModelCount: number;
  imageModelCount: number;
  engineeringModelCount: number;
  /**
   * False when migration 67 is not applied on this deployment, in which case
   * image telemetry is genuinely absent and the UI says so instead of showing
   * a zero that would read as "no images were generated".
   */
  imageTelemetryAvailable: boolean;
}

export interface AdminOverviewQueue {
  queued: number;
  running: number;
  staleLeases: number;
  oldestQueuedAt: string | null;
}

export interface AdminOverviewPayload {
  period: AdminPeriod;
  generatedAt: string;
  window: {
    start: string;
    end: string;
    previousStart: string;
    previousEnd: string;
  };
  users: { total: number; new: number; previousNew: number };
  projects: { total: number; new: number };
  runs: {
    total: number;
    completed: number;
    failed: number;
    cancelled: number;
    /** Runs closed by recovery without completing (terminal, not successful). */
    interrupted: number;
    active: number;
    successRate: number | null;
    previousCompleted: number;
    previousFailed: number;
    previousCancelled: number;
    previousInterrupted: number;
    previousSuccessRate: number | null;
  };
  ai: AdminAiUsage;
  queue: AdminOverviewQueue;
  /** There is no Mavly subscription/invoice table in this deployment. */
  billing: { configured: false };
  health: AdminHealthCheckRow[];
  environment: string;
  version: string | null;
}

/** The four statuses the Overview filter exposes; `all` and `queued` are query values. */
export type AdminGenerationFilter = "all" | "completed" | "running" | "queued" | "failed";

export interface AdminGenerationRow {
  id: string;
  projectId: string;
  projectLabel: string | null;
  ownerName: string;
  ownerEmail: string | null;
  model: string;
  stage: string;
  status: "completed" | "running" | "queued" | "failed" | "cancelled" | "interrupted";
  startedAt: string;
  finishedAt: string | null;
  tokens: number | null;
  attempts: number | null;
  errorCode: string | null;
}

export interface AdminGenerationPage {
  rows: AdminGenerationRow[];
  total: number;
  limit: number;
  offset: number;
  status: AdminGenerationFilter;
  search: string | null;
}

export interface AdminApiSuccess<T> {
  ok: true;
  data: T;
}

export interface AdminApiFailure {
  ok: false;
  code: string;
  error: string;
  data: null;
}
