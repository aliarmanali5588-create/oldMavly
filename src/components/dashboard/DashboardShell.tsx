"use client";

import { useState } from "react";
import Link from "next/link";
import { Menu } from "lucide-react";
import { MavlyLogo } from "@/components/common/MavlyLogo";
import { AuthNav } from "@/components/auth/AuthNav";
import { CreditsIndicator } from "@/components/workspace/CreditsIndicator";
import { DashboardSidebar } from "@/components/dashboard/DashboardSidebar";
import type { ProfileSummary } from "@/lib/user-profile";

interface DashboardShellProps {
  profile: ProfileSummary;
  /** Optional header slot rendered on the left side of the top bar (after mobile menu). */
  headerLeft?: React.ReactNode;
  /** Optional header action rendered just before credits/account controls. */
  headerActions?: React.ReactNode;
  /** When true, the main pane fills 100dvh cleanly for full-height chat layouts. */
  lockViewportHeight?: boolean;
  children: React.ReactNode;
}

/**
 * Shared signed-in dashboard chrome: persistent collapsible left sidebar on desktop,
 * slide-out Sheet navigation drawer on mobile/tablet, and compact top bar.
 */
export function DashboardShell({
  profile,
  headerLeft,
  headerActions,
  lockViewportHeight = false,
  children,
}: DashboardShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false);

  return (
    <div className="min-h-[100dvh] bg-[var(--clay-base)] text-foreground">
      <div className="flex h-[100dvh]">
        <DashboardSidebar
          profile={profile}
          mobileOpen={mobileOpen}
          onMobileOpenChange={setMobileOpen}
        />

        <div
          className={`flex min-w-0 flex-1 flex-col ${
            lockViewportHeight ? "overflow-hidden" : "overflow-y-auto"
          }`}
        >
          <header className="sticky top-0 z-40 h-14 shrink-0 border-b border-[var(--clay-line)] bg-[#fffcfb]/88 backdrop-blur-xl">
            <div className="mx-auto flex h-full w-full max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
              <div className="flex min-w-0 items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setMobileOpen(true)}
                  aria-label="Open navigation menu"
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--clay-line)] bg-white text-foreground shadow-xs transition-colors hover:bg-[var(--clay-sunken)] md:hidden"
                >
                  <Menu className="h-4 w-4" aria-hidden="true" />
                </button>
                <Link
                  href="/dashboard"
                  className="flex shrink-0 items-center select-none md:hidden"
                  aria-label="Mavly Dashboard"
                >
                  <MavlyLogo size="sm" alt="Mavly Logo" priority />
                </Link>
                {headerLeft && (
                  <div className="min-w-0 flex-1">{headerLeft}</div>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-2.5 sm:gap-3">
                {headerActions}
                <CreditsIndicator />
                <AuthNav profile={profile} />
              </div>
            </div>
          </header>

          <main
            className={
              lockViewportHeight
                ? "flex min-h-0 flex-1 flex-col overflow-hidden"
                : "flex-1"
            }
          >
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
