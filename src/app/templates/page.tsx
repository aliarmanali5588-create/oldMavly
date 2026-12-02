import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { MarketingPageShell } from "@/components/common/MarketingPageShell";

export const metadata: Metadata = {
  title: "Templates — Mavly",
  description: "Browse starting points for your next Mavly website.",
  alternates: {
    canonical: "https://mavly.xyz/templates",
  },
};

const TEMPLATE_SLOTS = [
  { title: "SaaS Landing", tag: "Software", tint: "bg-[var(--brand-pale-blue)]", accent: "bg-[var(--brand-blue)]" },
  { title: "Design Agency", tag: "Portfolio", tint: "bg-[#F3F3F3]", accent: "bg-[var(--brand-deep-navy)]" },
  { title: "Boutique Store", tag: "Ecommerce", tint: "bg-[#FEF1F5]", accent: "bg-[var(--brand-pink)]" },
  { title: "Editorial Blog", tag: "Content", tint: "bg-[#F3F3F3]", accent: "bg-black" },
  { title: "Booking Studio", tag: "Services", tint: "bg-[var(--brand-pale-blue)]", accent: "bg-[var(--brand-blue)]" },
  { title: "Waitlist Launch", tag: "Startup", tint: "bg-[#F3F3F3]", accent: "bg-[var(--brand-deep-navy)]" },
] as const;

export default function TemplatesPage() {
  return (
    <MarketingPageShell>
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="mx-auto max-w-2xl text-center">
          <span className="inline-flex items-center rounded-full bg-[var(--brand-pale-blue)] px-3.5 py-1 text-xs font-semibold tracking-wide text-[var(--brand-blue)]">
            Templates
          </span>
          <h1 className="mt-4 text-3xl font-bold tracking-tight text-foreground sm:text-5xl">
            Start from a template
          </h1>
          <p className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
            A browsable template library is on the way. Until then, describe what you want on the
            homepage and Mavly will design it from scratch.
          </p>
        </div>

        <div className="mt-12 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-3">
          {TEMPLATE_SLOTS.map((slot) => (
            <div
              key={slot.title}
              className="overflow-hidden rounded-2xl border border-border bg-white shadow-xs transition-[border-color,box-shadow] duration-200 hover:border-[var(--border-strong)] hover:shadow-md"
            >
              <div className={`relative aspect-[16/10] w-full p-5 ${slot.tint}`}>
                <div className="flex h-full flex-col rounded-xl border border-black/[0.06] bg-white p-4 shadow-xs">
                  <div className="flex items-center justify-between">
                    <div className="flex gap-1.5">
                      <span className="h-2 w-2 rounded-full bg-black/15" />
                      <span className="h-2 w-2 rounded-full bg-black/15" />
                      <span className="h-2 w-2 rounded-full bg-black/15" />
                    </div>
                    <span className={`h-2 w-10 rounded-full ${slot.accent}`} />
                  </div>
                  <div className="mt-5 space-y-2">
                    <div className="h-3 w-2/3 rounded-full bg-black/80" />
                    <div className="h-2 w-1/2 rounded-full bg-black/15" />
                  </div>
                  <div className="mt-auto grid grid-cols-3 gap-2">
                    <div className="h-10 rounded-lg bg-[#F3F3F3]" />
                    <div className="h-10 rounded-lg bg-[#F3F3F3]" />
                    <div className="h-10 rounded-lg bg-[#F3F3F3]" />
                  </div>
                </div>
              </div>
              <div className="flex items-center justify-between border-t border-border px-5 py-4">
                <div>
                  <p className="text-sm font-semibold text-foreground">{slot.title}</p>
                  <p className="text-xs text-muted-foreground">{slot.tag} · Coming soon</p>
                </div>
                <Link
                  href="/"
                  className="inline-flex items-center gap-1 text-xs font-semibold text-[var(--brand-blue)] hover:underline"
                >
                  <span>Build now</span>
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </Link>
              </div>
            </div>
          ))}
        </div>

        <div className="mt-12 flex justify-center gap-3">
          <Link href="/" className="mavly-btn-secondary px-5 py-2.5 text-sm">
            <ArrowLeft className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>Back to home</span>
          </Link>
          <Link href="/dashboard" className="mavly-btn-primary px-5 py-2.5 text-sm">
            <span>Open Builder</span>
            <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </MarketingPageShell>
  );
}
