import type { NextRequest } from "next/server";

import packageJson from "../../../../../package.json";
import { adminError, adminJson, requireAdmin, withTimeout } from "@/lib/admin/http";
import { parseAdminPeriod, queueHealthStatus, successRate } from "@/lib/admin/overview";
import type {
  AdminAiModelRow,
  AdminHealthCheckRow,
  AdminOverviewPayload,
  AdminOverviewQueue,
} from "@/lib/admin/types";
import {
  AI_MODEL_REGISTRY,
  activeModelIds,
  activeProviderIds,
  findRegisteredModel,
  modelsByCategory,
} from "@/lib/ai/registry";
import { generationWorkerConfig } from "@/lib/generation/worker-config";

export const dynamic = "force-dynamic";

/**
 * Shape returned by `public.admin_overview` (migration 28, replaced by 52). The
 * database owns the cross-user aggregates; this route only adds measured health,
 * configuration presence and registry labels. It never invents a metric.
 */
interface RpcModelUsage {
  model: string;
  runs: number;
  completed: number;
  failed: number;
  tokens: number;
  costUsd: number | string;
  costKnownRuns: number;
}

interface RpcOverview {
  period: string;
  generatedAt: string;
  window: AdminOverviewPayload["window"];
  users: AdminOverviewPayload["users"];
  projects: AdminOverviewPayload["projects"];
  runs: Omit<AdminOverviewPayload["runs"], "previousSuccessRate">;
  usage: { tokens: number | string; costUsd: number | string; costKnownRuns: number };
  models: RpcModelUsage[];
  queue: AdminOverviewQueue;
  billing: { configured: false };
}

/** Shape returned by `public.admin_image_usage` (migration 67). */
interface RpcImageUsage {
  available: boolean;
  reason: string | null;
  summary?: {
    requests: number;
    ready: number;
    failed: number;
    deferred?: number;
    costUsd: number | string;
    costKnownAssets: number;
    costUnknownAssets: number;
  };
  models?: Array<{
    model: string;
    requests: number;
    ready: number;
    failed: number;
    costUsd: number | string;
    costKnownAssets: number;
    costUnknownAssets: number;
  }>;
}

const WORKER_ENABLED_VALUES = new Set(["1", "true", "yes", "on"]);

function num(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function flagEnabled(name: string): boolean {
  const value = (process.env[name] ?? "").trim().toLowerCase();
  return WORKER_ENABLED_VALUES.has(value);
}

/**
 * ⚠️ IMAGE TELEMETRY IS READ SEPARATELY AND MAY BE ABSENT.
 *
 * Image usage lives in `project_image_assets`, not `project_runs`, so it cannot
 * come out of the overview aggregate. When migration 67 is not applied the RPC
 * does not exist at all — that is a deployment fact, not an error, and the
 * dashboard must show "not installed" rather than a zero.
 */
async function readImageUsage(
  supabase: { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: unknown }> },
  period: string
): Promise<RpcImageUsage> {
  const unavailable: RpcImageUsage = { available: false, reason: "not_installed" };
  try {
    const { data, error } = await withTimeout(
      supabase.rpc("admin_image_usage", { p_period: period }),
      8_000
    );
    if (error) return unavailable;
    const payload = (data as RpcImageUsage | null) ?? null;
    if (!payload) return unavailable;
    return payload;
  } catch {
    return unavailable;
  }
}

export async function GET(request: NextRequest) {
  const auth = await requireAdmin();
  if ("response" in auth) return auth.response;

  const period = parseAdminPeriod(request.nextUrl.searchParams.get("period"));
  const measuredAt = new Date().toISOString();
  const startedMs = Date.now();

  let rpcData: RpcOverview | null;
  try {
    const { data, error } = await withTimeout(
      auth.supabase.rpc("admin_overview", { p_period: period }),
      8_000
    );
    if (error) {
      return adminError(
        503,
        "OVERVIEW_UNAVAILABLE",
        "The admin overview aggregate is not available. Apply supabase/migrations/28_admin_overview.sql."
      );
    }
    rpcData = (data as RpcOverview | null) ?? null;
  } catch {
    return adminError(504, "OVERVIEW_TIMEOUT", "The admin overview aggregate timed out.");
  }

  if (!rpcData) {
    return adminError(503, "OVERVIEW_UNAVAILABLE", "The admin overview returned no data.");
  }

  const databaseLatencyMs = Date.now() - startedMs;
  const runs = rpcData.runs;
  const previousSuccessRate = successRate(
    runs.previousCompleted,
    runs.previousFailed,
    runs.previousCancelled,
    runs.previousInterrupted
  );

  const engineeringRequests = num(runs.total);
  const runRows: RpcModelUsage[] = Array.isArray(rpcData.models) ? rpcData.models : [];

  /**
   * ⚠️ ROWS COME FROM THE DATABASE, LABELS COME FROM THE REGISTRY.
   *
   * Every run row is kept — including ids that are no longer active — because
   * dropping them would under-report usage. What changes is the label: a row
   * whose id is in the registry is `active` with its category; anything else is
   * a historical row with `category: null`, and the UI marks it legacy.
   */
  const engineeringRows: AdminAiModelRow[] = runRows.map((row) => {
    const registered = findRegisteredModel(row.model);
    const requests = num(row.runs);
    return {
      model: row.model,
      label: registered?.label ?? row.model,
      provider: registered?.provider ?? "openrouter",
      category: registered?.category ?? null,
      unit: "run",
      requests,
      completed: num(row.completed),
      failed: num(row.failed),
      tokens: num(row.tokens),
      costUsd: num(row.costUsd),
      costKnownRuns: num(row.costKnownRuns),
      sharePercent:
        engineeringRequests > 0 ? Math.round((requests / engineeringRequests) * 1000) / 10 : 0,
      successRate: successRate(num(row.completed), num(row.failed)),
      active: Boolean(registered),
    };
  });

  const imageUsage = await readImageUsage(auth.supabase, period);
  const imageSummary = imageUsage.summary;
  const imageRequests = num(imageSummary?.requests);
  const imageRows: AdminAiModelRow[] = (imageUsage.models ?? []).map((row) => {
    const registered = findRegisteredModel(row.model);
    const requests = num(row.requests);
    const ready = num(row.ready);
    const failed = num(row.failed);
    return {
      model: row.model,
      label: registered?.label ?? row.model,
      provider: registered?.provider ?? "openrouter",
      category: registered?.category ?? null,
      unit: "image",
      requests,
      completed: ready,
      failed,
      // An image asset has no text-token figure. 0 here means "not applicable",
      // and the UI renders it as such rather than as a measured zero.
      tokens: 0,
      costUsd: num(row.costUsd),
      costKnownRuns: num(row.costKnownAssets),
      sharePercent: imageRequests > 0 ? Math.round((requests / imageRequests) * 1000) / 10 : 0,
      successRate: successRate(ready, failed),
      active: Boolean(registered),
    };
  });

  /**
   * ⚠️ AN ACTIVE MODEL WITH NO USAGE STILL APPEARS.
   *
   * The architecture has two models whether or not either has run this period.
   * A model that ran nothing is rendered with zero requests and an empty state,
   * not omitted — otherwise a quiet window would look like a one-model system.
   */
  const models: AdminAiModelRow[] = [...imageRows, ...engineeringRows];
  for (const registered of AI_MODEL_REGISTRY) {
    if (models.some((row) => row.model === registered.id)) continue;
    models.push({
      model: registered.id,
      label: registered.label,
      provider: registered.provider,
      category: registered.category,
      unit: registered.category === "image-generation" ? "image" : "run",
      requests: 0,
      completed: 0,
      failed: 0,
      tokens: 0,
      costUsd: 0,
      costKnownRuns: 0,
      sharePercent: 0,
      successRate: null,
      active: true,
    });
  }

  const usage = rpcData.usage ?? { tokens: 0, costUsd: 0, costKnownRuns: 0 };
  const ai = {
    totalRequests: engineeringRequests + imageRequests,
    engineeringRequests,
    imageRequests,
    completed: num(runs.completed) + num(imageSummary?.ready),
    failed: num(runs.failed) + num(imageSummary?.failed),
    successRate: successRate(
      num(runs.completed),
      num(runs.failed),
      num(runs.cancelled),
      num(runs.interrupted)
    ),
    imageSuccessRate: successRate(num(imageSummary?.ready), num(imageSummary?.failed)),
    tokens: num(usage.tokens),
    costUsd: num(usage.costUsd) + num(imageSummary?.costUsd),
    costKnownRuns: num(usage.costKnownRuns),
    imageCostKnownAssets: num(imageSummary?.costKnownAssets),
    imageCostUnknownAssets: num(imageSummary?.costUnknownAssets),
    models,
    providers: activeProviderIds(),
    activeModelCount: activeModelIds().length,
    imageModelCount: modelsByCategory("image-generation").length,
    engineeringModelCount: modelsByCategory("engineering").length,
    imageTelemetryAvailable: Boolean(imageUsage.available),
  };

  const queue = rpcData.queue ?? {
    queued: 0,
    running: 0,
    staleLeases: 0,
    oldestQueuedAt: null,
  };
  const queueStatus = queueHealthStatus(queue);
  const workerConfigured = generationWorkerConfig().ready;
  const queueDetail = `${num(queue.queued)} queued · ${num(queue.running)} running · ${num(
    queue.staleLeases
  )} stale lease(s)`;

  const providerConfigured = Boolean((process.env.OPENROUTER_API_KEY ?? "").trim());
  const domainConfigured =
    (process.env.MAVLY_HOSTING_MODE ?? "").trim().toLowerCase() === "shared" ||
    flagEnabled("MAVLY_VERCEL_DEPLOYMENTS_ENABLED");
  const storageConfigured =
    flagEnabled("MAVLY_ANDROID_BUILD_ENABLED") &&
    Boolean((process.env.MAVLY_ANDROID_ARTIFACT_BUCKET ?? "").trim());

  const health: AdminHealthCheckRow[] = [
    {
      id: "app_server",
      label: "Application Server",
      description: "This Next.js server rendering and answering the admin request.",
      state: "operational",
      detail: "Responding to this request",
      latencyMs: null,
    },
    {
      id: "database",
      label: "Primary Database",
      description: "Supabase Postgres read used by the Overview aggregate.",
      state: "operational",
      detail: "Admin aggregate query completed",
      latencyMs: databaseLatencyMs,
    },
    {
      id: "worker_queue",
      label: "Generation Worker Queue",
      description: "Durable generation runs, leases and backlog.",
      state:
        queueStatus === "degraded"
          ? "degraded"
          : workerConfigured
            ? "unknown"
            : "not_configured",
      detail: workerConfigured
        ? `${queueDetail} · check Cloudflare Worker logs for scheduler heartbeat and outcomes`
        : `${queueDetail} · server-side worker credentials are not configured`,
      latencyMs: null,
    },
    {
      id: "ai_provider",
      label: "OpenRouter & Model APIs",
      description: "Server-only text and image generation provider.",
      state: providerConfigured ? "unknown" : "not_configured",
      detail: providerConfigured
        ? "API key configured; no live provider probe is performed"
        : "OPENROUTER_API_KEY is not configured",
      latencyMs: null,
    },
    {
      id: "domain",
      label: "Domain & DNS Resolver",
      description: "Mavly hostname mapping for published projects.",
      state: domainConfigured ? "unknown" : "not_configured",
      detail: domainConfigured
        ? "Hosting path enabled; DNS/certificate checks are not measured here"
        : "No Mavly hosting or domain path is enabled",
      latencyMs: null,
    },
    {
      id: "storage",
      label: "Background Storage",
      description: "Private Supabase Storage for build artifacts.",
      state: storageConfigured ? "unknown" : "not_configured",
      detail: storageConfigured
        ? "Artifact bucket configured; storage is not probed here"
        : "Android artifact storage is not enabled",
      latencyMs: null,
    },
  ];

  const data: AdminOverviewPayload = {
    period,
    generatedAt: typeof rpcData.generatedAt === "string" ? rpcData.generatedAt : measuredAt,
    window: rpcData.window,
    users: {
      total: num(rpcData.users?.total),
      new: num(rpcData.users?.new),
      previousNew: num(rpcData.users?.previousNew),
    },
    projects: {
      total: num(rpcData.projects?.total),
      new: num(rpcData.projects?.new),
    },
    runs: {
      total: num(runs.total),
      completed: num(runs.completed),
      failed: num(runs.failed),
      cancelled: num(runs.cancelled),
      interrupted: num(runs.interrupted),
      active: num(runs.active),
      successRate: runs.successRate === null ? null : num(runs.successRate),
      previousCompleted: num(runs.previousCompleted),
      previousFailed: num(runs.previousFailed),
      previousCancelled: num(runs.previousCancelled),
      previousInterrupted: num(runs.previousInterrupted),
      previousSuccessRate,
    },
    ai,
    queue: {
      queued: num(queue.queued),
      running: num(queue.running),
      staleLeases: num(queue.staleLeases),
      oldestQueuedAt: queue.oldestQueuedAt ?? null,
    },
    billing: { configured: false },
    health,
    environment: (process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown").trim() || "unknown",
    version:
      typeof (packageJson as unknown as { version?: unknown }).version === "string"
        ? String((packageJson as unknown as { version: string }).version)
        : null,
  };

  return adminJson({ ok: true, data });
}
