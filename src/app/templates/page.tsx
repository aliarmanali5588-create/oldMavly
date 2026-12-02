import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { MarketingPageShell } from "@/components/common/MarketingPageShell";

export const metadata: Metadata = {
  title: "Templates — Mavly",
  description: "Browse starting points for your next Mavly website.",
  alternates: {
    canonical: "https://mavly.xyz/templates",
  },
};

/**
 * ═══ /templates ═══════════════════════════════════════════════════════════
 *
 * A placeholder route so the two links that point here resolve.
 *
 * ⚠️ THERE IS NO TEMPLATE CATALOGUE. No database read, no template data, no
 * selection, no generation. The grid below is the same empty frame the
 * homepage shows, at a larger size — it exists so the page has the shape the
 * real one will have, not so it can pretend to have content.
 */
export default function TemplatesPage() {
  return (
    <MarketingPageShell>
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-2xl text-center">
          <p className="text-xs font-semibold uppercase tracking-widest text-muted-foreground">
            Templates
          </p>
          <h1 className="mt-3 text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
            Start from a template
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
            A browsable template library is on the way. Until then, describe what you want on the
            homepage and Mavly will design it from scratch.
          </p>
        </div>

        {/* Placeholder grid — empty frames, no data behind them. */}
        <div className="mt-12 grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }, (_, index) => (
            <div
              key={index}
              className="overflow-hidden rounded-xl border border-black/[0.07] bg-white shadow-[0_1px_3px_rgba(0,0,0,0.05)]"
            >
              <div className="relative aspect-[4/3] w-full bg-[var(--clay-sunken)]">
                <div className="absolute inset-0 flex flex-col gap-2 p-4">
                  <div className="h-2.5 w-1/3 rounded-full bg-black/[0.07]" />
                  <div className="h-2 w-2/3 rounded-full bg-black/[0.05]" />
                  <div className="mt-auto h-2 w-1/2 rounded-full bg-black/[0.05]" />
                </div>
              </div>
              <div className="border-t border-black/[0.06] px-4 py-3">
                <div className="h-2.5 w-1/2 rounded-full bg-black/[0.07]" />
              </div>
            </div>
          ))}
        </div>

        <div className="mt-12 flex justify-center">
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 rounded-lg border border-black/[0.09] bg-white px-4 py-2.5 text-sm font-semibold text-foreground transition-colors duration-150 hover:bg-black/[0.03]"
          >
            <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Back to home</span>
          </Link>
        </div>
      </div>
    </MarketingPageShell>
  );
}
