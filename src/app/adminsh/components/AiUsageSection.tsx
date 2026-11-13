"use client";

import { Activity, ArrowUpRight, Info } from "lucide-react";

import { adminPeriodLabel } from "@/lib/admin/overview";
import type { AdminAiModelRow, AdminOverviewPayload } from "@/lib/admin/types";
import { AI_MODEL_REGISTRY } from "@/lib/ai/registry";

/**
 * ═══ AI ORCHESTRATION & COMPUTE — EXACTLY TWO MODELS ════════════════════════
 *
 * Mavly runs two models and this panel shows those two:
 *
 *   FLUX.2 Klein 4B   → image generation
 *   Claude Opus 5.5   → engineering and coding
 *
 * The model list is NOT hardcoded here. `data.ai.models` is built by the
 * Overview route from `src/lib/ai/registry.ts`, and the route guarantees one row
 * per active model even in a period where it ran nothing. This component only
 * decides how to present a row.
 *
 * ⚠️ THREE THINGS THIS PANEL REFUSES TO DO:
 *
 *   1. Invent a number. Every figure is a database aggregate or a
 *      provider-reported value; where nothing was recorded the panel says so.
 *   2. Merge unlike units. An image asset and a generation run are different
 *      units of work, so they are counted and labelled separately.
 *   3. Show a legacy model as current. A row whose id is not in the registry is
 *      kept (dropping it would under-report usage) and marked legacy.
 */
export function AiUsageSection({
  live = false,
  data,
  error = false,
}: {
  live?: boolean;
  data?: AdminOverviewPayload | null;
  error?: boolean;
}) {
  if (!live) return <DemoAiUsageSection />;
  if (error) return <AiUsageUnavailable />;
  if (!data) return <AiUsageSkeleton />;
  return <LiveAiUsageSection data={data} />;
}

function LiveAiUsageSection({ data }: { data: AdminOverviewPayload }) {
  const ai = data.ai;
  const providerHealth = data.health.find((check) => check.id === "ai_provider");
  const providerLabel =
    providerHealth?.state === "not_configured"
      ? "provider not configured"
      : "provider configured; health is not probed";

  const activeRows = ai.models.filter((row) => row.active);
  const legacyRows = ai.models.filter((row) => !row.active);

  const costKnown =
    ai.costKnownRuns + ai.imageCostKnownAssets > 0
      ? `$${ai.costUsd.toFixed(2)}`
      : "N/A";

  return (
    <div className="bg-card rounded-2xl p-5 sm:p-6 border border-[var(--clay-line)] shadow-[var(--clay-elev-1)] flex flex-col justify-between space-y-5">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[var(--clay-line)]">
        <div>
          <div className="flex items-center gap-2">
            <div className="p-1.5 rounded-lg bg-[var(--clay-sunken)] text-foreground border border-[var(--clay-line)] shadow-[var(--clay-well-1)]">
              <Activity className="w-4 h-4" />
            </div>
            <h2 className="text-base font-bold text-foreground">AI Orchestration & Compute</h2>
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            Recorded in this deployment · {adminPeriodLabel(data.period)}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span className="px-2 py-1 text-[10px] font-bold tracking-wider uppercase bg-[var(--clay-sunken)] text-foreground border border-[var(--clay-line)] rounded-lg">
            {ai.activeModelCount} active model{ai.activeModelCount === 1 ? "" : "s"} ·{" "}
            {ai.providers.length} provider{ai.providers.length === 1 ? "" : "s"}
          </span>
          <a
            href="/adminsh/ai-usage"
            className="px-2.5 py-1 text-[11px] font-bold text-foreground bg-[var(--clay-sunken)] hover:bg-[var(--clay-sunken-deep)] rounded-lg transition-colors flex items-center gap-1"
          >
            <span>Deep Analytics</span>
            <ArrowUpRight className="w-3 h-3" />
          </a>
        </div>
      </div>

      {/* Stat row */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        <Stat
          label="Total Requests"
          value={ai.totalRequests.toLocaleString("en-IN")}
          hint={`${ai.engineeringRequests.toLocaleString("en-IN")} generation runs · ${ai.imageRequests.toLocaleString("en-IN")} images`}
        />
        <Stat
          label="Engineering Success"
          value={ai.successRate === null ? "—" : `${ai.successRate}%`}
          muted={ai.successRate === null}
          hint="Terminal generation runs only"
        />
        <Stat
          label="Total Tokens"
          value={ai.tokens > 0 ? ai.tokens.toLocaleString("en-IN") : "None recorded"}
          muted={ai.tokens === 0}
          hint="Claude input + output tokens. Image assets have no text tokens."
        />
        <Stat
          label="Provider Cost"
          value={costKnown}
          muted={costKnown === "N/A"}
          hint="Provider-reported USD only, for runs and images where a cost was returned"
        />
      </div>

      {/* Model rows — one per active model, plus any legacy rows, labelled */}
      <div className="space-y-2.5">
        {activeRows.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--clay-line)] bg-[var(--clay-sunken)] px-4 py-8 text-center shadow-[var(--clay-well-1)]">
            <p className="text-sm font-semibold text-foreground">No AI usage in {adminPeriodLabel(data.period)}</p>
            <p className="text-xs text-muted-foreground mt-1">
              Both approved models are active; neither recorded a request in this window.
            </p>
          </div>
        ) : (
          activeRows.map((row) => (
            <ModelRow key={`${row.provider}/${row.model}`} row={row} />
          ))
        )}

        {legacyRows.length > 0 ? (
          <div className="pt-1 space-y-2">
            <p className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
              Historical usage · not active
            </p>
            {legacyRows.map((row) => (
              <ModelRow key={`${row.provider}/${row.model}`} row={row} />
            ))}
          </div>
        ) : null}
      </div>

      <p className="text-[10px] text-muted-foreground leading-relaxed flex items-start gap-1.5">
        <Info className="w-3 h-3 mt-0.5 shrink-0" />
        <span>
          Requests count generation runs started in the period plus image assets created in it.
          Tokens are Claude&apos;s persisted provider totals; image assets have no comparable
          token figure and are never added to them. Cost is provider-reported USD only and is
          never estimated from a rate card. OpenRouter: {providerLabel}.
          {ai.imageTelemetryAvailable
            ? ""
            : " Image telemetry is not installed on this deployment (migration 67), so image figures are absent rather than zero."}
        </span>
      </p>
    </div>
  );
}

/**
 * One model card. Category drives the metric set: an image model has images and
 * cost, an engineering model has tokens and cost. Neither shows the other's
 * metric as a zero.
 */
function ModelRow({ row }: { row: AdminAiModelRow }) {
  const isImage = row.unit === "image";
  const categoryLabel =
    row.category === "image-generation"
      ? "Image Generation"
      : row.category === "engineering"
        ? "Engineering & Coding"
        : "Legacy";

  const metrics: string[] = [
    `${row.requests.toLocaleString("en-IN")} ${isImage ? "img" : "req"}`,
    isImage ? null : row.tokens > 0 ? `${row.tokens.toLocaleString("en-IN")} tok` : "no tokens",
    row.successRate === null ? "—" : `${row.successRate}% ok`,
    row.costKnownRuns > 0 ? `$${row.costUsd.toFixed(2)}` : "cost N/A",
  ].filter((entry): entry is string => entry !== null);

  return (
    <div className="p-3.5 rounded-xl border border-[var(--clay-line)] bg-[var(--clay-sunken)] hover:bg-card hover:border-[var(--clay-line-strong)] transition-all space-y-2 shadow-[var(--clay-well-1)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-xs font-bold text-foreground truncate max-w-[220px]" title={row.label}>
            {row.label}
          </span>
          <span className="text-[10px] uppercase font-bold tracking-wider text-muted-foreground bg-card border border-[var(--clay-line)] px-1.5 py-0.5 rounded">
            {row.provider}
          </span>
          <span className="text-[10px] font-semibold text-muted-foreground bg-card border border-[var(--clay-line)] px-1.5 py-0.5 rounded">
            {categoryLabel}
          </span>
        </div>
        <div className="flex items-center gap-3 text-[11px] font-semibold text-muted-foreground font-mono">
          {metrics.map((metric, index) => (
            <span key={metric} className="flex items-center gap-3">
              {index > 0 ? <span>·</span> : null}
              <span className={metric.endsWith("% ok") ? "text-success" : undefined}>{metric}</span>
            </span>
          ))}
        </div>
      </div>

      <div className="w-full h-1.5 rounded-full bg-[var(--clay-sunken-deep)]/70 overflow-hidden">
        <div
          className="h-full rounded-full bg-primary transition-all duration-500"
          style={{ width: `${Math.max(row.sharePercent, row.requests > 0 ? 2 : 0)}%` }}
        />
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1 text-[10px] text-muted-foreground font-medium">
        <span>
          {row.sharePercent}% of {isImage ? "image" : "generation"} requests
        </span>
        <span>
          {row.failed > 0 ? `${row.failed.toLocaleString("en-IN")} failed` : "No failed requests"}
          {row.active ? " · active model" : " · historical, not in the active registry"}
        </span>
      </div>
    </div>
  );
}

function Stat({
  label,
  value,
  muted = false,
  hint,
}: {
  label: string;
  value: string;
  muted?: boolean;
  hint?: string;
}) {
  return (
    <div className="p-3 rounded-xl bg-[var(--clay-sunken)] border border-[var(--clay-line)] shadow-[var(--clay-well-1)]">
      <span className="text-[10px] uppercase font-bold tracking-wider text-muted-foreground block">{label}</span>
      <span
        className={`text-sm font-extrabold font-mono ${muted ? "text-muted-foreground" : "text-foreground"}`}
        title={hint}
      >
        {value}
      </span>
    </div>
  );
}

function AiUsageUnavailable() {
  return (
    <div className="bg-card rounded-2xl p-5 sm:p-6 border border-[var(--clay-line)] shadow-[var(--clay-elev-1)] space-y-4">
      <div className="flex items-center gap-2">
        <div className="p-1.5 rounded-lg bg-[var(--clay-sunken)] text-foreground border border-[var(--clay-line)] shadow-[var(--clay-well-1)]">
          <Activity className="w-4 h-4" />
        </div>
        <h2 className="text-base font-bold text-foreground">AI Orchestration & Compute</h2>
      </div>
      <div className="rounded-xl border border-dashed border-[var(--clay-line)] bg-[var(--clay-sunken)] px-4 py-10 text-center shadow-[var(--clay-well-1)]">
        <p className="text-sm font-semibold text-foreground">Usage data is unavailable</p>
        <p className="text-xs text-muted-foreground mt-1">The admin aggregate could not be read. No metrics are shown.</p>
      </div>
    </div>
  );
}

function AiUsageSkeleton() {
  return (
    <div className="bg-card rounded-2xl p-5 sm:p-6 border border-[var(--clay-line)] shadow-[var(--clay-elev-1)] space-y-4 animate-pulse">
      <div className="h-4 w-56 rounded bg-[var(--clay-sunken)]" />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        {Array.from({ length: 4 }).map((_, index) => (
          <div key={index} className="h-16 rounded-xl bg-[var(--clay-sunken)]" />
        ))}
      </div>
      <div className="h-24 rounded-xl bg-[var(--clay-sunken)]" />
    </div>
  );
}

/**
 * ⚠️ THE DEMO VARIANT NO LONGER CARRIES A MODEL LIST.
 *
 * It used to render four invented models (DeepSeek, Claude 3.5, Gemini, GPT-4o)
 * with invented request counts and rupee costs. That is exactly the "fake
 * telemetry presented as real" this architecture forbids, and it also advertised
 * models Mavly does not run. It now names the two real models and states plainly
 * that there is no telemetry to show, because there is no live payload here.
 */
function DemoAiUsageSection() {
  /**
   * Read from the registry, not typed here. A demo card that carries its own
   * model names is the same failure as a mock catalog: it can drift out of the
   * architecture and nobody notices, because nothing fails.
   */
  const models = AI_MODEL_REGISTRY.map((model) => ({
    label: model.label,
    category: model.category === "image-generation" ? "Image Generation" : "Engineering & Coding",
    provider: model.provider,
  }));

  return (
    <div className="bg-card rounded-2xl p-5 sm:p-6 border border-[var(--clay-line)] shadow-[var(--clay-elev-1)] flex flex-col justify-between space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[var(--clay-line)]">
        <div>
          <div className="flex items-center gap-2">
            <div className="p-1.5 rounded-lg bg-[var(--clay-sunken)] text-foreground border border-[var(--clay-line)] shadow-[var(--clay-well-1)]">
              <Activity className="w-4 h-4" />
            </div>
            <h2 className="text-base font-bold text-foreground">AI Orchestration & Compute</h2>
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            Two approved models · no live payload on this render
          </p>
        </div>

        <div className="flex items-center gap-2">
          <span className="px-2 py-1 text-[10px] font-bold tracking-wider uppercase bg-[var(--clay-sunken)] text-foreground border border-[var(--clay-line)] rounded-lg">
            {models.length} active models
          </span>
          <a
            href="/adminsh/ai-usage"
            className="px-2.5 py-1 text-[11px] font-bold text-foreground bg-[var(--clay-sunken)] hover:bg-[var(--clay-sunken-deep)] rounded-lg transition-colors flex items-center gap-1"
          >
            <span>Deep Analytics</span>
            <ArrowUpRight className="w-3 h-3" />
          </a>
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
        {["Total Requests", "Success Rate", "Total Tokens", "Provider Cost"].map((label) => (
          <div
            key={label}
            className="p-3 rounded-xl bg-[var(--clay-sunken)] border border-[var(--clay-line)] shadow-[var(--clay-well-1)]"
          >
            <span className="text-[10px] uppercase font-bold tracking-wider text-muted-foreground block">
              {label}
            </span>
            <span className="text-sm font-extrabold text-muted-foreground font-mono">—</span>
          </div>
        ))}
      </div>

      <div className="space-y-2.5 pt-1">
        {models.map((model) => (
          <div
            key={model.label}
            className="p-3 rounded-xl border border-[var(--clay-line)] bg-[var(--clay-sunken)] space-y-1.5 shadow-[var(--clay-well-1)]"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-xs font-bold text-foreground truncate max-w-[240px]">
                  {model.label}
                </span>
                <span className="text-[10px] uppercase font-bold tracking-wider text-muted-foreground bg-card border border-[var(--clay-line)] px-1.5 py-0.5 rounded">
                  {model.provider}
                </span>
                <span className="text-[10px] font-semibold text-muted-foreground bg-card border border-[var(--clay-line)] px-1.5 py-0.5 rounded">
                  {model.category}
                </span>
              </div>
              <span className="text-[11px] font-semibold text-muted-foreground font-mono">
                no usage recorded
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
