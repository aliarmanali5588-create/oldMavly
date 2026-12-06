"use client";

import Link from "next/link";
import { ArrowRight, Sparkles } from "lucide-react";
import { DashboardShell } from "@/components/dashboard/DashboardShell";
import { TemplateStarterCard } from "@/components/dashboard/TemplateStarterCard";
import { DASHBOARD_STARTER_TEMPLATES } from "@/lib/dashboard/templates-data";
import type { ProfileSummary } from "@/lib/user-profile";

export function DashboardTemplatesView({ profile }: { profile: ProfileSummary }) {
  return (
    <DashboardShell profile={profile}>
      <div className="min-h-full bg-[var(--surface-subtle)]">
        <div className="mx-auto max-w-6xl px-4 py-8 sm:px-6 sm:py-10">
          <div className="flex flex-col gap-5 border-b border-black/[0.06] pb-8 sm:flex-row sm:items-end sm:justify-between">
            <div className="max-w-2xl">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--tint)] px-3 py-1 text-xs font-semibold text-[var(--ink)]">
                <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Templates · Coming soon</span>
              </span>
              <h1 className="mt-3 text-2xl font-semibold tracking-[-0.03em] text-[var(--ink)] sm:text-3xl">
                Curated starting templates
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-black/60">
                One-click interactive starter kits are on the way. Preview upcoming visual
                directions below, or describe any design on Home to generate from scratch.
              </p>
            </div>

            <Link
              href="/dashboard"
              className="inline-flex h-10 shrink-0 items-center justify-center gap-2 self-start rounded-full bg-[var(--ink)] px-5 text-xs font-semibold text-white shadow-xs transition-colors duration-150 hover:bg-[var(--primary-mid)] sm:self-auto"
            >
              <span>Build with AI</span>
              <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
            </Link>
          </div>

          <div className="mt-8 grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
            {DASHBOARD_STARTER_TEMPLATES.map((item) => (
              <TemplateStarterCard
                key={item.id}
                item={item}
                href="/dashboard"
                badgeText="Coming soon"
                showDescription
              />
            ))}
          </div>
        </div>
      </div>
    </DashboardShell>
  );
}
