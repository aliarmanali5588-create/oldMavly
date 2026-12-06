"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  ArrowUpDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  FolderOpen,
  LayoutGrid,
  Loader2,
  MoreVertical,
  Plus,
  Search,
  Table as TableIcon,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { vcaasApi } from "@/lib/vcaas";
import type { ProjectType, VcaasProjectSummary } from "@/lib/vcaas-types";
import type { ProfileSummary } from "@/lib/user-profile";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import {
  AndroidProjectPlaceholder,
  ProjectPreview,
} from "@/components/dashboard/ProjectPreview";
import {
  displayProjectName,
  formatProjectDate,
  notifyDashboardRefresh,
  projectTimestamp,
} from "@/lib/dashboard/project-display";
import {
  CloneProjectDialog,
  ExportProjectDialog,
} from "@/components/workspace/ProjectTransferDialogs";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";

type ViewMode = "cards" | "table";
type SortKey = "date-desc" | "date-asc" | "name-asc" | "name-desc";

const PAGE_SIZE = 20;
const VIEW_MODE_KEY = "vibebuild:dashboard-view";
const PROJECT_TYPE_MODE_KEY = "mavly:dashboard-project-type";

export function AllWebsitesView({ profile }: { profile: ProfileSummary }) {
  const router = useRouter();
  const [projects, setProjects] = useState<VcaasProjectSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [promptMode, setPromptMode] = useState<ProjectType>("website");
  const [projectTypeModeReady, setProjectTypeModeReady] = useState(false);
  const [projectLoadError, setProjectLoadError] = useState<string | null>(null);
  const projectListRequestRef = useRef(0);

  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [exportTarget, setExportTarget] = useState<string | null>(null);
  const [cloneTarget, setCloneTarget] = useState<string | null>(null);

  const [search, setSearch] = useState("");
  const [sortKey, setSortKey] = useState<SortKey>("date-desc");
  const [viewMode, setViewMode] = useState<ViewMode | null>(null);
  const [page, setPage] = useState(1);

  const takenNames = useMemo(
    () => new Set(projects.map((p) => p.projectId)),
    [projects],
  );

  const fetchData = useCallback(async (projectType: ProjectType) => {
    const requestId = ++projectListRequestRef.current;
    setLoading(true);
    setProjects([]);
    setProjectLoadError(null);
    try {
      const res = await vcaasApi.projects.list({ projectType });
      if (requestId !== projectListRequestRef.current) return;
      if (res.ok && res.data) {
        const list = Array.isArray(res.data) ? res.data : [];
        list.sort((a, b) => projectTimestamp(b) - projectTimestamp(a));
        setProjects(list);
      } else {
        setProjectLoadError(res.error || "Could not load websites.");
      }
    } catch (err) {
      if (requestId === projectListRequestRef.current) {
        setProjectLoadError(err instanceof Error ? err.message : "Could not load websites.");
      }
    } finally {
      if (requestId === projectListRequestRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    try {
      const stored = localStorage.getItem(PROJECT_TYPE_MODE_KEY);
      if (stored === "website") setPromptMode(stored);
    } catch {
      /* ignore */
    } finally {
      setProjectTypeModeReady(true);
    }
  }, []);

  useEffect(() => {
    if (!projectTypeModeReady) return;
    void fetchData(promptMode);
    return () => {
      projectListRequestRef.current += 1;
    };
  }, [fetchData, projectTypeModeReady, promptMode]);

  const refreshProjects = useCallback(
    () => fetchData(promptMode),
    [fetchData, promptMode],
  );

  useEffect(() => {
    const stored = typeof window !== "undefined" ? localStorage.getItem(VIEW_MODE_KEY) : null;
    if (stored === "cards" || stored === "table") setViewMode(stored);
  }, []);

  useEffect(() => {
    if (loading || viewMode !== null) return;
    const stored = typeof window !== "undefined" ? localStorage.getItem(VIEW_MODE_KEY) : null;
    if (stored === "cards" || stored === "table") {
      setViewMode(stored);
      return;
    }
    setViewMode(projects.length > 20 ? "table" : "cards");
  }, [loading, viewMode, projects.length]);

  const chooseView = (mode: ViewMode) => {
    setViewMode(mode);
    try {
      localStorage.setItem(VIEW_MODE_KEY, mode);
    } catch {
      /* ignore */
    }
  };

  useEffect(() => {
    setPage(1);
  }, [search, sortKey, viewMode, promptMode]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q
      ? projects.filter(
          (p) =>
            p.projectId.toLowerCase().includes(q) ||
            displayProjectName(p).toLowerCase().includes(q) ||
            (p.description || "").toLowerCase().includes(q),
        )
      : projects;
    return [...list].sort((a, b) => {
      switch (sortKey) {
        case "date-asc":
          return projectTimestamp(a) - projectTimestamp(b);
        case "name-asc":
          return displayProjectName(a).localeCompare(displayProjectName(b));
        case "name-desc":
          return displayProjectName(b).localeCompare(displayProjectName(a));
        case "date-desc":
        default:
          return projectTimestamp(b) - projectTimestamp(a);
      }
    });
  }, [projects, search, sortKey]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const pageItems = useMemo(
    () => filtered.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filtered, safePage],
  );

  const resolvedView: ViewMode = viewMode ?? (projects.length > 20 ? "table" : "cards");

  const confirmDelete = async () => {
    const projectId = deleteTarget;
    if (!projectId) return;
    setDeleting(true);
    const res = await vcaasApi.projects.remove(projectId);
    if (res.ok) {
      setProjects((prev) => prev.filter((p) => p.projectId !== projectId));
      notifyDashboardRefresh();
      toast.success("Website deleted");
    } else {
      toast.error(res.error || "Could not delete website");
    }
    setDeleting(false);
    setDeleteTarget(null);
  };

  return (
    <DashboardShell profile={profile}>
      <div className="min-h-full bg-[var(--surface-subtle)]">
        <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10">
          {/* Header */}
          <div className="flex flex-col gap-4 border-b border-black/[0.06] pb-6 sm:flex-row sm:items-end sm:justify-between">
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-2xl font-semibold tracking-[-0.03em] text-[var(--ink)] sm:text-3xl">
                  All Websites
                </h1>
                <span className="rounded-full bg-black/[0.05] px-2.5 py-0.5 text-xs font-medium tabular-nums text-black/65">
                  {loading ? "…" : filtered.length}
                </span>
              </div>
              <p className="mt-1.5 text-sm text-black/55">
                Browse, duplicate, export, and open your generated sites in Studio.
              </p>
            </div>

            <Link
              href="/dashboard"
              className="inline-flex h-10 shrink-0 items-center justify-center gap-1.5 self-start rounded-full bg-[var(--ink)] px-5 text-xs font-semibold text-white shadow-xs transition-colors duration-150 hover:bg-[var(--primary-mid)] sm:self-auto"
            >
              <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              <span>New website</span>
            </Link>
          </div>

          {/* Search, Sort & View Controls */}
          <div className="mt-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative w-full sm:w-80">
              <Search
                className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-black/40"
                aria-hidden="true"
              />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search websites by name or description..."
                aria-label="Search websites"
                className="h-9.5 w-full rounded-xl border border-black/[0.08] bg-white pr-8 pl-9 text-xs text-[var(--ink)] shadow-xs outline-none placeholder:text-black/40 focus:border-black/25 focus:ring-2 focus:ring-black/[0.06]"
              />
              {search && (
                <button
                  type="button"
                  onClick={() => setSearch("")}
                  aria-label="Clear search"
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 text-black/40 transition-colors hover:text-[var(--ink)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-2">
              <div className="relative">
                <ArrowUpDown
                  className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-black/40"
                  aria-hidden="true"
                />
                <select
                  value={sortKey}
                  onChange={(e) => setSortKey(e.target.value as SortKey)}
                  aria-label="Sort websites"
                  className="h-9.5 cursor-pointer appearance-none rounded-xl border border-black/[0.08] bg-white pr-7 pl-8.5 text-xs font-medium text-[var(--ink)] shadow-xs outline-none focus:border-black/25 focus:ring-2 focus:ring-black/[0.06]"
                >
                  <option value="date-desc">Newest first</option>
                  <option value="date-asc">Oldest first</option>
                  <option value="name-asc">Name A–Z</option>
                  <option value="name-desc">Name Z–A</option>
                </select>
              </div>

              <div className="flex items-center rounded-xl border border-black/[0.08] bg-[#F4F5F7] p-0.5">
                <button
                  type="button"
                  onClick={() => chooseView("cards")}
                  title="Card view"
                  aria-label="Card view"
                  className={`flex h-8 w-8 items-center justify-center rounded-lg transition-all ${
                    resolvedView === "cards"
                      ? "bg-white text-[var(--ink)] shadow-xs"
                      : "text-black/45 hover:text-[var(--ink)]"
                  }`}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  onClick={() => chooseView("table")}
                  title="Table view"
                  aria-label="Table view"
                  className={`flex h-8 w-8 items-center justify-center rounded-lg transition-all ${
                    resolvedView === "table"
                      ? "bg-white text-[var(--ink)] shadow-xs"
                      : "text-black/45 hover:text-[var(--ink)]"
                  }`}
                >
                  <TableIcon className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* Content States */}
          <div className="mt-6">
            {loading ? (
              <div aria-live="polite" className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                {[1, 2, 3, 4, 5, 6].map((i) => (
                  <Skeleton key={i} className="h-60 rounded-2xl" />
                ))}
              </div>
            ) : projectLoadError ? (
              <div
                role="alert"
                className="rounded-2xl border border-destructive/20 bg-destructive-subtle px-5 py-10 text-center"
              >
                <p className="text-sm font-medium text-destructive-subtle-foreground">
                  {projectLoadError}
                </p>
                <button
                  type="button"
                  onClick={() => void refreshProjects()}
                  className="mt-3 text-sm font-semibold text-destructive-subtle-foreground underline underline-offset-2"
                >
                  Retry
                </button>
              </div>
            ) : projects.length === 0 ? (
              <div className="rounded-2xl border border-black/[0.07] bg-white px-6 py-16 text-center shadow-xs">
                <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-[var(--tint)] text-[var(--ink)]">
                  <FolderOpen className="h-5 w-5" aria-hidden="true" />
                </div>
                <h2 className="mt-4 text-base font-semibold text-[var(--ink)]">No websites yet</h2>
                <p className="mx-auto mt-1.5 max-w-md text-sm text-black/55">
                  Describe what you want to create on Home and Mavly will design and assemble your
                  first website.
                </p>
                <Link
                  href="/dashboard"
                  className="mt-5 inline-flex h-10 items-center gap-2 rounded-full bg-[var(--ink)] px-5 text-xs font-semibold text-white transition-colors hover:bg-[var(--primary-mid)]"
                >
                  <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Create your first website</span>
                </Link>
              </div>
            ) : filtered.length === 0 ? (
              <div className="rounded-2xl border border-black/[0.06] bg-white py-16 text-center text-black/55">
                <Search className="mx-auto mb-2.5 h-7 w-7 text-black/30" aria-hidden="true" />
                <p className="text-sm font-medium text-[var(--ink)]">
                  No websites match &ldquo;{search}&rdquo;
                </p>
                <p className="mt-1 text-xs text-black/50">
                  Try clearing your filter or searching with another keyword.
                </p>
              </div>
            ) : resolvedView === "cards" ? (
              <div className="grid gap-5 sm:grid-cols-2 lg:grid-cols-3">
                {pageItems.map((p) => {
                  const name = displayProjectName(p);
                  const updated = formatProjectDate(p);
                  return (
                    <Link
                      key={p.projectId}
                      href={`/project/${p.projectId}`}
                      className="group block h-full"
                    >
                      <div className="flex h-full flex-col overflow-hidden rounded-2xl border border-black/[0.07] bg-white shadow-[0_2px_10px_-4px_rgba(0,8,18,0.06)] transition-all duration-200 hover:-translate-y-0.5 hover:border-black/[0.15] hover:shadow-[0_18px_40px_-14px_rgba(0,8,18,0.14)]">
                        <div className="relative aspect-[16/10] overflow-hidden border-b border-black/[0.05]">
                          {p.projectType === "android" ? (
                            <AndroidProjectPlaceholder isRow={false} />
                          ) : (
                            <ProjectPreview project={p} />
                          )}
                          <div className="pointer-events-none absolute inset-0 flex items-end justify-end bg-gradient-to-t from-black/15 via-transparent to-transparent p-3 opacity-0 transition-opacity duration-200 group-hover:opacity-100">
                            <span className="inline-flex items-center gap-1 rounded-full bg-white/95 px-2.5 py-1 text-[11px] font-semibold text-[var(--ink)] shadow-sm backdrop-blur-sm">
                              <span>Open Studio</span>
                              <ArrowRight className="h-3 w-3" aria-hidden="true" />
                            </span>
                          </div>
                        </div>

                        <div className="flex flex-1 flex-col justify-between p-4">
                          <div>
                            <div className="flex items-start justify-between gap-2">
                              <h2
                                className="flex-1 truncate text-sm font-semibold tracking-tight text-[var(--ink)]"
                                title={name}
                              >
                                {name}
                              </h2>
                              {p.projectType === "android" && (
                                <span className="shrink-0 rounded-full bg-black/[0.05] px-2 py-0.5 text-[10px] font-medium text-black/60">
                                  Android
                                </span>
                              )}
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button
                                    onClick={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                    }}
                                    title="Website options"
                                    aria-label={`Options for ${name}`}
                                    className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-black/45 transition-colors hover:bg-black/[0.05] hover:text-[var(--ink)]"
                                  >
                                    <MoreVertical className="h-3.5 w-3.5" />
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent
                                  align="end"
                                  className="w-48"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <DropdownMenuItem
                                    className="cursor-pointer"
                                    onSelect={(e) => {
                                      e.preventDefault();
                                      setCloneTarget(p.projectId);
                                    }}
                                  >
                                    <Copy className="mr-2 h-3.5 w-3.5" /> Duplicate
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    className="cursor-pointer"
                                    onSelect={(e) => {
                                      e.preventDefault();
                                      setExportTarget(p.projectId);
                                    }}
                                  >
                                    <Upload className="mr-2 h-3.5 w-3.5" /> Export…
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    className="cursor-pointer text-destructive focus:bg-destructive-subtle focus:text-destructive"
                                    onSelect={(e) => {
                                      e.preventDefault();
                                      setDeleteTarget(p.projectId);
                                    }}
                                  >
                                    <Trash2 className="mr-2 h-3.5 w-3.5" /> Delete
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </div>
                            <p className="mt-1 line-clamp-1 text-xs text-black/55">
                              {p.description || "Custom AI-generated website"}
                            </p>
                          </div>

                          <div className="mt-3.5 flex items-center justify-between border-t border-black/[0.05] pt-2.5 text-[11px] text-black/45">
                            <span>{updated ? `Updated ${updated}` : ""}</span>
                            <ArrowRight
                              className="h-3.5 w-3.5 text-black/30 transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--ink)]"
                              aria-hidden="true"
                            />
                          </div>
                        </div>
                      </div>
                    </Link>
                  );
                })}
              </div>
            ) : (
              <div className="overflow-hidden rounded-2xl border border-black/[0.07] bg-white shadow-xs">
                <div className="overflow-x-auto">
                  <table className="w-full text-left">
                    <thead>
                      <tr className="border-b border-black/[0.06] bg-[#FAFAFB] text-[11px] font-semibold tracking-wider text-black/45 uppercase">
                        <th className="w-18 px-4 py-3">Preview</th>
                        <th className="px-3 py-3">Website</th>
                        <th className="hidden px-3 py-3 md:table-cell">Description</th>
                        <th className="px-3 py-3 whitespace-nowrap">Updated</th>
                        <th className="w-12 px-4 py-3" />
                      </tr>
                    </thead>
                    <tbody>
                      {pageItems.map((p) => {
                        const name = displayProjectName(p);
                        return (
                          <tr
                            key={p.projectId}
                            onClick={() => router.push(`/project/${p.projectId}`)}
                            className="group cursor-pointer border-b border-black/[0.05] transition-colors last:border-0 hover:bg-[#F8FAFC]"
                          >
                            <td className="px-4 py-2.5">
                              <div className="relative aspect-[16/10] w-14 overflow-hidden rounded-lg border border-black/[0.08]">
                                {p.projectType === "android" ? (
                                  <AndroidProjectPlaceholder isRow />
                                ) : (
                                  <ProjectPreview project={p} variant="row" />
                                )}
                              </div>
                            </td>
                            <td className="px-3 py-2.5">
                              <span
                                className="text-sm font-semibold text-[var(--ink)]"
                                title={name}
                              >
                                {name}
                              </span>
                              {p.projectType === "android" && (
                                <span className="ml-2 rounded-full bg-black/[0.05] px-2 py-0.5 text-[10px] font-medium text-black/60">
                                  Android
                                </span>
                              )}
                            </td>
                            <td className="hidden px-3 py-2.5 md:table-cell">
                              <span className="line-clamp-1 max-w-[300px] text-xs text-black/55">
                                {p.description || "No description"}
                              </span>
                            </td>
                            <td className="px-3 py-2.5 whitespace-nowrap">
                              <span className="text-xs text-black/50">
                                {formatProjectDate(p)}
                              </span>
                            </td>
                            <td className="px-4 py-2.5 text-right">
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button
                                    onClick={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                    }}
                                    title="Website options"
                                    aria-label={`Options for ${name}`}
                                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-black/45 transition-colors hover:bg-black/[0.05] hover:text-[var(--ink)]"
                                  >
                                    <MoreVertical className="h-3.5 w-3.5" />
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent
                                  align="end"
                                  className="w-48"
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <DropdownMenuItem
                                    className="cursor-pointer"
                                    onSelect={(e) => {
                                      e.preventDefault();
                                      setCloneTarget(p.projectId);
                                    }}
                                  >
                                    <Copy className="mr-2 h-3.5 w-3.5" /> Duplicate
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    className="cursor-pointer"
                                    onSelect={(e) => {
                                      e.preventDefault();
                                      setExportTarget(p.projectId);
                                    }}
                                  >
                                    <Upload className="mr-2 h-3.5 w-3.5" /> Export…
                                  </DropdownMenuItem>
                                  <DropdownMenuItem
                                    className="cursor-pointer text-destructive focus:bg-destructive-subtle focus:text-destructive"
                                    onSelect={(e) => {
                                      e.preventDefault();
                                      setDeleteTarget(p.projectId);
                                    }}
                                  >
                                    <Trash2 className="mr-2 h-3.5 w-3.5" /> Delete
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Pagination */}
            {!loading && !projectLoadError && filtered.length > PAGE_SIZE && (
              <div className="mt-7 flex items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={safePage <= 1}
                  aria-label="Previous page"
                  className="flex h-8.5 w-8.5 items-center justify-center rounded-xl border border-black/[0.08] bg-white text-black/65 transition-colors hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <span className="px-2 text-xs font-medium text-black/55">
                  Page {safePage} of {totalPages}
                </span>
                <button
                  type="button"
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  disabled={safePage >= totalPages}
                  aria-label="Next page"
                  className="flex h-8.5 w-8.5 items-center justify-center rounded-xl border border-black/[0.08] bg-white text-black/65 transition-colors hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-35"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Delete confirmation modal */}
      <Dialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <DialogContent className="overflow-hidden border-[var(--border)] bg-card p-0 shadow-[var(--shadow-md)] sm:max-w-md">
          <div className="border-b border-[var(--border)] px-6 pt-6 pb-5">
            <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--border)] bg-[var(--muted)] shadow-[var(--shadow-xs)]">
              <AlertTriangle className="h-7 w-7 text-destructive" />
            </div>
            <DialogHeader className="mt-4">
              <DialogTitle className="text-center text-lg font-semibold text-foreground">
                Delete this website?
              </DialogTitle>
            </DialogHeader>
          </div>

          <div className="space-y-4 px-6 py-5">
            <p className="text-center text-sm leading-relaxed text-muted-foreground">
              You&rsquo;re about to permanently delete{" "}
              <span className="font-mono font-semibold break-all text-foreground">
                {deleteTarget}
              </span>
              .
            </p>
            <div className="flex items-start gap-2.5 rounded-xl border border-destructive/25 bg-destructive-subtle p-3 text-xs text-destructive-subtle-foreground">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                This action is <strong>irreversible</strong>. Once deleted, the website and
                all its files cannot be recovered.
              </span>
            </div>

            <div className="flex gap-2.5 pt-1">
              <Button
                variant="outline"
                className="flex-1"
                onClick={() => setDeleteTarget(null)}
                disabled={deleting}
              >
                Cancel
              </Button>
              <Button
                className="flex-1 bg-destructive text-white hover:bg-destructive/90"
                onClick={confirmDelete}
                disabled={deleting}
              >
                {deleting ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Deleting...
                  </>
                ) : (
                  <>
                    <Trash2 className="mr-2 h-4 w-4" /> Delete forever
                  </>
                )}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <ExportProjectDialog
        open={exportTarget !== null}
        onOpenChange={(open) => {
          if (!open) setExportTarget(null);
        }}
        projectId={exportTarget ?? ""}
      />
      <CloneProjectDialog
        open={cloneTarget !== null}
        onOpenChange={(open) => {
          if (!open) setCloneTarget(null);
        }}
        projectId={cloneTarget ?? ""}
        projectType={
          projects.find((project) => project.projectId === cloneTarget)?.projectType ??
          "website"
        }
        takenNames={takenNames}
        onCloned={() => {
          notifyDashboardRefresh();
          void refreshProjects();
        }}
      />
    </DashboardShell>
  );
}
