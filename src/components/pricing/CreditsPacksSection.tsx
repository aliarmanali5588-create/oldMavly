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
      className="section--warm scroll-mt-24 border-t border-[var(--line)] py-16 sm:py-24"
    >
      <div className="container">
        <div className="reveal flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="max-w-xl">
            <span className="badge">
              <Coins className="h-3.5 w-3.5 text-[var(--ink)]" aria-hidden="true" />
              Credits packs
            </span>
            <h2 className="mt-4 font-semibold tracking-[-0.03em] text-[var(--ink)]">
              Need more <span className="hl">credits?</span>
            </h2>
            <p className="mt-2.5 text-sm leading-relaxed text-[var(--ink-3)]">
              Buy a one-time pack without changing your subscription plan. Credits never
              expire and work across all of your Mavly projects.
            </p>
          </div>

          <Link
            href="/credit-topup"
            className="mavly-btn-primary shrink-0 text-xs font-semibold"
          >
            <span>Open credit top-up</span>
            <ArrowRight className="arr h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>

        <div className="reveal mt-10 grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-5" style={{ "--d": 1 } as React.CSSProperties}>
          {CREDIT_PACKS.map((pack) => (
            <div
              key={pack.id}
              className="flex flex-col justify-between rounded-[24px] border border-[var(--line)] bg-[var(--surface)] p-6 shadow-[var(--sh-1)] transition-all duration-300 ease-[var(--ease)] hover:-translate-y-1.5 hover:border-[var(--line-strong)] hover:shadow-[var(--sh-3)]"
            >
              <div>
                <span className="text-[11px] font-semibold uppercase tracking-wider text-[var(--ink-3)]">
                  {pack.name}
                </span>
                <div className="mt-3 flex items-baseline gap-1.5">
                  <span className="text-2xl font-semibold tracking-tight text-[var(--ink)]" data-tabular>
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
                  <span className="text-[11px] font-semibold text-[var(--ink-3)]">credits</span>
                </div>
                <p className="mt-1 text-[11px] text-[var(--ink-3)]">
                  One-time · never expires
                </p>
              </div>

              <div className="mt-5 border-t border-[var(--line)] pt-4">
                <span className="block text-lg font-semibold tracking-tight text-[var(--ink)]">
                  {formatINR(pack.priceINR)}
                </span>
                <Link
                  href="/credit-topup"
                  className="mt-3 flex h-10 w-full items-center justify-center rounded-full border border-[var(--line-strong)] bg-[var(--surface-2)] text-xs font-semibold text-[var(--ink)] transition-colors hover:border-[var(--ink)] hover:bg-[var(--peach-soft)]"
                >
                  Buy credits
                </Link>
              </div>
            </div>
          ))}
        </div>

        <p className="mt-8 text-center text-[11px] text-[var(--ink-3)]">
          Prices in Indian Rupees (INR). Taxes applicable where required.
        </p>
      </div>
    </section>
  );
}
