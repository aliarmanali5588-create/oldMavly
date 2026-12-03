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
  headerLeft?: React.ReactNode;
  headerActions?: React.ReactNode;
  /** Lock main workspace to viewport height (for full-height chat layouts). */
  lockViewportHeight?: boolean;
  children: React.ReactNode;
}

/**
 * Shared dashboard layout chrome: collapsible sidebar on desktop, slide-out
 * navigation drawer on mobile/tablet, fixed top navigation bar, and scrollable
 * full-bleed `<main>` viewport starting directly beneath the top bar.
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
    <div className="h-[100dvh] w-full overflow-hidden bg-background text-foreground">
      <div className="flex h-full w-full">
        <DashboardSidebar
          profile={profile}
          mobileOpen={mobileOpen}
          onMobileOpenChange={setMobileOpen}
        />

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="z-40 h-14 shrink-0 border-b border-black/[0.06] bg-background/90 backdrop-blur-xl">
            <div className="flex h-full w-full items-center justify-between gap-3 px-4 sm:px-6">
              <div className="flex min-w-0 items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => setMobileOpen(true)}
                  aria-label="Open navigation menu"
                  className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-black/[0.08] bg-background text-foreground shadow-xs transition-colors hover:bg-black/[0.04] md:hidden"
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
                {headerLeft && <div className="min-w-0 flex-1">{headerLeft}</div>}
              </div>

              <div className="flex shrink-0 items-center gap-2.5 sm:gap-3">
                {headerActions}
                <CreditsIndicator />
                <AuthNav profile={profile} />
              </div>
            </div>
          </header>

          <main
            className={`relative min-h-0 flex-1 ${
              lockViewportHeight ? "flex flex-col overflow-hidden" : "overflow-y-auto"
            }`}
          >
            {children}
          </main>
        </div>
      </div>
    </div>
  );
}
