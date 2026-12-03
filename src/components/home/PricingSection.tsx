"use client";

import React, { useState } from "react";
import Link from "next/link";
import { Check, Sparkles } from "lucide-react";
import {
  PRICING_FOOTER_LINKS,
  PRICING_HEADLINE,
  PRICING_PLANS,
  PRICING_TRUST_LINE,
  YEARLY_DISCOUNT_PERCENT,
  calculatePlanPricing,
  formatINR,
  type BillingCycle,
  type PricingPlan,
} from "@/lib/pricing-config";

/**
 * The one pricing surface every view renders.
 *
 * Plans, prices, credit allowances and feature lists come from
 * `src/lib/pricing-config.ts` — do not hardcode a plan here.
 */
export { calculatePlanPricing, formatINR, YEARLY_DISCOUNT_PERCENT };
export type { BillingCycle, PricingPlan };

export interface PricingSectionProps {
  id?: string;
  badge?: string;
  title?: React.ReactNode;
  description?: React.ReactNode;
  /** Kept for call-site compatibility; the plan grid is always the three paid plans. */
  showEnterprise?: boolean;
  className?: string;
  isUpgradePage?: boolean;
  userEmail?: string | null;
  onSelectPlan?: (plan: PricingPlan) => void;
}

export function PricingSection({
  id = "pricing",
  badge,
  title = PRICING_HEADLINE,
  description,
  className = "",
  isUpgradePage = false,
  userEmail,
  onSelectPlan,
}: PricingSectionProps = {}) {
  const [billingCycle, setBillingCycle] = useState<BillingCycle>("monthly");

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      setBillingCycle((current) => (current === "monthly" ? "yearly" : "monthly"));
    }
  };

  const legalLinks = PRICING_FOOTER_LINKS.filter(
    (link) => !link.label.toLowerCase().includes("money-back"),
  );

  const renderedTitle =
    title === PRICING_HEADLINE ? (
      <>
        Find the right{" "}
        <img
          src="/pricinglogo.svg"
          alt=""
          aria-hidden="true"
          width={1080}
          height={1080}
          className="mx-1 inline-block h-[0.95em] w-[0.95em] -translate-y-[0.06em] -rotate-[8deg] select-none object-contain align-middle drop-shadow-[0_6px_14px_rgba(0,8,18,0.12)] sm:mx-1.5"
        />{" "}
        plan for you.
      </>
    ) : (
      title
    );

  return (
    <section id={id} className={`relative bg-white py-16 sm:py-24 ${className}`}>
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        {/* ── Centered header & billing toggle ── */}
        <div className="mx-auto flex max-w-3xl flex-col items-center text-center">
          {badge ? (
            <span className="mb-3 inline-flex items-center rounded-full bg-[#F0F7FF] px-3.5 py-1 text-xs font-semibold tracking-wide text-[#3385F9]">
              {badge}
            </span>
          ) : null}

          <h2 className="text-4xl font-bold leading-[1.14] tracking-tight text-black sm:text-5xl">
            {renderedTitle}
          </h2>

          <p className="mt-3 text-sm leading-relaxed text-[#575757] sm:text-base">
            {description ?? PRICING_TRUST_LINE}
          </p>

          {isUpgradePage && userEmail ? (
            <p className="mt-2 text-xs text-[#575757]">
              Signed in as <span className="font-semibold text-black">{userEmail}</span>
            </p>
          ) : null}

          {/* Centered Monthly / Yearly Toggle */}
          <div className="mt-8 flex w-full justify-center">
            <div
              role="radiogroup"
              aria-label="Billing frequency"
              tabIndex={0}
              onKeyDown={handleKeyDown}
              className="inline-flex select-none items-center gap-1 rounded-full border border-black/[0.07] bg-[#F3F3F3] p-1.5 outline-none focus-visible:ring-2 focus-visible:ring-[#3385F9]/40"
            >
              <button
                type="button"
                role="radio"
                aria-checked={billingCycle === "monthly"}
                onClick={() => setBillingCycle("monthly")}
                className={`cursor-pointer rounded-full border px-5 py-2 text-xs font-semibold transition-all duration-200 sm:px-6 sm:text-sm ${
                  billingCycle === "monthly"
                    ? "border-[#3385F9]/25 bg-white text-[#3385F9] shadow-xs"
                    : "border-transparent text-[#575757] hover:text-black"
                }`}
              >
                Monthly
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={billingCycle === "yearly"}
                onClick={() => setBillingCycle("yearly")}
                className={`flex cursor-pointer items-center gap-2 rounded-full border px-5 py-2 text-xs font-semibold transition-all duration-200 sm:px-6 sm:text-sm ${
                  billingCycle === "yearly"
                    ? "border-[#3385F9]/25 bg-white text-[#F9266F] shadow-xs"
                    : "border-transparent text-[#F9266F] hover:opacity-85"
                }`}
              >
                <span>Yearly</span>
                <span className="rounded-full bg-[#F9266F] px-2.5 py-0.5 text-[10px] font-bold tracking-wide text-white">
                  {YEARLY_DISCOUNT_PERCENT}% OFF
                </span>
              </button>
            </div>
          </div>
        </div>

        {/* ── Three plans ── */}
        <div className="mt-12 grid grid-cols-1 items-stretch gap-6 md:grid-cols-2 lg:grid-cols-3">
          {PRICING_PLANS.map((plan) => {
            const pricing = calculatePlanPricing(plan, billingCycle);
            const featured = plan.featured;

            return (
              <article
                key={plan.id}
                className={`relative flex flex-col rounded-3xl border p-7 transition-[border-color,box-shadow,transform] duration-200 sm:p-8 last:md:col-span-2 last:md:mx-auto last:md:w-full last:md:max-w-[calc(50%-0.75rem)] lg:last:col-span-1 lg:last:max-w-none ${
                  featured
                    ? "border-[#3385F9]/40 bg-[linear-gradient(160deg,#3385F9_0%,#2563EB_42%,#1E2454_100%)] text-white shadow-[0_24px_48px_-16px_rgba(30,36,84,0.42)]"
                    : "border-black/[0.06] bg-[#F3F3F3] text-black hover:border-black/[0.12] hover:shadow-md"
                }`}
              >
                {/* Plan Name + Featured Badge */}
                <div className="flex min-h-[28px] items-center justify-between gap-3">
                  <h3
                    className={`text-xl font-bold tracking-tight sm:text-2xl ${
                      featured ? "text-white" : "text-black"
                    }`}
                  >
                    {plan.name}
                  </h3>
                  {plan.badge ? (
                    <span className="shrink-0 rounded-full bg-white px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-[#1E2454] shadow-xs">
                      {plan.badge}
                    </span>
                  ) : null}
                </div>

                <p
                  className={`mt-1.5 text-sm leading-relaxed ${
                    featured ? "text-white/80" : "text-[#575757]"
                  }`}
                >
                  {plan.description}
                </p>

                {/* Price */}
                <div className="mt-6">
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1" data-tabular>
                    {pricing.isYearly ? (
                      <span
                        className={`text-lg font-semibold line-through ${
                          featured ? "text-white/60" : "text-[#575757]/75"
                        }`}
                      >
                        {formatINR(plan.monthlyPrice)}
                      </span>
                    ) : null}
                    <span
                      className={`text-4xl font-bold tracking-tight sm:text-[2.625rem] ${
                        featured ? "text-white" : "text-black"
                      }`}
                    >
                      {pricing.perMonthFormatted}
                    </span>
                    <span
                      className={`text-xs font-medium ${
                        featured ? "text-white/75" : "text-[#575757]"
                      }`}
                    >
                      /month
                    </span>
                  </div>

                  <div className="mt-2 flex min-h-[40px] flex-col justify-center">
                    {pricing.isYearly ? (
                      <>
                        <span
                          className={`text-xs font-medium leading-snug ${
                            featured ? "text-white/80" : "text-[#575757]"
                          }`}
                        >
                          Billed annually at {pricing.annualTotalFormatted}/yr
                        </span>
                        <span
                          className={`mt-0.5 text-xs font-semibold ${
                            featured ? "text-[#F0F7FF]" : "text-[#3385F9]"
                          }`}
                        >
                          Save {pricing.annualSavingsFormatted} ({YEARLY_DISCOUNT_PERCENT}% off)
                        </span>
                      </>
                    ) : (
                      <span
                        className={`text-xs font-medium leading-snug ${
                          featured ? "text-white/80" : "text-[#575757]"
                        }`}
                      >
                        Billed monthly · Cancel anytime
                      </span>
                    )}
                  </div>
                </div>

                {/* Full-width CTA */}
                <div className="mt-5">
                  {isUpgradePage && onSelectPlan ? (
                    <button
                      type="button"
                      onClick={() => onSelectPlan(plan)}
                      className={`flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-5 py-3.5 text-sm font-semibold transition-all duration-150 active:scale-[0.99] disabled:pointer-events-none disabled:opacity-50 ${
                        featured
                          ? "bg-white text-[#000812] shadow-xs hover:bg-[#F0F7FF]"
                          : "bg-black text-white hover:bg-[#1E2454]"
                      }`}
                    >
                      {plan.ctaLabel}
                    </button>
                  ) : (
                    <Link
                      href={plan.ctaHref}
                      className={`flex w-full items-center justify-center gap-2 rounded-xl px-5 py-3.5 text-sm font-semibold transition-all duration-150 active:scale-[0.99] ${
                        featured
                          ? "bg-white text-[#000812] shadow-xs hover:bg-[#F0F7FF]"
                          : "bg-black text-white hover:bg-[#1E2454]"
                      }`}
                    >
                      {plan.ctaLabel}
                    </Link>
                  )}
                </div>

                {/* Credits information */}
                <div className="mt-5 flex items-center gap-2">
                  <Sparkles
                    className={`h-4 w-4 shrink-0 ${
                      featured ? "text-white" : "text-[#3385F9]"
                    }`}
                    aria-hidden="true"
                  />
                  <span
                    className={`text-sm font-semibold ${
                      featured ? "text-white" : "text-black"
                    }`}
                  >
                    {plan.creditsPerMonth} credits
                  </span>
                  <span
                    className={`text-xs font-medium ${
                      featured ? "text-white/75" : "text-[#575757]"
                    }`}
                  >
                    per month
                  </span>
                </div>

                {/* Divider */}
                <div
                  className={`my-6 border-t ${
                    featured ? "border-white/20" : "border-black/[0.08]"
                  }`}
                />

                {/* Feature list */}
                <div className="flex-1">
                  <p
                    className={`text-[11px] font-bold uppercase tracking-wider ${
                      featured ? "text-white/80" : "text-[#575757]"
                    }`}
                  >
                    {plan.featuresHeading}
                  </p>
                  <ul className="mt-3.5 space-y-3">
                    {plan.features.map((feature) => (
                      <li
                        key={feature}
                        className="flex items-start gap-2.5 text-[13px] leading-snug"
                      >
                        <span
                          className={`mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full ${
                            featured
                              ? "bg-white/15 text-white"
                              : "border border-black/[0.06] bg-white text-[#3385F9]"
                          }`}
                        >
                          <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
                        </span>
                        <span className={featured ? "text-white/95" : "text-black"}>
                          {feature}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              </article>
            );
          })}
        </div>

        {/* ── Footer links ── */}
        <div className="mt-10 flex flex-col items-center gap-3 border-t border-black/[0.08] pt-6 text-center sm:flex-row sm:justify-between sm:text-left">
          <p className="text-xs text-[#575757]">
            All prices in Indian Rupees (INR). Yearly billing is charged once per year.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs text-[#575757]">
            {legalLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="transition-colors hover:text-black"
              >
                {link.label}
              </Link>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
