"use client";

import React, { useState } from "react";
import Link from "next/link";
import { Check, ShieldCheck, Sparkles } from "lucide-react";
import {
  MONEY_BACK_GUARANTEE,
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

  return (
    <section id={id} className={`relative bg-white py-16 sm:py-20 ${className}`}>
      <div className="mx-auto max-w-6xl px-4 sm:px-6 lg:px-8">
        {/* ── Header row: plans · guarantee · billing toggle ── */}
        <div className="flex flex-col gap-6 border-b border-border pb-8 lg:flex-row lg:items-end lg:justify-between">
          <div className="max-w-xl">
            {badge ? (
              <span className="mb-3 inline-flex items-center rounded-full bg-[var(--brand-pale-blue)] px-3 py-1 text-[11px] font-semibold tracking-wide text-[var(--brand-blue)]">
                {badge}
              </span>
            ) : null}
            <h2 className="text-3xl font-bold leading-tight tracking-tight text-foreground sm:text-4xl">
              {title}
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
              {description ?? PRICING_TRUST_LINE}
            </p>
            {isUpgradePage && userEmail ? (
              <p className="mt-2 text-[11px] text-muted-foreground">
                Signed in as <span className="font-semibold text-foreground">{userEmail}</span>
              </p>
            ) : null}
          </div>

          <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center lg:flex-col lg:items-end">
            <span className="inline-flex items-center gap-2 rounded-full border border-[#bfdbfe] bg-[#eff6ff] px-3.5 py-1.5 text-xs font-semibold text-[#1d4ed8]">
              <ShieldCheck className="h-4 w-4" aria-hidden="true" />
              {MONEY_BACK_GUARANTEE}
            </span>

            <div
              role="radiogroup"
              aria-label="Billing frequency"
              tabIndex={0}
              onKeyDown={handleKeyDown}
              className="inline-flex select-none items-center rounded-full border border-border bg-[#F3F3F3] p-1 outline-none focus-visible:ring-2 focus-visible:ring-primary/35"
            >
              <button
                type="button"
                role="radio"
                aria-checked={billingCycle === "monthly"}
                onClick={() => setBillingCycle("monthly")}
                className={`cursor-pointer rounded-full px-5 py-2 text-xs font-semibold transition-all duration-150 ${
                  billingCycle === "monthly"
                    ? "bg-white text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                Monthly
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={billingCycle === "yearly"}
                onClick={() => setBillingCycle("yearly")}
                className={`flex cursor-pointer items-center gap-1.5 rounded-full px-5 py-2 text-xs font-semibold transition-all duration-150 ${
                  billingCycle === "yearly"
                    ? "bg-white text-foreground shadow-xs"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <span>Yearly</span>
                <span className="rounded-full bg-[var(--brand-pink)] px-2 py-0.5 text-[10px] font-bold tracking-wide text-white">
                  {YEARLY_DISCOUNT_PERCENT}% OFF
                </span>
              </button>
            </div>
          </div>
        </div>

        {/* ── Three plans ── */}
        <div className="mt-10 grid grid-cols-1 items-stretch gap-6 md:grid-cols-3">
          {PRICING_PLANS.map((plan) => {
            const pricing = calculatePlanPricing(plan, billingCycle);
            const featured = plan.featured;

            return (
              <article
                key={plan.id}
                className={`relative flex flex-col rounded-3xl p-6 transition-[box-shadow,transform] duration-200 sm:p-7 ${
                  featured
                    ? "border border-[#1d4ed8] bg-gradient-to-b from-[#3b82f6] via-[#2563eb] to-[#1d4ed8] text-white shadow-xl"
                    : "border border-border bg-white shadow-xs hover:border-[var(--border-strong)] hover:shadow-md"
                }`}
              >
                {/* Name + badge */}
                <div className="flex min-h-[26px] items-center justify-between gap-2">
                  <h3 className={`text-xl font-bold tracking-tight ${featured ? "text-white" : "text-foreground"}`}>
                    {plan.name}
                  </h3>
                  {plan.badge ? (
                    <span className="rounded-full bg-white px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-[#1d4ed8] shadow-xs">
                      {plan.badge}
                    </span>
                  ) : null}
                </div>

                <p className={`mt-1 text-xs leading-relaxed ${featured ? "text-white/80" : "text-muted-foreground"}`}>
                  {plan.description}
                </p>

                {/* Price */}
                <div className={`mt-6 border-b pb-6 ${featured ? "border-white/20" : "border-border"}`}>
                  <div className="flex items-baseline gap-1" data-tabular>
                    <span className={`text-4xl font-bold tracking-tight ${featured ? "text-white" : "text-foreground"}`}>
                      {pricing.perMonthFormatted}
                    </span>
                    <span className={`text-xs font-medium ${featured ? "text-white/70" : "text-muted-foreground"}`}>
                      /month
                    </span>
                  </div>

                  <div className="mt-2 flex min-h-[36px] flex-col justify-center">
                    {pricing.isYearly ? (
                      <>
                        <span className={`text-[11px] font-medium leading-tight ${featured ? "text-white/75" : "text-muted-foreground"}`}>
                          Billed annually at {pricing.annualTotalFormatted}/yr
                        </span>
                        <span className={`mt-0.5 text-[11px] font-semibold ${featured ? "text-white" : "text-success"}`}>
                          Save {pricing.annualSavingsFormatted} ({YEARLY_DISCOUNT_PERCENT}% off)
                        </span>
                      </>
                    ) : (
                      <span className={`text-[11px] font-medium leading-tight ${featured ? "text-white/75" : "text-muted-foreground"}`}>
                        Billed monthly · Cancel anytime
                      </span>
                    )}
                  </div>

                  {/* Monthly credits */}
                  <div className="mt-4 flex items-center gap-2">
                    <Sparkles
                      className={`h-4 w-4 shrink-0 ${featured ? "text-white" : "text-[var(--brand-blue)]"}`}
                      aria-hidden="true"
                    />
                    <span className={`text-sm font-semibold ${featured ? "text-white" : "text-foreground"}`}>
                      {plan.creditsPerMonth} credits
                    </span>
                    <span className={`text-[11px] font-medium ${featured ? "text-white/70" : "text-muted-foreground"}`}>
                      per month
                    </span>
                  </div>
                </div>

                {/* Features */}
                <div className="mt-6 flex-1">
                  <p className={`text-[11px] font-bold uppercase tracking-wider ${featured ? "text-white/80" : "text-muted-foreground"}`}>
                    {plan.featuresHeading}
                  </p>
                  <ul className="mt-3 space-y-2.5">
                    {plan.features.map((feature) => (
                      <li key={feature} className="flex items-start gap-2.5 text-xs leading-snug">
                        <span
                          className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full ${
                            featured ? "bg-white/20 text-white" : "bg-[#eff6ff] text-[#2563eb]"
                          }`}
                        >
                          <Check className="h-3 w-3" aria-hidden="true" />
                        </span>
                        <span className={featured ? "text-white" : "text-foreground"}>{feature}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                {/* CTA */}
                <div className={`mt-8 border-t pt-5 ${featured ? "border-white/20" : "border-border"}`}>
                  {isUpgradePage && onSelectPlan ? (
                    <button
                      type="button"
                      onClick={() => onSelectPlan(plan)}
                      className={`flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold transition-colors ${
                        featured
                          ? "bg-white text-[#1d4ed8] hover:bg-white/90"
                          : "bg-[#111827] text-white hover:bg-[#0b1220]"
                      }`}
                    >
                      {plan.ctaLabel}
                    </button>
                  ) : (
                    <Link
                      href={plan.ctaHref}
                      className={`flex w-full items-center justify-center gap-2 rounded-xl py-3 text-sm font-semibold transition-colors ${
                        featured
                          ? "bg-white text-[#1d4ed8] hover:bg-white/90"
                          : "bg-[#111827] text-white hover:bg-[#0b1220]"
                      }`}
                    >
                      {plan.ctaLabel}
                    </Link>
                  )}
                </div>
              </article>
            );
          })}
        </div>

        {/* ── Footer links ── */}
        <div className="mt-10 flex flex-col items-center gap-3 border-t border-border pt-6 text-center sm:flex-row sm:justify-between sm:text-left">
          <p className="text-[11px] text-muted-foreground">
            All prices in Indian Rupees (INR). Yearly billing is charged once per year.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-[11px] text-muted-foreground">
            {PRICING_FOOTER_LINKS.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="transition-colors hover:text-foreground"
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
