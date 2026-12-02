"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import Image from "next/image";
import { usePathname } from "next/navigation";
import {
  BookOpen,
  CreditCard,
  FolderOpen,
  Home,
  LayoutGrid,
  MessageCircle,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { vcaasApi } from "@/lib/vcaas";
import {
  avatarGradientFor,
  initialsFor,
  type ProfileSummary,
} from "@/lib/user-profile";

/**
 * The dashboard's left sidebar.
 *
 * It is presentation and navigation only: it reads the existing project/credit
 * API and links to existing routes. Every dashboard control that lived here
 * before (header, credits indicator, account menu, project grid, dialogs) is
 * still mounted — this column is additive.
 *
 * ⚠️ STRICTLY LIGHT. No `dark:` variants and no theme variables: the surfaces
 * are fixed so the panel cannot inherit a dark theme from elsewhere.
 */

const COLLAPSE_STORAGE_KEY = "mavly:dashboard-sidebar-collapsed";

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

/** The count is only ever the server's number — never a placeholder balance. */
function creditLabel(credits: CreditRead): string {
  if (credits.loading) return "…";
  if (typeof credits.available !== "number") return "—";
  return `${credits.available} left`;
}

/**
 * Share of the caller's own balance that is still spendable. With no balance
 * reported (or nothing held) the bar is full rather than inventing a quota.
 */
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
  /** A prefix that marks this entry active; exact match when omitted. */
  activePrefix?: string;
};

const PRIMARY_ITEMS: NavItem[] = [
  { href: "/", label: "Home", icon: Home },
  { href: "/templates", label: "Templates", icon: LayoutGrid },
  { href: "/dashboard", label: "All Websites", icon: FolderOpen },
];

const SECONDARY_ITEMS: NavItem[] = [
  { href: "/pricing", label: "Pricing", icon: CreditCard },
  { href: "/docs", label: "Documentation", icon: BookOpen },
  { href: "/support", label: "Community", icon: MessageCircle },
];

export function DashboardSidebar({ profile }: { profile: ProfileSummary | null }) {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const [credits, setCredits] = useState<CreditRead>(INITIAL_CREDITS);

  /** Restore the rail state after mount so server and client markup agree. */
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
        // The UI still toggles; only persistence is unavailable.
      }
      return next;
    });
  };

  useEffect(() => {
    let active = true;

    vcaasApi
      .credits()
      .then((result) => {
        if (!active) return;
        if (!result.ok || !result.data) {
          setCredits({ ...INITIAL_CREDITS, loading: false });
          return;
        }
        const data = result.data;
        setCredits({
          loading: false,
          available: typeof data.available === "number" ? data.available : null,
          balance: typeof data.balance === "number" ? data.balance : null,
          plan: data.planGate?.plan || data.plan || "free",
          canUpgrade: data.planGate?.canRechargeCredits !== false,
        });
      })
      .catch(() => {
        if (active) setCredits({ ...INITIAL_CREDITS, loading: false });
      });

    return () => {
      active = false;
    };
  }, []);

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

  const name = profile?.name || profile?.email || "Your account";
  const initials = initialsFor(profile?.name ?? null, profile?.email ?? null);
  const [avatarFrom, avatarTo] = avatarGradientFor(profile?.id ?? name);

  return (
    <aside
      aria-label="Dashboard navigation"
      className={`sticky top-0 hidden h-[100dvh] shrink-0 flex-col border-r border-slate-200 bg-[#fffcfb] transition-[width] duration-300 ease-out md:flex ${
        collapsed ? "w-[76px]" : "w-[264px]"
      }`}
    >
      {/* Top: brand + wordmark, and the collapse control. */}
      <div
        className={`flex h-16 shrink-0 items-center gap-2.5 border-b border-slate-200/80 ${
          collapsed ? "justify-center px-0" : "justify-between px-4"
        }`}
      >
        <Link
          href="/dashboard"
          className="flex min-w-0 items-center gap-2.5 select-none"
          aria-label="Mavly dashboard"
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-xl border border-slate-200 bg-white p-0.5">
            <Image
              src="/applogo/applogo.png"
              alt=""
              width={28}
              height={28}
              className="h-full w-full rounded-lg object-contain"
              priority
              referrerPolicy="no-referrer"
            />
          </span>
          {!collapsed && (
            <span className="truncate text-[15px] font-semibold tracking-tight text-[#111827]">
              Mavly
            </span>
          )}
        </Link>
        {!collapsed && (
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            aria-label="Collapse sidebar"
            title="Collapse sidebar"
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-[#111827]"
          >
            <PanelLeftClose className="h-[18px] w-[18px]" aria-hidden="true" />
          </button>
        )}
      </div>

      {/* Collapsed: the expand control sits under the mark, not over the nav. */}
      {collapsed && (
        <div className="flex shrink-0 justify-center pt-2">
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-expanded={!collapsed}
            aria-label="Expand sidebar"
            title="Expand sidebar"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-100 hover:text-[#111827]"
          >
            <PanelLeftOpen className="h-[18px] w-[18px]" aria-hidden="true" />
          </button>
        </div>
      )}

      <nav className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-3 py-4">
        {PRIMARY_ITEMS.map((item) => {
          const Icon = item.icon;
          const active = isActive(item);
          return (
            <Link
              key={item.href}
              href={item.href}
              aria-current={active ? "page" : undefined}
              title={collapsed ? item.label : undefined}
              className={itemClass(active)}
            >
              <Icon className="h-[18px] w-[18px] shrink-0" aria-hidden="true" />
              {!collapsed && <span className="truncate">{item.label}</span>}
            </Link>
          );
        })}

        {/* Credits + upgrade, lower-middle. */}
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
              className="mt-3 flex h-10 w-full items-center justify-center gap-2 rounded-xl bg-[#2563eb] px-3 text-sm font-semibold text-white transition-colors hover:bg-[#1d4ed8]"
            >
              <span>Upgrade</span>
              <span className="rounded-full bg-[#ec4899] px-2 py-0.5 text-[10px] font-bold leading-none text-white">
                80% OFF
              </span>
            </Link>
          </div>
        )}

        {/* Secondary utility links, bottom. */}
        <div className={`${collapsed ? "mt-auto" : "mt-6"} flex flex-col gap-1`}>
          {SECONDARY_ITEMS.map((item) => {
            const Icon = item.icon;
            const active = isActive(item);
            return (
              <Link
                key={item.href}
                href={item.href}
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

      {/* Profile footer. */}
      <div className="shrink-0 border-t border-slate-200 p-3">
        <Link
          href="/dashboard"
          className={`flex items-center gap-2.5 rounded-xl p-1.5 transition-colors hover:bg-[#f8fafc] ${
            collapsed ? "justify-center" : ""
          }`}
          title={collapsed ? name : undefined}
        >
          <Avatar className="h-8 w-8 shrink-0 ring-1 ring-slate-200">
            {profile?.avatarUrl ? (
              <AvatarImage
                src={profile.avatarUrl}
                alt=""
                referrerPolicy="no-referrer"
                className="object-cover"
              />
            ) : null}
            <AvatarFallback
              className="text-[11px] font-semibold text-white"
              style={{ background: `linear-gradient(135deg, ${avatarFrom}, ${avatarTo})` }}
            >
              {initials ?? "M"}
            </AvatarFallback>
          </Avatar>
          {!collapsed && (
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-semibold text-[#111827]">
                {name}
              </span>
              <span className="block truncate text-[11px] text-slate-500">
                {planLabel(credits.plan)} plan
              </span>
            </span>
          )}
        </Link>
      </div>
    </aside>
  );
}
