import Link from "next/link";
import Image from "next/image";
import { ArrowRight, Coins } from "lucide-react";
import { CREDIT_PACKS, formatINR } from "@/lib/pricing-config";

/**
 * The credits pack grid shown below the plans on `/pricing`.
 *
 * Values come from the shared pricing config, so this section can never show a
 * pack the top-up screen does not sell. Presentation only — the purchase flow
 * stays on `/credit-topup`.
 */
export function CreditsPacksSection() {
  return (
    <section
      id="credits-packs"
      className="scroll-mt-24 border-t border-border bg-[#fffcfb] py-16 sm:py-20"
    >
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-xl">
            <span className="inline-flex items-center gap-2 rounded-full border border-[#bfdbfe] bg-[#eff6ff] px-3 py-1 text-[11px] font-semibold text-[#1d4ed8]">
              <Coins className="h-3.5 w-3.5" aria-hidden="true" />
              Credits packs
            </span>
            <h2 className="mt-3 text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
              Need more credits?
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              Buy a one-time pack without changing your subscription plan. Credits never
              expire and work across all of your Mavly projects.
            </p>
          </div>

          <Link
            href="/credit-topup"
            className="inline-flex shrink-0 items-center justify-center gap-2 rounded-xl bg-[#111827] px-5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#0b1220]"
          >
            <span>Open credit top-up</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>

        <div className="mt-8 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5">
          {CREDIT_PACKS.map((pack) => (
            <div
              key={pack.id}
              className="flex flex-col justify-between rounded-2xl border border-border bg-white p-5 shadow-xs transition-[border-color,box-shadow] duration-200 hover:border-[var(--border-strong)] hover:shadow-md"
            >
              <div>
                <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                  {pack.name}
                </span>
                <div className="mt-3 flex items-baseline gap-1.5">
                  <span className="text-2xl font-bold tracking-tight text-foreground" data-tabular>
                    {pack.credits.toLocaleString("en-IN")}
                  </span>
                  <Image
                    src="/svg/credit.webp"
                    alt=""
                    width={709}
                    height={720}
                    className="h-5 w-5 shrink-0 self-center object-contain"
                    unoptimized
                    aria-hidden="true"
                  />
                  <span className="text-[11px] font-semibold text-muted-foreground">credits</span>
                </div>
                <p className="mt-1 text-[11px] text-muted-foreground">
                  One-time · never expires
                </p>
              </div>

              <div className="mt-5 border-t border-border pt-4">
                <span className="block text-lg font-bold tracking-tight text-foreground">
                  {formatINR(pack.priceINR)}
                </span>
                <Link
                  href="/credit-topup"
                  className="mt-3 flex w-full items-center justify-center rounded-xl border border-border bg-[#f8fafc] py-2 text-[11px] font-semibold text-[#111827] transition-colors hover:bg-[#eff6ff] hover:text-[#1d4ed8]"
                >
                  Buy credits
                </Link>
              </div>
            </div>
          ))}
        </div>

        <p className="mt-6 text-center text-[11px] text-muted-foreground">
          Prices in Indian Rupees (INR). Taxes applicable where required.
        </p>
      </div>
    </section>
  );
}
