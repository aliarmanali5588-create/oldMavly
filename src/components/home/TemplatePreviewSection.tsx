import Link from "next/link";
import { ArrowRight } from "lucide-react";

const STARTER_PREVIEWS = [
  {
    title: "SaaS Product",
    category: "Software & AI",
    accent: "bg-[var(--brand-blue)]",
    tint: "bg-[var(--brand-pale-blue)]",
  },
  {
    title: "Creative Studio",
    category: "Agency & Portfolio",
    accent: "bg-[var(--brand-deep-navy)]",
    tint: "bg-[#F3F3F3]",
  },
  {
    title: "Modern Storefront",
    category: "Ecommerce",
    accent: "bg-[var(--brand-pink)]",
    tint: "bg-[#FEF1F5]",
  },
  {
    title: "Editorial Journal",
    category: "Publishing & Media",
    accent: "bg-black",
    tint: "bg-[#F3F3F3]",
  },
  {
    title: "Local Business",
    category: "Booking & Services",
    accent: "bg-[var(--brand-blue)]",
    tint: "bg-[var(--brand-pale-blue)]",
  },
] as const;

export function TemplatePreviewSection() {
  return (
    <section className="bg-white py-20 sm:py-24 md:py-28">
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <div className="mx-auto mb-12 max-w-2xl text-center sm:mb-16">
          <span className="inline-flex items-center rounded-full bg-[var(--brand-pale-blue)] px-3.5 py-1 text-xs font-semibold tracking-wide text-[var(--brand-blue)]">
            Templates
          </span>
          <h2 className="mt-4 text-3xl font-bold tracking-tight text-foreground sm:text-4xl md:text-[2.75rem]">
            Pick a template to start from
          </h2>
          <p className="mt-3 text-sm leading-relaxed text-muted-foreground sm:text-base">
            Clean starting architectures for SaaS, portfolios, storefronts, and business sites.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-5">
          {STARTER_PREVIEWS.map((item) => (
            <Link
              key={item.title}
              href="/templates"
              className="group overflow-hidden rounded-2xl border border-border bg-white shadow-xs transition-[border-color,box-shadow] duration-200 hover:border-[var(--border-strong)] hover:shadow-md"
            >
              {/* Clean architectural preview frame */}
              <div className={`relative aspect-[16/11] w-full overflow-hidden p-3.5 ${item.tint}`}>
                <div className="flex h-full flex-col rounded-xl border border-black/[0.06] bg-white p-3 shadow-xs transition-transform duration-300 group-hover:scale-[1.015]">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-1">
                      <span className="h-1.5 w-1.5 rounded-full bg-black/15" />
                      <span className="h-1.5 w-1.5 rounded-full bg-black/15" />
                      <span className="h-1.5 w-1.5 rounded-full bg-black/15" />
                    </div>
                    <span className={`h-2 w-8 rounded-full ${item.accent}`} />
                  </div>
                  <div className="mt-3.5 space-y-1.5">
                    <div className="h-2.5 w-3/4 rounded-full bg-black/80" />
                    <div className="h-1.5 w-1/2 rounded-full bg-black/15" />
                  </div>
                  <div className="mt-auto grid grid-cols-3 gap-1.5">
                    <div className="h-7 rounded-md bg-[#F3F3F3]" />
                    <div className="h-7 rounded-md bg-[#F3F3F3]" />
                    <div className="h-7 rounded-md bg-[#F3F3F3]" />
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-border px-4 py-3.5">
                <div className="min-w-0">
                  <p className="truncate text-sm font-semibold text-foreground">{item.title}</p>
                  <p className="truncate text-xs text-muted-foreground">{item.category}</p>
                </div>
                <ArrowRight
                  className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--brand-blue)]"
                  aria-hidden="true"
                />
              </div>
            </Link>
          ))}
        </div>

        <div className="mt-10 flex justify-center sm:mt-12">
          <Link href="/templates" className="mavly-btn-secondary px-6 py-2.5 text-sm">
            <span>Explore more templates</span>
            <ArrowRight className="h-4 w-4 shrink-0" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </section>
  );
}
