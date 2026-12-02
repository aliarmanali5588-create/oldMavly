"use client";

import React from "react";
import Link from "next/link";
import {
  ArrowRight,
  Clock,
  RefreshCw,
  Sparkles,
  Terminal,
} from "lucide-react";

import { formatDuration, generationStatusLabel } from "@/lib/admin/overview";
import type { AdminGenerationFilter, AdminGenerationRow } from "@/lib/admin/types";
import { useAdminGenerations, useDebouncedValue } from "./useAdminLiveData";
import { DetailRow, Modal, SearchField, SegmentedFilter, Badge } from "./console-ui";

const PAGE_SIZE = 10;

const FILTERS: ReadonlyArray<{ id: Exclude<AdminGenerationFilter, "queued">; label: string }> = [
  { id: "all", label: "All" },
  { id: "completed", label: "Completed" },
  { id: "running", label: "Running" },
  { id: "failed", label: "Failed" },
];

const timestampFormat = new Intl.DateTimeFormat("en-IN", {
  dateStyle: "medium",
  timeStyle: "short",
});

function formatTimestamp(value: string | null): string {
  if (!value) return "—";
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return "—";
  return timestampFormat.format(new Date(parsed));
}

/**
 * ⚠️ THIS USED TO DISAGREE WITH THE GENERATION MONITOR.
 *
 * The dashboard widget painted `queued` amber and `running` neutral, while
 * `generation-monitor/page.tsx` painted `running` amber and `queued` neutral —
 * the same run read two different ways depending on which page you were on.
 * Both now use the monitor's mapping, and both render through the shared
 * `Badge` so the pill geometry matches the rest of the console.
 */
const STATUS_TONE: Record<
  AdminGenerationRow["status"],
  "positive" | "warning" | "neutral" | "danger"
> = {
  completed: "positive",
  running: "warning",
  queued: "neutral",
  failed: "danger",
  cancelled: "neutral",
  interrupted: "danger",
};

function StatusBadge({ status }: { status: AdminGenerationRow["status"] }) {
  return <Badge tone={STATUS_TONE[status]}>{generationStatusLabel(status)}</Badge>;
}

/**
 * Live generation stream. Search, status filtering and pagination run in SQL
 * (`admin_generation_stream`); nothing is filtered from a fully fetched table.
 * There is no admin-authorized retry endpoint in this repository, so no retry
 * control is rendered rather than faking one.
 */
export function GenerationsTable() {
  const [searchInput, setSearchInput] = React.useState("");
  const search = useDebouncedValue(searchInput.trim(), 350);
  const [status, setStatus] = React.useState<Exclude<AdminGenerationFilter, "queued">>("all");
  const [page, setPage] = React.useState(0);
  const [selected, setSelected] = React.useState<AdminGenerationRow | null>(null);
  // `Date.now()` during SSR would differ from the client render; running-job
  // durations are therefore shown only after mount. Finished jobs use persisted
  // timestamps and are deterministic.
  const [now, setNow] = React.useState<number | null>(null);

  React.useEffect(() => {
    setPage(0);
  }, [search, status]);

  React.useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  const { data, loading, error, refresh } = useAdminGenerations({
    status,
    search,
    page,
    pageSize: PAGE_SIZE,
  });

  // Bounded polling only while the tab is visible; the interval is cleared on
  // unmount and never stacks because `refresh` is stable.
  React.useEffect(() => {
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 30_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const rows = data?.rows ?? [];
  const total = data?.total ?? 0;
  const start = total === 0 ? 0 : (data?.offset ?? 0) + 1;
  const end = Math.min((data?.offset ?? 0) + rows.length, total);

  const durationFor = (run: AdminGenerationRow): string =>
    run.finishedAt
      ? formatDuration(run.startedAt, run.finishedAt)
      : now === null
        ? "—"
        : formatDuration(run.startedAt, null, now);

  return (
    <div className="bg-card rounded-2xl p-5 sm:p-6 border border-[var(--clay-line)] shadow-[var(--clay-elev-1)] space-y-4">
      {/* ── Table Header Controls ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[var(--clay-line)]">
        <div>
          <div className="flex items-center gap-2">
            <div className="p-1.5 rounded-lg bg-[var(--clay-sunken)] text-foreground border border-[var(--clay-line)] shadow-[var(--clay-well-1)]">
              <Sparkles className="w-4 h-4" />
            </div>
            <h2 className="text-base font-bold text-foreground">Generation Operations Stream</h2>
          </div>
          <p className="text-xs text-muted-foreground mt-0.5">
            Durable generation runs across all projects · live records
          </p>
        </div>

        <div className="flex items-center gap-3 self-start sm:self-auto">
          <button
            type="button"
            onClick={refresh}
            disabled={loading}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-muted-foreground hover:text-foreground disabled:opacity-40 transition-colors"
            title="Refresh run list"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? "animate-spin" : ""}`} />
            <span>Refresh</span>
          </button>
          <Link
            href="/adminsh/generation-monitor"
            className="text-xs font-bold text-foreground hover:underline inline-flex items-center gap-1"
          >
            <span>Open Full Monitor</span>
            <ArrowRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      </div>

      {/* ── Filter & Search Toolbar ── */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <SearchField
          value={searchInput}
          onChange={setSearchInput}
          placeholder="Search by project, owner, or model..."
          className="flex-1 max-w-sm"
        />
        <SegmentedFilter<Exclude<AdminGenerationFilter, "queued">>
          options={FILTERS}
          value={status}
          onChange={setStatus}
        />
      </div>

      {/* ── High-Density Data Table ── */}
      <div className="overflow-x-auto rounded-xl border border-[var(--clay-line)] bg-card shadow-[var(--clay-elev-1)]">
        <table className="w-full text-left border-collapse text-xs">
          <thead>
            <tr className="bg-[var(--clay-sunken)] border-b border-[var(--clay-line)] text-muted-foreground font-bold uppercase tracking-wider text-[10px]">
              <th className="py-2.5 px-4">Project</th>
              <th className="py-2.5 px-4">Owner</th>
              <th className="py-2.5 px-4">Model Engine</th>
              <th className="py-2.5 px-4">Status</th>
              <th className="py-2.5 px-4 text-right">Duration</th>
              <th className="py-2.5 px-4">Started</th>
              <th className="py-2.5 px-4 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[var(--clay-line)]">
            {error ? (
              <tr>
                <td colSpan={7} className="py-8 text-center">
                  <p className="text-xs font-semibold text-foreground">The generation stream is unavailable</p>
                  <p className="text-[11px] text-muted-foreground mt-1">{error}</p>
                  <button
                    type="button"
                    onClick={refresh}
                    className="mt-2 inline-flex items-center gap-1 text-[11px] font-semibold text-foreground hover:underline"
                  >
                    <RefreshCw className="w-3 h-3" />
                    Try again
                  </button>
                </td>
              </tr>
            ) : loading && rows.length === 0 ? (
              Array.from({ length: 4 }).map((_, index) => (
                <tr key={index} className="animate-pulse">
                  {Array.from({ length: 7 }).map((__, cell) => (
                    <td key={cell} className="py-3 px-4">
                      <div className="h-3 rounded bg-[var(--clay-sunken)]" />
                    </td>
                  ))}
                </tr>
              ))
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-8 text-center text-muted-foreground">
                  No generation records match the current search and status filter.
                </td>
              </tr>
            ) : (
              rows.map((run) => (
                <tr key={run.id} className="hover:bg-[var(--clay-sunken)] transition-colors">
                  <td className="py-2.5 px-4 max-w-[200px]">
                    <p className="font-bold text-foreground truncate" title={run.projectLabel ?? run.projectId}>
                      {run.projectLabel ?? run.projectId}
                    </p>
                    <p className="text-[10px] text-muted-foreground font-mono truncate">{run.projectId}</p>
                  </td>
                  <td className="py-2.5 px-4 text-muted-foreground max-w-[160px]">
                    <p className="truncate">{run.ownerName}</p>
                    {run.ownerEmail ? (
                      <p className="text-[10px] text-muted-foreground truncate">{run.ownerEmail}</p>
                    ) : null}
                  </td>
                  <td className="py-2.5 px-4 font-mono text-[11px] text-foreground max-w-[180px] truncate">
                    {run.model}
                  </td>
                  <td className="py-2.5 px-4">
                    <StatusBadge status={run.status} />
                  </td>
                  <td className="py-2.5 px-4 text-right font-mono text-muted-foreground tabular-nums">
                    {durationFor(run)}
                  </td>
                  <td className="py-2.5 px-4 text-muted-foreground whitespace-nowrap">
                    <span className="inline-flex items-center gap-1">
                      <Clock className="w-3 h-3" />
                      {now === null ? "—" : formatTimestamp(run.startedAt)}
                    </span>
                  </td>
                  <td className="py-2.5 px-4 text-right">
                    <button
                      type="button"
                      onClick={() => setSelected(run)}
                      className="px-2 py-1 rounded-lg text-[11px] font-semibold text-foreground bg-[var(--clay-sunken)] hover:bg-[var(--clay-sunken-deep)] transition-colors"
                    >
                      Inspect
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* ── Pagination ── */}
      <div className="flex flex-col sm:flex-row items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="font-mono tabular-nums">
          {loading ? "Loading…" : total === 0 ? "No records" : `${start}–${end} of ${total}`}
        </span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setPage((current) => Math.max(0, current - 1))}
            disabled={page === 0 || loading}
            className="h-7 px-2.5 rounded-lg border border-[var(--clay-line)] font-semibold text-foreground hover:bg-[var(--clay-sunken)] disabled:opacity-40 disabled:cursor-not-allowed shadow-[var(--clay-well-1)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
          >
            Previous
          </button>
          <button
            type="button"
            onClick={() => setPage((current) => current + 1)}
            disabled={loading || end >= total}
            className="h-7 px-2.5 rounded-lg border border-[var(--clay-line)] font-semibold text-foreground hover:bg-[var(--clay-sunken)] disabled:opacity-40 disabled:cursor-not-allowed shadow-[var(--clay-well-1)] transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-primary"
          >
            Next
          </button>
        </div>
      </div>

      {/* ── Inspection Modal (metadata only) ── */}
      {selected ? (
        <Modal
          title={selected.projectLabel ?? selected.projectId}
          icon={<Terminal className="w-4 h-4 text-foreground" />}
          onClose={() => setSelected(null)}
          maxWidth="max-w-lg"
        >
          <p className="text-xs text-muted-foreground font-mono truncate -mt-1">
            Run ID: {selected.id}
          </p>

          <div className="space-y-2.5 text-xs bg-[var(--clay-sunken)] p-4 rounded-xl border border-[var(--clay-line)] shadow-[var(--clay-well-1)]">
            <DetailRow label="Status" value={<StatusBadge status={selected.status} />} />
            <DetailRow label="Stage" value={selected.stage} mono />
            <DetailRow label="Owner" value={selected.ownerName} />
            {selected.ownerEmail ? <DetailRow label="Owner email" value={selected.ownerEmail} /> : null}
            <DetailRow label="Project" value={selected.projectId} mono wrap />
            <DetailRow label="Model" value={selected.model} mono wrap />
            <DetailRow label="Duration" value={durationFor(selected)} mono />
            <DetailRow label="Started" value={formatTimestamp(selected.startedAt)} />
            <DetailRow label="Finished" value={formatTimestamp(selected.finishedAt)} />
            <DetailRow
              label="Attempts"
              value={selected.attempts === null ? "—" : String(selected.attempts)}
            />
            <DetailRow
              label="Tokens"
              value={selected.tokens === null ? "Not recorded" : selected.tokens.toLocaleString("en-IN")}
            />
            {selected.errorCode ? (
              <DetailRow label="Error code" value={selected.errorCode} mono wrap />
            ) : null}
          </div>

          <p className="text-[10px] text-muted-foreground flex items-start gap-1.5">
            <Terminal className="w-3 h-3 mt-0.5 shrink-0" />
            <span>
              Metadata only. Prompt text and generated files stay with the project owner. No admin
              retry endpoint exists in this build, so retry is not offered here.
            </span>
          </p>

          <div className="flex justify-end pt-2 border-t border-[var(--clay-line)]">
            <button
              type="button"
              onClick={() => setSelected(null)}
              className="mavly-btn-secondary px-4 py-2 text-xs font-semibold"
            >
              Close
            </button>
          </div>
        </Modal>
      ) : null}
    </div>
  );
}
