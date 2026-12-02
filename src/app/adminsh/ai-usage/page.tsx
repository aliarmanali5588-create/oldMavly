"use client";

import { useMemo, useState } from "react";
import {
  Activity,
  CheckCircle2,
  Cpu,
  DollarSign,
  RefreshCw,
} from "lucide-react";

import {
  ADMIN_CONSOLE_PERIODS,
  costDisplay,
  formatCompactNumber,
  formatSeconds,
  terminalSuccessRate,
  type AdminAiUsageAttemptRow,
  type AdminConsolePeriod,
} from "@/lib/admin/console";
import { AdminShell } from "../components/AdminShell";
import {
  useAiUsage,
  useDebouncedValue,
} from "../components/useAdminConsoleData";
import {
  Badge,
  EmptyBlock,
  ErrorBlock,
  LoadingBlock,
  Pagination,
  SearchField,
  SectionCard,
  SegmentedFilter,
  StatCard,
  UnavailableNote,
  formatTimestamp,
} from "../components/console-ui";

/**
 * ═══ AI USAGE & COST ════════════════════════════════════════════════════════
 *
 * Mavly runs exactly two models, so this page is organised around them:
 *
 *   Approved models   The two registry entries, always both shown, each with the
 *                     numbers recorded for it in this window. A model that ran
 *                     nothing shows an empty state — it is still active.
 *   Runs              `project_runs` — one row per generation, with the tokens it
 *                     used and the cost the provider reported for it.
 *   Images            `project_image_assets` — one row per generated image, with
 *                     its provider-reported cost. No token figures: an image
 *                     asset has none that compare to a chat completion.
 *   Attempts          `ai_usage_attempts` — per-attempt metering written by the
 *                     credit engine. Absent on a deployment that never enabled
 *                     it, in which case the table says so.
 *
 * ⚠️ HISTORICAL ROWS ARE KEPT AND LABELLED. A run recorded under a model id that
 * is no longer active still appears, marked legacy. Dropping it would under-report
 * usage; presenting it as current would misstate the architecture.
 *
 * ⚠️ COST IS NEVER DERIVED FROM A PRICE LIST. A cost exists only where the
 * provider reported one; a run with no recorded cost is counted as unknown and
 * shown as "Cost unavailable", never as $0.00.
 *
 * ⚠️ LATENCY IS RUN DURATION. The database records when a run started and
 * finished; it does not record per-request provider latency. The column is
 * labelled "run duration" so nobody reads it as something it is not.
 */

const ATTEMPT_PAGE_SIZE = 25;

export default function AiUsageAdminPage() {
  const [period, setPeriod] = useState<AdminConsolePeriod>("30d");
  const [modelFilter, setModelFilter] = useState("");
  const [attemptSearch, setAttemptSearch] = useState("");
  const [attemptPage, setAttemptPage] = useState(0);
  const debouncedAttemptSearch = useDebouncedValue(attemptSearch, 300);

  const { data, loading, error, refresh } = useAiUsage({ period, model: modelFilter });

  const summary = data?.summary ?? null;
  const models = data?.models ?? [];
  const attempts = data?.attempts ?? [];

  const cost = summary
    ? costDisplay({
        costUsd: summary.costUsd,
        costKnownRuns: summary.costKnownRuns,
        costUnknownRuns: summary.costUnknownRuns,
      })
    : null;

  const successRate = summary
    ? terminalSuccessRate({
        completed: summary.completed,
        failed: summary.failed,
        cancelled: summary.cancelled,
      })
    : null;

  /**
   * The attempt search filters the page the server already returned. Attempt
   * rows are a bounded window, so this is a view filter over that window — the
   * UI says "in this page" rather than implying a global search.
   */
  const visibleAttempts = useMemo(() => {
    const needle = debouncedAttemptSearch.trim().toLowerCase();
    if (needle === "") return attempts;
    return attempts.filter((row) =>
      [row.model, row.provider, row.role ?? "", row.taskKey ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(needle)
    );
  }, [attempts, debouncedAttemptSearch]);

  const attemptSlice = visibleAttempts.slice(
    attemptPage * ATTEMPT_PAGE_SIZE,
    (attemptPage + 1) * ATTEMPT_PAGE_SIZE
  );

  const modelOptions = useMemo(
    () => [
      { id: "", label: "All models" },
      ...models.map((entry) => ({
        id: entry.model,
        label: entry.active === false ? `${entry.model} (legacy)` : entry.model,
      })),
    ],
    [models]
  );

  /**
   * ⚠️ THE APPROVED MODELS COME FROM THE REGISTRY, NOT FROM THE USAGE ROWS.
   *
   * `data.registry.activeModelIds` is the server's two-model answer. Joining the
   * usage rows onto it means a model that ran nothing this window still appears
   * (with zeroes and an empty state) and a model that is not approved cannot
   * appear here at all — it can only show up in the historical section below.
   */
  const approvedModels = useMemo(() => {
    const activeIds = data?.registry.activeModelIds ?? [];
    return activeIds.map((id) => {
      const runRow = models.find((row) => row.model === id);
      const imageRow = data?.image.models.find((row) => row.model === id);
      const isImage = (runRow?.category ?? imageRow?.category) === "image-generation";
      const requests = isImage ? (imageRow?.requests ?? 0) : (runRow?.requests ?? 0);
      const completed = isImage ? (imageRow?.ready ?? 0) : (runRow?.completed ?? 0);
      const failed = isImage ? (imageRow?.failed ?? 0) : (runRow?.failed ?? 0);
      const costUsd = isImage ? (imageRow?.costUsd ?? 0) : (runRow?.costUsd ?? 0);
      const costKnown = isImage
        ? (imageRow?.costKnownAssets ?? 0)
        : (runRow?.costKnownRuns ?? 0);
      /**
       * ⚠️ AN UNREADABLE SOURCE IS NOT A ZERO. When the image aggregate is not
       * installed, the image model's figures are unknown, and the card says so
       * instead of rendering a confident 0 that reads as "no images were made".
       */
      const measured = isImage ? data?.image.available === true : true;
      return {
        id,
        label: imageRow?.label ?? runRow?.label ?? id,
        category: isImage ? ("image-generation" as const) : ("engineering" as const),
        measured,
        requests,
        completed,
        failed,
        tokens: isImage ? null : (runRow?.tokens ?? 0),
        promptTokens: isImage ? null : (runRow?.promptTokens ?? 0),
        completionTokens: isImage ? null : (runRow?.completionTokens ?? 0),
        costUsd,
        costKnown,
        successRate: measured ? terminalSuccessRate({ completed, failed, cancelled: 0 }) : null,
      };
    });
  }, [data, models]);

  /** Rows recorded under an id that is no longer an approved model. */
  const legacyModels = useMemo(() => models.filter((row) => row.active === false), [models]);

  return (
    <AdminShell activeNav="AI Usage & Cost" live>
      {/* ── Period + model filters ────────────────────────────────────────── */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <SegmentedFilter
          options={ADMIN_CONSOLE_PERIODS.map((entry) => ({
            id: entry.id,
            label: entry.label,
          }))}
          value={period}
          onChange={(next) => setPeriod(next)}
        />
        <div className="flex items-center gap-2">
          <select
            value={modelFilter}
            onChange={(event) => setModelFilter(event.target.value)}
            className="h-8 px-2.5 text-xs rounded-lg bg-[var(--clay-sunken)] border border-[var(--clay-line)] text-foreground focus-visible:bg-card focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary shadow-[var(--clay-well-1)] max-w-[240px]"
          >
            {modelOptions.map((option) => (
              <option key={option.id || "all"} value={option.id}>
                {option.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-foreground bg-[var(--clay-sunken)] hover:bg-[var(--clay-sunken-deep)] border border-[var(--clay-line)] rounded-lg transition-colors disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        </div>
      </div>

      {data && (
        <p className="text-[11px] text-muted-foreground">
          Window: {formatTimestamp(data.window.start)} → {formatTimestamp(data.window.end)}.
          {modelFilter !== "" && ` Filtered to ${modelFilter}.`}
        </p>
      )}

      {error && !data && <ErrorBlock message={error} onRetry={refresh} />}

      {/* ── Summary cards ─────────────────────────────────────────────────── */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3.5">
        <StatCard
          label="Generation runs"
          value={summary ? summary.requests.toLocaleString() : null}
          hint={
            summary
              ? `${summary.active} active · ${summary.cancelled} cancelled`
              : undefined
          }
          icon={<Activity className="w-3.5 h-3.5 text-muted-foreground" />}
          unavailable={!summary}
        />
        <StatCard
          label="Tokens"
          value={summary ? formatCompactNumber(summary.tokens) : null}
          hint={
            summary
              ? `${formatCompactNumber(summary.promptTokens)} in · ${formatCompactNumber(
                  summary.completionTokens
                )} out`
              : undefined
          }
          icon={<Cpu className="w-3.5 h-3.5 text-muted-foreground" />}
          unavailable={!summary}
        />
        <StatCard
          label="Provider-reported cost"
          value={cost ? cost.text : null}
          hint={
            summary
              ? summary.costKnownRuns > 0
                ? `${summary.costKnownRuns} run(s) with a recorded cost · ${summary.costUnknownRuns} without`
                : "No run in this window recorded a cost"
              : undefined
          }
          icon={<DollarSign className="w-3.5 h-3.5 text-muted-foreground" />}
          tone={cost?.available ? "neutral" : "warning"}
          unavailable={!cost || !cost.available}
        />
        <StatCard
          label="Success rate"
          value={successRate === null ? null : `${successRate}%`}
          hint={
            summary
              ? `${summary.completed} completed · ${summary.failed} failed`
              : undefined
          }
          icon={<CheckCircle2 className="w-3.5 h-3.5 text-success" />}
          tone="positive"
          unavailable={successRate === null}
        />
      </div>

      {/* ── Cost honesty note ─────────────────────────────────────────────── */}
      {summary && summary.costUnknownRuns > 0 && (
        <UnavailableNote>
          {summary.costUnknownRuns.toLocaleString()} run(s) in this window have no recorded
          provider cost. They are counted as unknown, not as $0.00. Mavly records a cost only when
          the provider reports one, and it never estimates a cost from a price list.
        </UnavailableNote>
      )}

      {/* ── Approved models (the two-model architecture) ──────────────────── */}
      <SectionCard
        title="Approved models"
        description="The two models Mavly runs. Both are always listed; a model with no usage in this window shows zeroes, not a blank."
      >
        {!data ? (
          <LoadingBlock label="Reading approved models" />
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {approvedModels.map((model) => {
              const isImage = model.category === "image-generation";
              const cost = costDisplay({
                costUsd: model.costUsd,
                costKnownRuns: model.costKnown,
              });
              return (
                <div
                  key={model.id}
                  className="rounded-xl border border-[var(--clay-line)] bg-[var(--clay-sunken)] p-4 space-y-3 shadow-[var(--clay-well-1)]"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0">
                      <p className="text-sm font-bold text-foreground truncate">{model.label}</p>
                      <p className="text-[11px] text-muted-foreground font-mono truncate">{model.id}</p>
                    </div>
                    <Badge tone="positive">
                      {isImage ? "Image Generation" : "Engineering & Coding"}
                    </Badge>
                  </div>

                  <div className="grid grid-cols-2 gap-2 text-[11px]">
                    <Metric
                      label={isImage ? "Images" : "Requests"}
                      value={model.measured ? model.requests.toLocaleString() : "Not installed"}
                      muted={!model.measured}
                    />
                    <Metric
                      label="Success rate"
                      value={model.successRate === null ? "—" : `${model.successRate}%`}
                    />
                    <Metric
                      label={isImage ? "Ready" : "Completed"}
                      value={model.measured ? model.completed.toLocaleString() : "—"}
                      muted={!model.measured}
                    />
                    <Metric
                      label="Failed"
                      value={model.measured ? model.failed.toLocaleString() : "—"}
                      tone={model.measured && model.failed > 0 ? "warning" : undefined}
                    />
                    {isImage ? (
                      <Metric label="Tokens" value="N/A" muted />
                    ) : (
                      <>
                        <Metric label="Tokens in" value={formatCompactNumber(model.promptTokens ?? 0)} />
                        <Metric label="Tokens out" value={formatCompactNumber(model.completionTokens ?? 0)} />
                      </>
                    )}
                    <Metric
                      label="Provider cost"
                      value={cost.text}
                      muted={!cost.available}
                    />
                  </div>

                  <p className="text-[10px] text-muted-foreground leading-relaxed">
                    {!model.measured
                      ? "Image telemetry is not installed on this deployment (migration 67), so this model's figures are unknown rather than zero."
                      : isImage
                        ? "Image assets have no text-token figures; cost is provider-reported per output image."
                        : "Tokens are the provider's persisted totals; cost is provider-reported only."}
                  </p>
                </div>
              );
            })}
          </div>
        )}
      </SectionCard>

      {/* ── Per-model breakdown ───────────────────────────────────────────── */}
      <SectionCard
        title="Usage by model"
        description="Every row is a model that actually ran generations in this window. Rows for models outside the active registry are kept and marked legacy."
      >
        {loading && !data ? (
          <LoadingBlock label="Reading usage" />
        ) : models.length === 0 ? (
          <EmptyBlock
            title="No generation runs in this window"
            detail="No model has run a generation in the selected period. That is an empty window, not an error."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
              <thead>
                <tr className="border-b border-[var(--clay-line)] text-muted-foreground font-semibold uppercase text-[10px]">
                  <th className="pb-3">Model</th>
                  <th className="pb-3 text-right">Runs</th>
                  <th className="pb-3 text-right">Completed</th>
                  <th className="pb-3 text-right">Failed</th>
                  <th className="pb-3 text-right">Tokens</th>
                  <th className="pb-3 text-right">Cost</th>
                  <th className="pb-3 text-right">Run duration p50</th>
                  <th className="pb-3 text-right">p95</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--clay-line)]">
                {models.map((row) => {
                  const rowCost = costDisplay({
                    costUsd: row.costUsd,
                    costKnownRuns: row.costKnownRuns,
                    costUnknownRuns: row.costUnknownRuns,
                  });
                  return (
                    <tr key={row.model} className="hover:bg-[var(--clay-sunken)] transition-colors">
                      <td className="py-3 font-mono font-semibold text-foreground">
                        <span className="inline-flex items-center gap-1.5">
                          {row.model}
                          {row.active === false ? <Badge tone="neutral">legacy</Badge> : null}
                        </span>
                      </td>
                      <td className="py-3 text-right font-mono">{row.requests.toLocaleString()}</td>
                      <td className="py-3 text-right font-mono text-success">
                        {row.completed.toLocaleString()}
                      </td>
                      <td className="py-3 text-right font-mono">
                        {row.failed > 0 ? (
                          <span className="text-warning-subtle-foreground">
                            {row.failed.toLocaleString()}
                          </span>
                        ) : (
                          "0"
                        )}
                      </td>
                      <td className="py-3 text-right font-mono text-muted-foreground">
                        {formatCompactNumber(row.tokens)}
                      </td>
                      <td
                        className={`py-3 text-right font-mono ${
                          rowCost.available ? "text-foreground" : "text-muted-foreground"
                        }`}
                      >
                        {rowCost.text}
                      </td>
                      <td className="py-3 text-right font-mono text-muted-foreground">
                        {formatSeconds(row.durationP50)}
                      </td>
                      <td className="py-3 text-right font-mono text-muted-foreground">
                        {formatSeconds(row.durationP95)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      {/* ── Image generation ──────────────────────────────────────────────── */}
      <SectionCard
        title="Image generation"
        description="One row per generated image asset, with the provider-reported cost. Image assets have no text-token figures."
      >
        {!data ? (
          <LoadingBlock label="Reading image usage" />
        ) : !data.image.available ? (
          <EmptyBlock
            title="Image telemetry is not installed"
            detail="The admin_image_usage aggregate (migration 67) is not present on this deployment, so image figures cannot be read. This is a missing installation, not zero image usage."
          />
        ) : data.image.models.length === 0 ? (
          <EmptyBlock
            title="No images in this window"
            detail="No image asset was created in the selected period. That is an empty window, not an error."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
              <thead>
                <tr className="border-b border-[var(--clay-line)] text-muted-foreground font-semibold uppercase text-[10px]">
                  <th className="pb-3">Model</th>
                  <th className="pb-3 text-right">Images</th>
                  <th className="pb-3 text-right">Ready</th>
                  <th className="pb-3 text-right">Failed</th>
                  <th className="pb-3 text-right">Cost</th>
                  <th className="pb-3 text-right">Cost known</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--clay-line)]">
                {data.image.models.map((row) => {
                  const rowCost = costDisplay({
                    costUsd: row.costUsd,
                    costKnownRuns: row.costKnownAssets,
                    costUnknownRuns: row.costUnknownAssets,
                  });
                  return (
                    <tr key={row.model} className="hover:bg-[var(--clay-sunken)] transition-colors">
                      <td className="py-3 font-mono font-semibold text-foreground">
                        <span className="inline-flex items-center gap-1.5">
                          {row.label ?? row.model}
                          {row.active === false ? <Badge tone="neutral">legacy</Badge> : null}
                        </span>
                      </td>
                      <td className="py-3 text-right font-mono">{row.requests.toLocaleString()}</td>
                      <td className="py-3 text-right font-mono text-success">
                        {row.ready.toLocaleString()}
                      </td>
                      <td className="py-3 text-right font-mono">
                        {row.failed > 0 ? (
                          <span className="text-warning-subtle-foreground">
                            {row.failed.toLocaleString()}
                          </span>
                        ) : (
                          "0"
                        )}
                      </td>
                      <td
                        className={`py-3 text-right font-mono ${
                          rowCost.available ? "text-foreground" : "text-muted-foreground"
                        }`}
                      >
                        {rowCost.text}
                      </td>
                      <td className="py-3 text-right font-mono text-muted-foreground">
                        {row.costKnownAssets.toLocaleString()} / {row.requests.toLocaleString()}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </SectionCard>

      {/* ── Historical models ─────────────────────────────────────────────── */}
      {legacyModels.length > 0 ? (
        <SectionCard
          title="Historical models"
          description="Usage recorded under model ids that are no longer part of the active two-model architecture. Kept for audit; never counted as active."
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
              <thead>
                <tr className="border-b border-[var(--clay-line)] text-muted-foreground font-semibold uppercase text-[10px]">
                  <th className="pb-3">Model id</th>
                  <th className="pb-3 text-right">Runs</th>
                  <th className="pb-3 text-right">Completed</th>
                  <th className="pb-3 text-right">Failed</th>
                  <th className="pb-3 text-right">Tokens</th>
                  <th className="pb-3 text-right">Cost</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--clay-line)]">
                {legacyModels.map((row) => {
                  const rowCost = costDisplay({
                    costUsd: row.costUsd,
                    costKnownRuns: row.costKnownRuns,
                    costUnknownRuns: row.costUnknownRuns,
                  });
                  return (
                    <tr key={row.model} className="hover:bg-[var(--clay-sunken)] transition-colors">
                      <td className="py-3 font-mono font-semibold text-muted-foreground">
                        <span className="inline-flex items-center gap-1.5">
                          {row.model}
                          <Badge tone="neutral">legacy</Badge>
                        </span>
                      </td>
                      <td className="py-3 text-right font-mono">{row.requests.toLocaleString()}</td>
                      <td className="py-3 text-right font-mono">{row.completed.toLocaleString()}</td>
                      <td className="py-3 text-right font-mono">{row.failed.toLocaleString()}</td>
                      <td className="py-3 text-right font-mono text-muted-foreground">
                        {formatCompactNumber(row.tokens)}
                      </td>
                      <td className="py-3 text-right font-mono text-muted-foreground">
                        {rowCost.text}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </SectionCard>
      ) : null}

      {/* ── Per-attempt metering ──────────────────────────────────────────── */}
      <SectionCard
        title="Provider attempts"
        description="Per-attempt token and cost metering written by the credit engine."
        actions={
          <SearchField
            value={attemptSearch}
            onChange={(value) => {
              setAttemptSearch(value);
              setAttemptPage(0);
            }}
            placeholder="Filter this page by model, provider, role…"
            className="w-full sm:w-64"
          />
        }
      >
        {!data ? (
          <LoadingBlock label="Reading attempts" />
        ) : !data.attemptsAvailable ? (
          <EmptyBlock
            title="Per-attempt metering is not installed"
            detail="The ai_usage_attempts table does not exist on this deployment, so there is no attempt-level data to show. The run-level figures above are unaffected."
          />
        ) : attempts.length === 0 ? (
          <EmptyBlock
            title="No attempt rows in this window"
            detail="The metering table exists but recorded no attempt in the selected period."
          />
        ) : (
          <div className="space-y-3">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs [&_th]:pr-4 [&_td]:pr-4 [&_th:last-child]:pr-0 [&_td:last-child]:pr-0">
                <thead>
                  <tr className="border-b border-[var(--clay-line)] text-muted-foreground font-semibold uppercase text-[10px]">
                    <th className="pb-3">Recorded</th>
                    <th className="pb-3">Model</th>
                    <th className="pb-3">Role</th>
                    <th className="pb-3 text-right">Attempt</th>
                    <th className="pb-3">Request</th>
                    <th className="pb-3 text-right">Latency</th>
                    <th className="pb-3 text-right">Tokens in</th>
                    <th className="pb-3 text-right">Tokens out</th>
                    <th className="pb-3 text-right">Cost</th>
                    <th className="pb-3 text-center">Cost source</th>
                    <th className="pb-3 text-center">Usage</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--clay-line)]">
                  {attemptSlice.map((row) => (
                    <AttemptRow key={row.id} row={row} />
                  ))}
                </tbody>
              </table>
            </div>
            <Pagination
              page={attemptPage}
              pageSize={ATTEMPT_PAGE_SIZE}
              total={visibleAttempts.length}
              onPageChange={setAttemptPage}
            />
            <p className="text-[11px] text-muted-foreground">
              Showing the most recent {attempts.length} attempt rows returned for this window.
            </p>
          </div>
        )}
      </SectionCard>

      {error && data && (
        <p className="text-[11px] text-warning-subtle-foreground">
          Showing the last successful read. The newest refresh failed: {error}
        </p>
      )}
    </AdminShell>
  );
}

function AttemptRow({ row }: { row: AdminAiUsageAttemptRow }) {
  /**
   * ⚠️ THREE DISTINCT COST STATES, NOT TWO. A provider-reported cost, a
   * rate-card estimate, and no cost at all are different claims; collapsing the
   * last two into "$0.00" is exactly the error this page exists to avoid.
   */
  const costText =
    row.costSource === "provider_reported" && row.actualCostUsd !== null
      ? `$${row.actualCostUsd.toFixed(6)}`
      : row.costSource === "rate_card" && row.estimatedCostUsd !== null
        ? `~$${row.estimatedCostUsd.toFixed(6)}`
        : "unavailable";

  return (
    <tr className="hover:bg-[var(--clay-sunken)] transition-colors">
      <td className="py-3 text-muted-foreground whitespace-nowrap">
        {formatTimestamp(row.createdAt)}
      </td>
      <td className="py-3 font-mono font-semibold text-foreground">{row.model}</td>
      <td className="py-3 text-muted-foreground">{row.role ?? "—"}</td>
      <td className="py-3 text-right font-mono">
        {row.attemptIndex}
        {row.phaseAttempt != null && row.phaseAttempt !== row.attemptIndex ? (
          <span className="block text-[10px] text-muted-foreground">
            phase {row.phaseAttempt}
          </span>
        ) : null}
      </td>
      <td className="py-3 font-mono text-[11px] text-muted-foreground">
        <span className="block max-w-[13rem] truncate">
          {row.generationId ?? row.responseId ?? row.providerRequestId ?? "—"}
        </span>
        <span className="block text-[10px]">
          {row.upstreamProvider ?? "upstream unknown"}
          {row.stage ? ` · ${row.stage}` : ""}
          {row.batchIndex != null ? ` · batch ${row.batchIndex}` : ""}
          {row.maxTokens != null ? ` · ${row.maxTokens.toLocaleString()} max` : ""}
        </span>
      </td>
      <td className="py-3 text-right font-mono text-muted-foreground">
        {row.latencyMs == null ? "—" : `${(row.latencyMs / 1000).toFixed(2)}s`}
      </td>
      <td className="py-3 text-right font-mono text-muted-foreground">
        {row.promptTokens === null ? "—" : row.promptTokens.toLocaleString()}
      </td>
      <td className="py-3 text-right font-mono text-muted-foreground">
        {row.completionTokens === null ? "—" : row.completionTokens.toLocaleString()}
      </td>
      <td
        className={`py-3 text-right font-mono ${
          row.costSource === "unavailable" ? "text-muted-foreground" : "text-foreground"
        }`}
      >
        {costText}
      </td>
      <td className="py-3 text-center">
        <Badge
          tone={
            row.costSource === "provider_reported"
              ? "positive"
              : row.costSource === "rate_card"
                ? "warning"
                : "neutral"
          }
        >
          {row.costSource === "provider_reported"
            ? "provider"
            : row.costSource === "rate_card"
              ? "rate card"
              : "none"}
        </Badge>
      </td>
      <td className="py-3 text-center">
        <Badge tone={row.usageSource === "provider" ? "positive" : "neutral"}>
          {row.usageSource === "provider" ? "measured" : "unavailable"}
        </Badge>
      </td>
    </tr>
  );
}

/** One labelled figure inside an approved-model card. */
function Metric({
  label,
  value,
  muted = false,
  tone,
}: {
  label: string;
  value: string;
  muted?: boolean;
  tone?: "warning";
}) {
  return (
    <div className="rounded-lg bg-card border border-[var(--clay-line)] px-2.5 py-1.5">
      <span className="block text-[10px] uppercase font-bold tracking-wider text-muted-foreground">
        {label}
      </span>
      <span
        className={`font-mono font-semibold ${
          tone === "warning"
            ? "text-warning-subtle-foreground"
            : muted
              ? "text-muted-foreground"
              : "text-foreground"
        }`}
      >
        {value}
      </span>
    </div>
  );
}
