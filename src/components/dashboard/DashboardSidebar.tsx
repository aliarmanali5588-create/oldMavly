"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { MavlyLogo } from "@/components/common/MavlyLogo";
import {
  ArrowUpRight,
  BookOpen,
  CreditCard,
  FolderOpen,
  Globe,
  Home,
  LayoutGrid,
  MessageCircle,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Sparkles,
} from "lucide-react";
import { vcaasApi } from "@/lib/vcaas";
import type { ProfileSummary } from "@/lib/user-profile";
import type { VcaasProjectSummary } from "@/lib/vcaas-types";
import type { ConversationList, ConversationRow } from "@/lib/conversations/store";
import {
  DASHBOARD_REFRESH_EVENT,
  displayProjectName,
  projectTimestamp,
} from "@/lib/dashboard/project-display";
import { Sheet, SheetContent, SheetTitle } from "@/components/ui/sheet";
import { ProfileMenu } from "./ProfileMenu";

/**
 * Persistent left navigation sidebar for the Mavly dashboard.
 *
 * Reads the caller's live credits, recently created websites, and conversations
 * from existing endpoints. Strictly light surface palette so it never inherits
 * dark tokens.
 */

const COLLAPSE_STORAGE_KEY = "mavly:dashboard-sidebar-collapsed";
const RECENT_PROJECTS_LIMIT = 5;
const RECENT_CONVERSATIONS_LIMIT = 10;

type CreditRead = {
  loading: boolean;
  available: number | null;
  balance: number | null;
  plan: string;
  canUpgrade: boolean;
};

const INITIAL_CREDITS: CreditRead = {
  loading: true,
  available: null,
  balance: null,
  plan: "free",
  canUpgrade: true,
};

function creditLabel(credits: CreditRead): string {
  if (credits.loading) return "…";
  if (typeof credits.available !== "number") return "—";
  return `${credits.available} left`;
}

function creditProgress(credits: CreditRead): number {
  if (typeof credits.available !== "number") return 0;
  if (typeof credits.balance !== "number" || credits.balance <= 0) return 100;
  const ratio = (credits.available / credits.balance) * 100;
  return Math.max(4, Math.min(100, Math.round(ratio)));
}

function planLabel(plan: string): string {
  const trimmed = plan.trim();
  if (!trimmed) return "Free";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

type NavItem = {
  href: string;
  label: string;
  icon: typeof Home;
  activePrefix?: string;
};

const PRIMARY_ITEMS: NavItem[] = [
  { href: "/dashboard", label: "Home", icon: Home },
  {
    href: "/dashboard/templates",
    label: "Templates",
    icon: LayoutGrid,
    activePrefix: "/dashboard/templates",
  },
  {
    href: "/dashboard/projects",
    label: "All Websites",
    icon: FolderOpen,
    activePrefix: "/dashboard/projects",
  },
];

const SECONDARY_ITEMS: NavItem[] = [
  { href: "/pricing", label: "Pricing", icon: CreditCard },
  { href: "/docs", label: "Documentation", icon: BookOpen },
  { href: "/support", label: "Community", icon: MessageCircle },
];

function deduplicateProjects(items: VcaasProjectSummary[]): VcaasProjectSummary[] {
  const seen = new Set<string>();
  const unique: VcaasProjectSummary[] = [];
  for (const item of items) {
    if (!item?.projectId || seen.has(item.projectId)) continue;
    seen.add(item.projectId);
    unique.push(item);
  }
  unique.sort((a, b) => projectTimestamp(b) - projectTimestamp(a));
  return unique.slice(0, RECENT_PROJECTS_LIMIT);
}

function deduplicateConversations(items: ConversationRow[]): ConversationRow[] {
  const seen = new Set<string>();
  const unique: ConversationRow[] = [];
  for (const item of items) {
    if (!item?.id || seen.has(item.id)) continue;
    seen.add(item.id);
    unique.push(item);
  }
  unique.sort((a, b) => {
    const tA = Date.parse(a.lastMessageAt || a.updatedAt || a.createdAt) || 0;
    const tB = Date.parse(b.lastMessageAt || b.updatedAt || b.createdAt) || 0;
    return tB - tA;
  });
  return unique.slice(0, RECENT_CONVERSATIONS_LIMIT);
}

interface SidebarBodyProps {
  profile: ProfileSummary | null;
  collapsed: boolean;
  onToggleCollapsed?: () => void;
  credits: CreditRead;
  recentProjects: VcaasProjectSummary[];
  conversations: ConversationRow[];
  onNavigate?: () => void;
  showCollapseControl: boolean;
}

function SidebarBody({
  profile,
  collapsed,
  onToggleCollapsed,
  credits,
  recentProjects,
  conversations,
  onNavigate,
  showCollapseControl,
}: SidebarBodyProps) {
  const pathname = usePathname();

  const isActive = (item: NavItem) =>
    item.activePrefix
      ? pathname.startsWith(item.activePrefix)
      : pathname === item.href;

  const primaryClass = (active: boolean) =>
    `group relative flex h-9.5 items-center gap-2.5 rounded-xl px-2.5 text-[13.5px] tracking-[-0.01em] transition-all duration-150 ${
      active
        ? "bg-muted font-semibold text-foreground"
        : "font-medium text-muted-foreground hover:bg-black/[0.035] hover:text-foreground"
    } ${collapsed ? "justify-center px-0" : ""}`;

  const subItemClass = (active: boolean) =>
    `group flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] tracking-[-0.005em] transition-colors duration-150 ${
      active
        ? "bg-[var(--primary-subtle)] font-medium text-foreground"
        : "font-normal text-muted-foreground hover:bg-black/[0.035] hover:text-foreground"
    }`;

  return (
    <div className="flex h-full flex-col bg-[var(--surface-subtle)] text-foreground">
      {/* Brand header */}
      <div
        className={`flex h-14 shrink-0 items-center ${
          collapsed ? "justify-center px-0" : "justify-between px-4"
        }`}
      >
        <Link
          href="/dashboard"
          onClick={onNavigate}
          className="flex min-w-0 items-center select-none transition-opacity hover:opacity-85"
          aria-label="Mavly dashboard"
        >
          <MavlyLogo size="sm" alt="Mavly" priority />
        </Link>
        {showCollapseControl && !collapsed && onToggleCollapsed && (
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-expanded={!collapsed}
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
            className="flex h-7.5 w-7.5 shrink-0 items-center justify-center rounded-lg text-black/45 transition-colors hover:bg-black/[0.05] hover:text-[var(--ink)]"
          >
            <PanelLeftClose className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Expand control when rail is collapsed */}
      {showCollapseControl && collapsed && onToggleCollapsed && (
        <div className="flex shrink-0 justify-center pb-1">
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-expanded={!collapsed}
            aria-label="Expand sidebar"
            title="Expand sidebar"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-black/45 transition-colors hover:bg-black/[0.05] hover:text-[var(--ink)]"
          >
            <PanelLeftOpen className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>
      )}

      <nav
        className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pt-2 pb-3"
        aria-label="Dashboard sections"
      >
        {/* Primary navigation */}
        <div className="flex flex-col gap-0.5">
          {PRIMARY_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isActive(item);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={onNavigate}
                aria-current={active ? "page" : undefined}
                title={collapsed ? item.label : undefined}
                className={primaryClass(active)}
              >
                {active && !collapsed && (
                  <span
                    aria-hidden="true"
                    className="h-4 w-[2.5px] shrink-0 rounded-full bg-[var(--primary)]"
                  />
                )}
                <Icon
                  className={`h-[17px] w-[17px] shrink-0 transition-colors ${
                    active ? "text-[var(--ink)]" : "text-black/45 group-hover:text-black/75"
                  }`}
                  aria-hidden="true"
                />
                {!collapsed && <span className="truncate">{item.label}</span>}
              </Link>
            );
          })}
        </div>

        {/* Dynamic Recently Created Websites (hidden when empty or collapsed) */}
        {!collapsed && recentProjects.length > 0 && (
          <div className="mt-6">
            <div className="mb-1.5 flex items-center justify-between px-2.5">
              <span className="text-[11px] font-medium tracking-wide text-black/40">
                Recently Created
              </span>
              <Link
                href="/dashboard/projects"
                onClick={onNavigate}
                className="text-[11px] font-medium text-black/45 transition-colors hover:text-[var(--ink)]"
              >
                All
              </Link>
            </div>
            <div className="flex flex-col gap-0.5">
              {recentProjects.map((project) => {
                const href = `/project/${encodeURIComponent(project.projectId)}`;
                const name = displayProjectName(project);
                const active = pathname === href;
                return (
                  <Link
                    key={project.projectId}
                    href={href}
                    onClick={onNavigate}
                    title={name}
                    className={subItemClass(active)}
                  >
                    <Globe
                      className={`h-3.5 w-3.5 shrink-0 ${
                        active ? "text-[var(--ink)]" : "text-black/40 group-hover:text-black/65"
                      }`}
                      aria-hidden="true"
                    />
                    <span className="truncate">{name}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        )}

        {/* Dynamic Conversations (hidden when empty or collapsed) */}
        {!collapsed && conversations.length > 0 && (
          <div className="mt-6">
            <div className="mb-1.5 flex items-center justify-between px-2.5">
              <span className="text-[11px] font-medium tracking-wide text-black/40">
                Conversations
              </span>
              <Link
                href="/dashboard/conversation"
                onClick={onNavigate}
                aria-label="New conversation"
                title="New conversation"
                className="flex h-5 w-5 items-center justify-center rounded-md text-black/40 transition-colors hover:bg-black/[0.05] hover:text-[var(--ink)]"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
              </Link>
            </div>
            <div className="flex flex-col gap-0.5">
              {conversations.map((conversation) => {
                const href = `/dashboard/conversation/${conversation.id}`;
                const active =
                  pathname === href || pathname === `/conversation/${conversation.id}`;
                return (
                  <Link
                    key={conversation.id}
                    href={href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    title={conversation.title}
                    className={subItemClass(active)}
                  >
                    <MessageSquare
                      className={`h-3.5 w-3.5 shrink-0 ${
                        active ? "text-[var(--ink)]" : "text-black/40 group-hover:text-black/65"
                      }`}
                      aria-hidden="true"
                    />
                    <span className="truncate">
                      {conversation.title || "Untitled conversation"}
                    </span>
                  </Link>
                );
              })}
            </div>
          </div>
        )}

        {/* Credits + Upgrade */}
        {!collapsed && (
          <div className="mt-auto pt-6">
            <div className="rounded-2xl border border-black/[0.06] bg-white p-3.5 shadow-[0_2px_10px_-6px_rgba(0,8,18,0.08)]">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-black/55">Credits</span>
                <span className="text-xs font-semibold tabular-nums text-[var(--ink)]">
                  {creditLabel(credits)}
                </span>
              </div>
              <div
                className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-black/[0.06]"
                role="progressbar"
                aria-label="Available credits"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={creditProgress(credits)}
              >
                <div
                  className="h-full rounded-full bg-[var(--primary)] transition-[width] duration-500"
                  style={{ width: `${creditProgress(credits)}%` }}
                />
              </div>
              <p className="mt-2.5 text-[11px] leading-relaxed text-black/55">
                {planLabel(credits.plan)} plan · Upgrade for higher limits and faster runs.
              </p>

              <Link
                href="/upgrade"
                onClick={onNavigate}
                className="mt-3 flex h-9 w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--brand-black)] px-3 text-xs font-semibold text-white transition-all duration-150 hover:bg-[var(--primary)]"
              >
                <Sparkles className="h-3.5 w-3.5 text-[var(--ink)]" aria-hidden="true" />
                <span>Upgrade</span>
                <ArrowUpRight className="h-3.5 w-3.5 opacity-75" aria-hidden="true" />
              </Link>
            </div>
          </div>
        )}

        {/* Secondary utility links */}
        <div className={`${collapsed ? "mt-auto" : "mt-4"} flex flex-col gap-0.5`}>
          {SECONDARY_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isActive(item);
            return (
              <Link
                key={item.href}
                href={item.href}
                onClick={onNavigate}
                aria-current={active ? "page" : undefined}
                title={collapsed ? item.label : undefined}
                className={`flex h-8.5 items-center gap-2.5 rounded-lg px-2.5 text-[13px] transition-colors duration-150 ${
                  active
                    ? "bg-muted font-medium text-foreground"
                    : "text-muted-foreground hover:bg-black/[0.035] hover:text-foreground"
                } ${collapsed ? "justify-center px-0" : ""}`}
              >
                <Icon className="h-4 w-4 shrink-0 text-black/45" aria-hidden="true" />
                {!collapsed && <span className="truncate">{item.label}</span>}
              </Link>
            );
          })}
        </div>
      </nav>

      {/* Profile Footer */}
      <div className="shrink-0 border-t border-black/[0.06] p-3">
        <ProfileMenu
          profile={profile}
          planLabel={planLabel(credits.plan)}
          collapsed={collapsed}
        />
      </div>
    </div>
  );
}

export function DashboardSidebar({
  profile,
  mobileOpen = false,
  onMobileOpenChange,
}: {
  profile: ProfileSummary | null;
  mobileOpen?: boolean;
  onMobileOpenChange?: (open: boolean) => void;
}) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [credits, setCredits] = useState<CreditRead>(INITIAL_CREDITS);
  const [recentProjects, setRecentProjects] = useState<VcaasProjectSummary[]>([]);
  const [conversations, setConversations] = useState<ConversationRow[]>([]);

  useEffect(() => {
    try {
      setCollapsed(window.localStorage.getItem(COLLAPSE_STORAGE_KEY) === "1");
    } catch {
      // Blocked storage: default to expanded.
    }
  }, []);

  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(COLLAPSE_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Optional persistence.
      }
      return next;
    });
  };

  const loadSidebarData = useCallback(async () => {
    const [creditsRes, projectsRes, convRes] = await Promise.allSettled([
      vcaasApi.credits(),
      vcaasApi.projects.list({ projectType: "website" }),
      fetch(`/api/conversations?limit=${RECENT_CONVERSATIONS_LIMIT}`, { cache: "no-store" }).then(
        async (res) => {
          const body = await res.json().catch(() => ({}));
          return res.ok && body?.ok === true ? (body.data as ConversationList) : null;
        },
      ),
    ]);

    if (creditsRes.status === "fulfilled") {
      const result = creditsRes.value;
      if (!result.ok || !result.data) {
        setCredits({ ...INITIAL_CREDITS, loading: false });
      } else {
        const data = result.data;
        setCredits({
          loading: false,
          available: typeof data.available === "number" ? data.available : null,
          balance: typeof data.balance === "number" ? data.balance : null,
          plan: data.planGate?.plan || data.plan || "free",
          canUpgrade: data.planGate?.canRechargeCredits !== false,
        });
      }
    } else {
      setCredits({ ...INITIAL_CREDITS, loading: false });
    }

    if (projectsRes.status === "fulfilled" && projectsRes.value.ok && Array.isArray(projectsRes.value.data)) {
      setRecentProjects(deduplicateProjects(projectsRes.value.data));
    }

    if (convRes.status === "fulfilled" && convRes.value && Array.isArray(convRes.value.conversations)) {
      setConversations(deduplicateConversations(convRes.value.conversations));
    }
  }, []);

  useEffect(() => {
    void loadSidebarData();
  }, [loadSidebarData, pathname]);

  useEffect(() => {
    const onRefresh = () => void loadSidebarData();
    window.addEventListener(DASHBOARD_REFRESH_EVENT, onRefresh);
    window.addEventListener("focus", onRefresh);
    return () => {
      window.removeEventListener(DASHBOARD_REFRESH_EVENT, onRefresh);
      window.removeEventListener("focus", onRefresh);
    };
  }, [loadSidebarData]);

  return (
    <>
      <aside
        aria-label="Dashboard navigation"
        className={`sticky top-0 hidden h-[100dvh] shrink-0 flex-col border-r border-black/[0.06] bg-[var(--surface-subtle)] transition-[width] duration-300 ease-out md:flex ${
          collapsed ? "w-[74px]" : "w-[260px]"
        }`}
      >
        <SidebarBody
          profile={profile}
          collapsed={collapsed}
          onToggleCollapsed={toggleCollapsed}
          credits={credits}
          recentProjects={recentProjects}
          conversations={conversations}
          showCollapseControl
        />
      </aside>

      {onMobileOpenChange && (
        <Sheet open={mobileOpen} onOpenChange={onMobileOpenChange}>
          <SheetContent
            side="left"
            className="w-[280px] border-r border-black/[0.08] bg-[var(--surface-subtle)] p-0 sm:max-w-[280px] md:hidden"
          >
            <SheetTitle className="sr-only">Dashboard navigation</SheetTitle>
            <SidebarBody
              profile={profile}
              collapsed={false}
              credits={credits}
              recentProjects={recentProjects}
              conversations={conversations}
              onNavigate={() => onMobileOpenChange(false)}
              showCollapseControl={false}
            />
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}
