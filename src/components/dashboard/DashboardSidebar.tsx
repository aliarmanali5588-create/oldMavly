"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { MavlyLogo } from "@/components/common/MavlyLogo";
import {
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
 * The dashboard's persistent left sidebar.
 *
 * Reads the authenticated caller's projects, conversations, and credits from the
 * existing endpoints and renders across all dashboard routes (`/dashboard`,
 * `/dashboard/templates`, `/dashboard/projects`, `/dashboard/conversation/*`).
 *
 * Strictly light surface styling so the panel cannot inherit dark variables.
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
  if (!trimmed) return "free";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

type NavItem = {
  href: string;
  label: string;
  icon: typeof Home;
  /** Prefix that marks this item active; exact match when omitted. */
  activePrefix?: string;
};

const PRIMARY_ITEMS: NavItem[] = [
  { href: "/dashboard", label: "Home", icon: Home },
  { href: "/dashboard/templates", label: "Templates", icon: LayoutGrid, activePrefix: "/dashboard/templates" },
  { href: "/dashboard/projects", label: "All Websites", icon: FolderOpen, activePrefix: "/dashboard/projects" },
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

  const itemClass = (active: boolean) =>
    `flex h-10 items-center gap-3 rounded-xl border px-3 text-sm font-medium transition-colors ${
      active
        ? "border-[#bfdbfe] bg-[#eff6ff] text-[#2563eb]"
        : "border-transparent text-[#1f2937] hover:bg-[#f8fafc] hover:text-[#111827]"
    } ${collapsed ? "justify-center px-0" : ""}`;

  const subItemClass = (active: boolean) =>
    `flex h-8.5 items-center gap-2.5 rounded-lg border px-2.5 text-xs font-medium transition-colors ${
      active
        ? "border-[#bfdbfe] bg-[#eff6ff] text-[#2563eb]"
        : "border-transparent text-slate-700 hover:bg-[#f8fafc] hover:text-[#111827]"
    }`;

  return (
    <div className="flex h-full flex-col bg-[#fffcfb] text-[#111827]">
      {/* Brand + desktop collapse control */}
      <div
        className={`flex h-14 shrink-0 items-center gap-2.5 border-b border-slate-200/80 ${
          collapsed ? "justify-center px-0" : "justify-between px-4"
        }`}
      >
        <Link
          href="/dashboard"
          onClick={onNavigate}
          className="flex min-w-0 items-center select-none"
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
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-[#111827]"
          >
            <PanelLeftClose className="h-[18px] w-[18px]" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Collapsed expand button sits directly under brand mark */}
      {showCollapseControl && collapsed && onToggleCollapsed && (
        <div className="flex shrink-0 justify-center pt-2">
          <button
            type="button"
            onClick={onToggleCollapsed}
            aria-expanded={!collapsed}
            aria-label="Expand sidebar"
            title="Expand sidebar"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-[#111827]"
          >
            <PanelLeftOpen className="h-[18px] w-[18px]" aria-hidden="true" />
          </button>
        </div>
      )}

      <nav className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-4" aria-label="Dashboard sections">
        {/* Primary Navigation */}
        <div className="flex flex-col gap-1">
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
                className={itemClass(active)}
              >
                <Icon className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                {!collapsed && <span className="truncate">{item.label}</span>}
              </Link>
            );
          })}
        </div>

        {/* Dynamic Recently Created Websites (hidden when empty or collapsed) */}
        {!collapsed && recentProjects.length > 0 && (
          <div className="mt-5">
            <div className="mb-1.5 flex items-center justify-between px-2.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Recently Created
              </span>
              <Link
                href="/dashboard/projects"
                onClick={onNavigate}
                className="text-[11px] font-medium text-slate-500 transition-colors hover:text-[#2563eb]"
              >
                All
              </Link>
            </div>
            <div className="flex flex-col gap-0.5">
              {recentProjects.map((project) => {
                const href = `/project/${encodeURIComponent(project.projectId)}`;
                const name = displayProjectName(project);
                return (
                  <Link
                    key={project.projectId}
                    href={href}
                    onClick={onNavigate}
                    title={name}
                    className={subItemClass(pathname === href)}
                  >
                    <Globe className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden="true" />
                    <span className="truncate">{name}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        )}

        {/* Dynamic Conversations (hidden when empty or collapsed) */}
        {!collapsed && conversations.length > 0 && (
          <div className="mt-5">
            <div className="mb-1.5 flex items-center justify-between px-2.5">
              <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Conversations
              </span>
              <Link
                href="/dashboard/conversation"
                onClick={onNavigate}
                aria-label="New conversation"
                title="New conversation"
                className="flex h-5 w-5 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-slate-100 hover:text-[#2563eb]"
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
                      className={`h-3.5 w-3.5 shrink-0 ${active ? "text-[#2563eb]" : "text-slate-400"}`}
                      aria-hidden="true"
                    />
                    <span className="truncate">{conversation.title || "Untitled chat"}</span>
                  </Link>
                );
              })}
            </div>
          </div>
        )}

        {/* Credits + Upgrade */}
        {!collapsed && (
          <div className="mt-auto pt-6">
            <div className="rounded-2xl border border-slate-200/80 bg-[#f3f4f6]/80 p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-slate-500">Credits</span>
                <span className="text-xs font-semibold tabular-nums text-[#111827]">
                  {creditLabel(credits)}
                </span>
              </div>
              <div
                className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-[#e2e8f0]"
                role="progressbar"
                aria-label="Available credits"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={creditProgress(credits)}
              >
                <div
                  className="h-full rounded-full bg-[#3b82f6] transition-[width] duration-500"
                  style={{ width: `${creditProgress(credits)}%` }}
                />
              </div>
              <p className="mt-3 flex items-start gap-1.5 text-[11px] leading-relaxed text-slate-500">
                <span
                  className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-[#3b82f6]"
                  aria-hidden="true"
                />
                <span>
                  You&apos;re on the {planLabel(credits.plan)} plan. Unlock additional
                  features and credits by upgrading your plan.
                </span>
              </p>
            </div>

            <Link
              href="/upgrade"
              onClick={onNavigate}
              className="mt-3 flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-[#2563eb] px-3 text-sm font-semibold text-white transition-colors hover:bg-[#1d4ed8]"
            >
              <span>Upgrade</span>
            </Link>
          </div>
        )}

        {/* Secondary utility links */}
        <div className={`${collapsed ? "mt-auto" : "mt-5"} flex flex-col gap-1`}>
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
                className={itemClass(active)}
              >
                <Icon className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
                {!collapsed && <span className="truncate">{item.label}</span>}
              </Link>
            );
          })}
        </div>
      </nav>

      {/* Profile Footer */}
      <div className="shrink-0 border-t border-slate-200 p-3">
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
      // Private mode / blocked storage: stay expanded.
    }
  }, []);

  const toggleCollapsed = () => {
    setCollapsed((current) => {
      const next = !current;
      try {
        window.localStorage.setItem(COLLAPSE_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Persistence optional.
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
      {/* Desktop persistent collapsible rail */}
      <aside
        aria-label="Dashboard navigation"
        className={`sticky top-0 hidden h-[100dvh] shrink-0 flex-col border-r border-slate-200 bg-[#fffcfb] transition-[width] duration-300 ease-out md:flex ${
          collapsed ? "w-[76px]" : "w-[264px]"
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

      {/* Mobile & tablet navigation drawer */}
      {onMobileOpenChange && (
        <Sheet open={mobileOpen} onOpenChange={onMobileOpenChange}>
          <SheetContent
            side="left"
            className="w-[280px] border-r border-slate-200 bg-[#fffcfb] p-0 sm:max-w-[280px] md:hidden"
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
