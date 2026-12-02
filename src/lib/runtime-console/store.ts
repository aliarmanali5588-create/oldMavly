/**
 * ═══ RUNTIME CONSOLE — SERVER READ LAYER ═════════════════════════════════════
 *
 * Reads ONLY through the caller's RLS-scoped Supabase client. There is no
 * service-role client here, so a guessed run id cannot cross an ownership
 * boundary: `project_runs` and `agent_activity_events` are filtered by their
 * existing owner policies, and `ai_usage_attempts` by `user_id = auth.uid()`.
 *
 * This module performs no writes, no provider call and no retry.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

import type { RuntimeEvent } from "./contract";
import { runtimeEventFromRow } from "./contract";
import type { RuntimeEventFilters } from "./filters";
import {
  RUNTIME_RUN_COLUMNS,
  runtimeRunDetailFromRow,
  runtimeRunSummaryFromRow,
  type RuntimeRunDetail,
  type RuntimeRunStatus,
  type RuntimeRunSummary,
} from "./runs";
import {
  usageRowFromAttempt,
  usageRowFromReview,
  type UsageRow,
} from "./usage";

export type RuntimeConsoleStoreError =
  | "MIGRATION_REQUIRED"
  | "UNAVAILABLE"
  | "INVALID";

export type RuntimeConsoleResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: RuntimeConsoleStoreError; error: string };

function mapError(error: { code?: string; message?: string }): RuntimeConsoleStoreError {
  if (["42P01", "42703", "42883", "PGRST202", "PGRST204"].includes(error.code ?? "")) {
    return "MIGRATION_REQUIRED";
  }
  return "UNAVAILABLE";
}

const MAX_RUN_PAGE = 50;
const MAX_EVENT_PAGE = 500;

export interface RuntimeRunPageQuery {
  projectId: string;
  status?: RuntimeRunStatus | null;
  from?: string | null;
  to?: string | null;
  /** `started_at` cursor: return runs strictly older than this timestamp. */
  before?: string | null;
  /** A run id or trace id lookup. */
  runId?: string | null;
  query?: string | null;
  limit?: number;
}

export interface RuntimeRunPage {
  runs: RuntimeRunSummary[];
  nextCursor: string | null;
  hasMore: boolean;
}

const STATUS_STAGES: Record<RuntimeRunStatus, string[]> = {
  queued: ["queued"],
  running: ["validating", "generating"],
  retrying: ["retrying", "retry_wait"],
  completed: ["completed"],
  failed: ["failed"],
  cancelled: ["cancelled"],
  interrupted: ["interrupted"],
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TRACE = /^[a-f0-9]{32}$/i;

function safeLike(value: string): string {
  // PostgREST `or=` is a mini-language; strip the characters that could change
  // its grammar, then quote the remainder so ordinary spaces stay literal.
  return value.replace(/[%,()*"\\]/g, " ").trim().slice(0, 80);
}

/**
 * Paginated, owner-scoped generation history for one project. Newest first.
 * The cursor is the last row's `started_at`, which is indexed by migration 97.
 */
export async function listRuntimeRuns(
  client: SupabaseClient,
  query: RuntimeRunPageQuery,
): Promise<RuntimeConsoleResult<RuntimeRunPage>> {
  const limit = Math.max(1, Math.min(query.limit ?? 20, MAX_RUN_PAGE));

  let builder = client
    .from("project_runs")
    .select(RUNTIME_RUN_COLUMNS)
    .eq("project_id", query.projectId)
    .order("started_at", { ascending: false })
    .limit(limit + 1);

  if (query.before && !Number.isNaN(Date.parse(query.before))) {
    builder = builder.lt("started_at", new Date(query.before).toISOString());
  }
  if (query.from && !Number.isNaN(Date.parse(query.from))) {
    builder = builder.gte("started_at", new Date(query.from).toISOString());
  }
  if (query.to && !Number.isNaN(Date.parse(query.to))) {
    builder = builder.lte("started_at", new Date(query.to).toISOString());
  }
  if (query.status) builder = builder.in("stage", STATUS_STAGES[query.status]);

  if (query.runId) {
    const value = query.runId.trim();
    if (UUID.test(value)) builder = builder.eq("id", value);
    else if (TRACE.test(value)) builder = builder.eq("trace_id", value.toLowerCase());
    else return { ok: true, data: { runs: [], nextCursor: null, hasMore: false } };
  } else if (query.query) {
    const text = safeLike(query.query);
    if (text) {
      builder = builder.or(
        [
          `model.ilike."%${text}%"`,
          `model_used.ilike."%${text}%"`,
          `error_code.ilike."%${text}%"`,
          `idempotency_key.ilike."%${text}%"`,
        ].join(","),
      );
    }
  }

  const { data, error } = await builder;
  if (error) {
    return { ok: false, code: mapError(error), error: "Generation history could not be loaded." };
  }

  const rows = (data ?? []) as unknown as Record<string, unknown>[];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const runs = page
    .map((row) => runtimeRunSummaryFromRow(row))
    .filter((run): run is RuntimeRunSummary => run !== null);

  return {
    ok: true,
    data: {
      runs,
      nextCursor: hasMore ? runs.at(-1)?.startedAt ?? null : null,
      hasMore,
    },
  };
}

export async function getRuntimeRun(
  client: SupabaseClient,
  input: { runId: string; projectId?: string | null },
): Promise<RuntimeConsoleResult<RuntimeRunDetail | null>> {
  if (!UUID.test(input.runId)) {
    return { ok: false, code: "INVALID", error: "Invalid run id." };
  }
  let builder = client
    .from("project_runs")
    .select(RUNTIME_RUN_COLUMNS)
    .eq("id", input.runId);
  if (input.projectId) builder = builder.eq("project_id", input.projectId);

  const { data, error } = await builder.maybeSingle();
  if (error) {
    return { ok: false, code: mapError(error), error: "Generation run could not be loaded." };
  }
  return { ok: true, data: data ? runtimeRunDetailFromRow(data as unknown as Record<string, unknown>) : null };
}

export interface RuntimeEventPage {
  events: RuntimeEvent[];
  nextCursor: number;
  hasMore: boolean;
}

/**
 * Cursor-paged event history for one run. The caller's RLS policy is the only
 * owner filter; there is no client-supplied user or project trust.
 */
export async function listRuntimeEvents(
  client: SupabaseClient,
  input: {
    runId: string;
    afterSequence?: number;
    limit?: number;
    filters?: RuntimeEventFilters;
    requestId?: string | null;
  },
): Promise<RuntimeConsoleResult<RuntimeEventPage>> {
  if (!UUID.test(input.runId)) {
    return { ok: false, code: "INVALID", error: "Invalid run id." };
  }
  const limit = Math.max(1, Math.min(input.limit ?? 300, MAX_EVENT_PAGE));
  const filters = input.filters;

  let builder = client
    .from("agent_activity_events")
    .select("*")
    .eq("run_id", input.runId)
    .order("sequence", { ascending: true })
    .limit(limit + 1);

  if (typeof input.afterSequence === "number" && Number.isFinite(input.afterSequence)) {
    builder = builder.gt("sequence", Math.max(0, Math.floor(input.afterSequence)));
  }
  if (filters) {
    if (filters.severities.length > 0) builder = builder.in("severity", filters.severities);
    if (filters.statuses.length > 0) builder = builder.in("status", filters.statuses);
    if (filters.stages.length > 0) builder = builder.in("stage", filters.stages);
    if (filters.agents.length > 0) builder = builder.in("agent", filters.agents);
    if (filters.providers.length > 0) builder = builder.in("provider", filters.providers);
    if (filters.models.length > 0) builder = builder.in("model", filters.models);
    if (filters.from) builder = builder.gte("occurred_at", filters.from);
    if (filters.to) builder = builder.lte("occurred_at", filters.to);

    const types = filters.eventTypes
      .map((value) => value.replace(/[^a-z0-9._-]/gi, ""))
      .filter(Boolean)
      .slice(0, 12);
    if (types.length > 0) {
      builder = builder.or(
        `event_type.in.(${types.join(",")}),event_name.in.(${types.join(",")})`,
      );
    }

    if (filters.query) {
      const text = safeLike(filters.query);
      if (text) {
        builder = builder.or(
          [
            `event_name.ilike."%${text}%"`,
            `event_type.ilike."%${text}%"`,
            `stage.ilike."%${text}%"`,
            `message_key.ilike."%${text}%"`,
            `error_code.ilike."%${text}%"`,
          ].join(","),
        );
      }
    }
  }

  const { data, error } = await builder;
  if (error) {
    return { ok: false, code: mapError(error), error: "Execution events could not be loaded." };
  }

  const rows = (data ?? []) as Record<string, unknown>[];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const events = page
    .map((row) => runtimeEventFromRow(row, input.requestId))
    .filter((event): event is RuntimeEvent => event !== null);

  return {
    ok: true,
    data: {
      events,
      nextCursor: events.at(-1)?.sequence ?? input.afterSequence ?? 0,
      hasMore,
    },
  };
}

export interface RuntimeUsageRead {
  rows: UsageRow[];
  /** False when migration 94's review-usage table is absent. */
  reviewUsageAvailable: boolean;
}

const USAGE_COLUMNS = [
  "id", "run_id", "role", "stage", "provider", "upstream_provider", "model",
  "prompt_tokens", "completion_tokens", "cached_read_tokens", "cached_write_tokens",
  "reasoning_tokens", "total_tokens", "estimated_cost_usd", "actual_cost_usd",
  "cost_source", "latency_ms", "error_class", "started_at", "ended_at", "created_at",
].join(",");

const REVIEW_USAGE_COLUMNS = [
  "id", "run_id", "agent", "requested_model", "model", "upstream_provider",
  "prompt_tokens", "completion_tokens", "cached_read_tokens", "cached_write_tokens",
  "reasoning_tokens", "total_tokens", "actual_cost_usd", "cost_known",
  "latency_ms", "error_code", "started_at", "ended_at", "created_at",
].join(",");

/**
 * Every durable AI request row for one run. Unknown values stay null through
 * this layer; no default of 0 is applied.
 */
export async function listRuntimeUsage(
  client: SupabaseClient,
  runId: string,
): Promise<RuntimeConsoleResult<RuntimeUsageRead>> {
  if (!UUID.test(runId)) {
    return { ok: false, code: "INVALID", error: "Invalid run id." };
  }

  const { data, error } = await client
    .from("ai_usage_attempts")
    .select(USAGE_COLUMNS)
    .eq("run_id", runId)
    .order("created_at", { ascending: true })
    .limit(1_000);

  if (error) {
    return {
      ok: false,
      code: mapError(error),
      error: "AI usage rows could not be loaded.",
    };
  }

  const rows = ((data ?? []) as unknown as Record<string, unknown>[]).map(usageRowFromAttempt);

  const review = await client
    .from("agent_review_run_usage")
    .select(REVIEW_USAGE_COLUMNS)
    .eq("run_id", runId)
    .order("created_at", { ascending: true })
    .limit(500);

  if (!review.error) {
    rows.push(...((review.data ?? []) as unknown as Record<string, unknown>[]).map(usageRowFromReview));
    return { ok: true, data: { rows, reviewUsageAvailable: true } };
  }

  const missing = ["42P01", "42703", "PGRST202", "PGRST204"].includes(review.error.code ?? "");
  return { ok: true, data: { rows, reviewUsageAvailable: !missing } };
}

export interface RuntimeVerificationView {
  id: string;
  status: string;
  buildPassed: boolean | null;
  runtimeStarted: boolean | null;
  healthPassed: boolean | null;
  previewStatus: string | null;
  summary: string | null;
  errorClass: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /**
   * ⚠️ EVIDENCE, NOT A VERDICT. `captured` carries the image the sandbox took of
   * the running site; `unavailable` carries why there is none. Neither changes
   * any pass flag above.
   */
  screenshot:
    | { status: "captured"; base64: string; contentType: string; bytes: number }
    | { status: "unavailable"; reason: string };
}

/** Latest verification record for a run, when the sandbox stage ran. */
export async function getRuntimeVerification(
  client: SupabaseClient,
  runId: string,
): Promise<RuntimeVerificationView | null> {
  const { data, error } = await client
    .from("project_verifications")
    .select(
      "id,status,build_passed,runtime_started,health_passed,preview_status,summary,error_class,started_at,finished_at,screenshot_base64,screenshot_content_type,screenshot_bytes,screenshot_reason",
    )
    .eq("run_id", runId)
    .order("enqueued_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as Record<string, unknown>;
  return {
    id: String(row.id ?? ""),
    status: String(row.status ?? "unknown"),
    buildPassed: typeof row.build_passed === "boolean" ? row.build_passed : null,
    runtimeStarted: typeof row.runtime_started === "boolean" ? row.runtime_started : null,
    healthPassed: typeof row.health_passed === "boolean" ? row.health_passed : null,
    previewStatus: typeof row.preview_status === "string" ? row.preview_status : null,
    summary: typeof row.summary === "string" ? row.summary.slice(0, 500) : null,
    errorClass: typeof row.error_class === "string" ? row.error_class.slice(0, 120) : null,
    startedAt: typeof row.started_at === "string" ? row.started_at : null,
    finishedAt: typeof row.finished_at === "string" ? row.finished_at : null,
    screenshot: screenshotViewOf(row),
  };
}

/**
 * ⚠️ A SELECT OF A COLUMN THAT DOES NOT EXIST YET MUST NOT BREAK THE PANEL.
 * Before migration 100 is applied the screenshot columns are absent and
 * PostgREST answers with an error, which `getRuntimeVerification` already turns
 * into `null` for the whole row. That is the pre-migration behaviour and it is
 * unchanged; this mapper only shapes a row that did come back.
 */
function screenshotViewOf(
  row: Record<string, unknown>,
): RuntimeVerificationView["screenshot"] {
  const base64 = row.screenshot_base64;
  const contentType = row.screenshot_content_type;
  const bytes = row.screenshot_bytes;
  if (
    typeof base64 === "string" &&
    base64.length > 0 &&
    typeof contentType === "string" &&
    typeof bytes === "number" &&
    bytes > 0
  ) {
    return { status: "captured", base64, contentType, bytes };
  }
  return {
    status: "unavailable",
    reason: typeof row.screenshot_reason === "string" ? row.screenshot_reason : "not_captured",
  };
}

export interface RuntimeDeploymentView {
  provider: string;
  status: string;
  url: string | null;
  errorCode: string | null;
  updatedAt: string | null;
  lastPublishedAt: string | null;
}

/**
 * The project's CURRENT deployment mapping. It is not bound to a single run;
 * the UI labels it as project-scoped. Historical Vercel/shared rows are read
 * as-is and never described as a fresh deployment.
 */
export async function getProjectDeployment(
  client: SupabaseClient,
  projectId: string,
): Promise<RuntimeDeploymentView | null> {
  const { data, error } = await client
    .from("project_deployments")
    .select("provider,status,url,error_code,updated_at,last_published_at")
    .eq("project_id", projectId)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as Record<string, unknown>;
  return {
    provider: String(row.provider ?? "unknown"),
    status: String(row.status ?? "unknown"),
    url: typeof row.url === "string" ? row.url : null,
    errorCode: typeof row.error_code === "string" ? row.error_code : null,
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : null,
    lastPublishedAt: typeof row.last_published_at === "string" ? row.last_published_at : null,
  };
}

/** Capability marker; NULL means migration 97 is not applied. */
export async function runtimeConsoleSchemaVersion(
  client: SupabaseClient,
): Promise<number | null> {
  const { data, error } = await client.rpc("runtime_console_schema_version");
  if (error || typeof data !== "number") return null;
  return data;
}
