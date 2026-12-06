import Link from "next/link";
import { ArrowRight, Star } from "lucide-react";
import type { StarterTemplateItem } from "@/lib/dashboard/templates-data";

/**
 * Miniature CSS/HTML architectural previews keyed by template id so cards
 * look intentional and product-accurate without generic grey wireframes.
 */
function TemplateMiniCanvas({ id }: { id: string }) {
  switch (id) {
    case "saas-product":
      return (
        <div className="relative flex h-full w-full flex-col justify-between overflow-hidden rounded-xl border border-[var(--ink)]/15 bg-gradient-to-br from-[var(--tint)] via-white to-[#E6F0FF] p-3.5 text-[var(--ink)] shadow-xs">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-full bg-[var(--primary)]" />
              <span className="text-[9px] font-semibold tracking-tight text-[var(--ink)]/80">
                MetricFlow
              </span>
            </div>
            <span className="rounded-full bg-[var(--primary)] px-2 py-0.5 text-[8px] font-semibold text-white">
              Start free
            </span>
          </div>

          <div className="my-2">
            <p className="text-[11px] font-bold leading-tight tracking-tight text-[var(--ink)]">
              Revenue clarity for fast teams
            </p>
            <p className="mt-0.5 text-[8px] text-black/50">
              Live forecasting, cohorts &amp; instant reporting
            </p>
          </div>

          <div className="grid grid-cols-3 gap-1.5">
            <div className="rounded-lg border border-black/[0.06] bg-white p-1.5">
              <p className="text-[7px] text-black/45">MRR</p>
              <p className="text-[9px] font-bold text-[var(--ink)]">$84.2k</p>
            </div>
            <div className="rounded-lg border border-black/[0.06] bg-white p-1.5">
              <p className="text-[7px] text-black/45">Growth</p>
              <p className="text-[9px] font-bold text-[var(--ink)]">+42%</p>
            </div>
            <div className="flex items-end gap-0.5 rounded-lg border border-black/[0.06] bg-white p-1.5">
              <span className="h-2 w-1.5 rounded-xs bg-[var(--primary)]/30" />
              <span className="h-3.5 w-1.5 rounded-xs bg-[var(--primary)]/60" />
              <span className="h-5 w-1.5 rounded-xs bg-[var(--primary)]" />
            </div>
          </div>
        </div>
      );

    case "creative-studio":
      return (
        <div className="relative flex h-full w-full flex-col justify-between overflow-hidden rounded-xl border border-white/10 bg-[var(--ink)] p-3.5 text-white shadow-xs">
          <div className="flex items-center justify-between text-[8px] tracking-widest text-white/60 uppercase">
            <span>Maison Studio</span>
            <span>Paris · NY</span>
          </div>

          <div className="my-1.5">
            <p className="text-[12px] font-semibold leading-tight tracking-tight text-white">
              Brand systems &amp; spatial digital products
            </p>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <div className="h-9 rounded-lg bg-gradient-to-br from-[var(--peach)] to-[var(--ink)] p-2">
              <span className="block text-[7px] font-medium text-white/85">Kinetix 26</span>
            </div>
            <div className="h-9 rounded-lg bg-gradient-to-br from-[#F9266F]/45 to-[#1E2454] p-2">
              <span className="block text-[7px] font-medium text-white/85">Aura Object</span>
            </div>
          </div>
        </div>
      );

    case "modern-storefront":
      return (
        <div className="relative flex h-full w-full flex-col justify-between overflow-hidden rounded-xl border border-[#F9266F]/15 bg-gradient-to-br from-[#FFF9FB] to-[#FEF1F5] p-3.5 text-[var(--ink)] shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-[9px] font-bold tracking-tight">ATELIER</span>
            <span className="rounded-full bg-[#F9266F]/12 px-2 py-0.5 text-[7px] font-semibold text-[#F9266F]">
              New drop
            </span>
          </div>

          <div className="my-1.5 grid grid-cols-2 gap-2">
            <div className="rounded-lg border border-black/[0.06] bg-white p-2">
              <div className="h-8 rounded-md bg-gradient-to-br from-[#F3F4F6] to-[#E5E7EB]" />
              <div className="mt-1.5 flex items-center justify-between text-[8px]">
                <span className="font-medium">Linen Coat</span>
                <span className="font-bold">$148</span>
              </div>
            </div>
            <div className="rounded-lg border border-black/[0.06] bg-white p-2">
              <div className="h-8 rounded-md bg-gradient-to-br from-[var(--tint)] to-[#DBEAFE]" />
              <div className="mt-1.5 flex items-center justify-between text-[8px]">
                <span className="font-medium">Ceramic Vase</span>
                <span className="font-bold">$92</span>
              </div>
            </div>
          </div>

          <div className="flex items-center justify-between">
            <span className="text-[8px] text-black/50">Free global shipping</span>
            <span className="rounded-full bg-[var(--ink)] px-2 py-0.5 text-[7px] font-semibold text-white">
              Shop lookbook
            </span>
          </div>
        </div>
      );

    case "editorial-journal":
      return (
        <div className="relative flex h-full w-full flex-col justify-between overflow-hidden rounded-xl border border-black/[0.08] bg-[#FAF9F6] p-3.5 text-[var(--ink)] shadow-xs">
          <div className="border-b border-black/10 pb-1.5 text-center">
            <span className="text-[9px] font-bold tracking-[0.2em] uppercase">
              The Dispatch
            </span>
          </div>

          <div className="my-1.5 grid grid-cols-5 gap-2">
            <div className="col-span-3 space-y-1">
              <span className="text-[7px] font-semibold tracking-wide text-[var(--ink)] uppercase">
                Feature Essay
              </span>
              <p className="text-[10px] font-bold leading-snug">
                Architecture of quiet software
              </p>
              <p className="text-[7.5px] leading-snug text-black/55">
                Notes on craftsmanship and enduring digital typography.
              </p>
            </div>
            <div className="col-span-2 rounded-lg bg-gradient-to-b from-[#142F70] to-[var(--ink)] p-2 text-white">
              <span className="text-[7px] text-white/70">Issue 14</span>
            </div>
          </div>

          <div className="flex items-center justify-between border-t border-black/10 pt-1.5 text-[7.5px] text-black/55">
            <span>Weekly letters</span>
            <span className="font-semibold text-[var(--ink)]">Subscribe →</span>
          </div>
        </div>
      );

    case "local-business":
      return (
        <div className="relative flex h-full w-full flex-col justify-between overflow-hidden rounded-xl border border-black/[0.06] bg-gradient-to-br from-[#F7FAFC] to-white p-3.5 text-[var(--ink)] shadow-xs">
          <div className="flex items-center justify-between">
            <span className="text-[9px] font-semibold">Solis Dental &amp; Care</span>
            <span className="inline-flex items-center gap-0.5 rounded-full bg-[var(--tint)] px-1.5 py-0.5 text-[7.5px] font-semibold text-[var(--ink)]">
              <Star className="h-2.5 w-2.5 fill-current" aria-hidden="true" />
              4.9
            </span>
          </div>

          <div>
            <p className="text-[11px] font-bold leading-tight">
              Modern studio care tailored around you
            </p>
          </div>

          <div className="flex items-center justify-between gap-1.5">
            <div className="flex gap-1 text-[7.5px]">
              <span className="rounded-md border border-black/10 bg-white px-1.5 py-0.5 font-medium">
                10:00
              </span>
              <span className="rounded-md border border-[var(--ink)] bg-[var(--tint)] px-1.5 py-0.5 font-semibold text-[var(--ink)]">
                11:30
              </span>
              <span className="rounded-md border border-black/10 bg-white px-1.5 py-0.5 font-medium">
                14:00
              </span>
            </div>
            <span className="rounded-full bg-[var(--ink)] px-2 py-0.5 text-[7.5px] font-semibold text-white">
              Book visit
            </span>
          </div>
        </div>
      );

    default:
      return (
        <div className="relative flex h-full w-full flex-col justify-between overflow-hidden rounded-xl border border-white/10 bg-gradient-to-br from-[var(--ink)] via-[#0B1B3B] to-[#142F70] p-3.5 text-white shadow-xs">
          <div className="flex items-center justify-between">
            <span className="rounded-full bg-white/10 px-2 py-0.5 text-[7px] font-semibold text-[#93C5FD]">
              Early access
            </span>
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--primary)]" />
          </div>

          <div className="my-1.5">
            <p className="text-[11.5px] font-semibold leading-tight text-white">
              Launch something unforgettable
            </p>
            <p className="mt-0.5 text-[8px] text-white/60">
              Reserve your handle before public release.
            </p>
          </div>

          <div className="flex items-center gap-1.5 rounded-full border border-white/15 bg-white/10 p-1 pl-2.5">
            <span className="flex-1 truncate text-[7.5px] text-white/60">
              founder@company.com
            </span>
            <span className="rounded-full bg-[var(--primary)] px-2 py-0.5 text-[7.5px] font-semibold text-white">
              Join
            </span>
          </div>
        </div>
      );
  }
}

export function TemplateStarterCard({
  item,
  href = "/dashboard/templates",
  badgeText,
  showDescription = false,
}: {
  item: StarterTemplateItem;
  href?: string;
  badgeText?: string;
  showDescription?: boolean;
}) {
  return (
    <Link
      href={href}
      className="group flex flex-col overflow-hidden rounded-2xl border border-black/[0.07] bg-white shadow-[0_4px_16px_-6px_rgba(0,8,18,0.06)] transition-all duration-200 hover:-translate-y-0.5 hover:border-black/[0.15] hover:shadow-[0_18px_40px_-14px_rgba(0,8,18,0.14)]"
    >
      <div className={`relative aspect-[16/10] w-full overflow-hidden p-4 ${item.tint}`}>
        <div className="h-full w-full transition-transform duration-300 group-hover:scale-[1.02]">
          <TemplateMiniCanvas id={item.id} />
        </div>
      </div>

      <div className="flex flex-1 items-center justify-between gap-3 border-t border-black/[0.05] px-4 py-3.5">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className="truncate text-sm font-semibold tracking-tight text-[var(--ink)]">
              {item.title}
            </p>
            {badgeText && (
              <span className="shrink-0 rounded-full bg-[var(--tint)] px-2 py-0.5 text-[10px] font-semibold text-[var(--ink)]">
                {badgeText}
              </span>
            )}
          </div>
          <p className="mt-0.5 truncate text-xs text-black/55">
            {showDescription ? item.description : item.category}
          </p>
        </div>
        <ArrowRight
          className="h-4 w-4 shrink-0 text-black/35 transition-all duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--ink)]"
          aria-hidden="true"
        />
      </div>
    </Link>
  );
}
