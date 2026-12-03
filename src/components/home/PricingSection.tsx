"use client";

import React, { useState } from "react";
import Link from "next/link";
import { AnimatePresence, LayoutGroup, motion } from "framer-motion";
import { Check, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";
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

const DIGITS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9] as const;

interface RollingPriceProps {
  formatted: string;
  className?: string;
  reducedMotion: boolean;
}

/**
 * Financial odometer counter for formatted currency strings.
 * Currency symbols and separators stay fixed while individual digits roll
 * vertically into place without layout shifts or overlapping text.
 */
function RollingPrice({ formatted, className, reducedMotion }: RollingPriceProps) {
  const chars = Array.from(formatted);

  return (
    <span className={cn("inline-flex items-baseline whitespace-nowrap", className)}>
      <span className="sr-only">{formatted}</span>
      <span aria-hidden="true" className="inline-flex items-baseline">
        {chars.map((char, index) => {
          const posFromRight = chars.length - 1 - index;
          const isDigit = char >= "0" && char <= "9";

          if (!isDigit) {
            return (
              <span
                key={`sep-${posFromRight}-${char}`}
                className="inline-flex h-[1.1em] shrink-0 items-center align-bottom leading-none"
              >
                {char}
              </span>
            );
          }

          const digit = Number(char);

          return (
            <span
              key={`digit-${posFromRight}`}
              className="relative inline-block h-[1.1em] w-[0.61em] shrink-0 overflow-hidden align-bottom tabular-nums"
            >
              <span
                className={cn(
                  "flex flex-col items-center",
                  !reducedMotion &&
                    "transition-transform duration-[580ms] ease-[cubic-bezier(0.22,1,0.36,1)]",
                )}
                style={{ transform: `translateY(-${digit * 10}%)` }}
              >
                {DIGITS.map((n) => (
                  <span
                    key={n}
                    className="flex h-[1.1em] w-full shrink-0 items-center justify-center leading-none"
                  >
                    {n}
                  </span>
                ))}
              </span>
            </span>
          );
        })}
      </span>
    </span>
  );
}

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
  const reducedMotion = useReducedMotionSafe();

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

          {/* Centered Monthly / Yearly Toggle with sliding pill */}
          <div className="mt-8 flex w-full justify-center">
            <LayoutGroup id={`pricing-toggle-${id}`}>
              <div
                role="radiogroup"
                aria-label="Billing frequency"
                tabIndex={0}
                onKeyDown={handleKeyDown}
                className="relative inline-flex select-none items-center gap-1 rounded-full border border-black/[0.08] bg-[#F3F3F3] p-1.5 outline-none focus-visible:ring-2 focus-visible:ring-[#3385F9]/40"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={billingCycle === "monthly"}
                  onClick={() => setBillingCycle("monthly")}
                  className={cn(
                    "relative z-10 cursor-pointer rounded-full px-5 py-2 text-xs font-semibold transition-colors duration-200 sm:px-6 sm:text-sm",
                    billingCycle === "monthly"
                      ? "text-[#3385F9]"
                      : "text-[#575757] hover:text-black",
                  )}
                >
                  {billingCycle === "monthly" && (
                    <motion.span
                      layoutId="pricing-billing-pill"
                      aria-hidden="true"
                      transition={
                        reducedMotion
                          ? { duration: 0 }
                          : { duration: 0.34, ease: [0.22, 1, 0.36, 1] }
                      }
                      className="absolute inset-0 -z-10 rounded-full border border-[#3385F9]/25 bg-white shadow-[0_2px_10px_-2px_rgba(51,133,249,0.2)]"
                    />
                  )}
                  Monthly
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={billingCycle === "yearly"}
                  onClick={() => setBillingCycle("yearly")}
                  className="relative z-10 flex cursor-pointer items-center gap-2 rounded-full px-5 py-2 text-xs font-semibold text-[#F9266F] transition-opacity duration-200 hover:opacity-90 sm:px-6 sm:text-sm"
                >
                  {billingCycle === "yearly" && (
                    <motion.span
                      layoutId="pricing-billing-pill"
                      aria-hidden="true"
                      transition={
                        reducedMotion
                          ? { duration: 0 }
                          : { duration: 0.34, ease: [0.22, 1, 0.36, 1] }
                      }
                      className="absolute inset-0 -z-10 rounded-full border border-[#3385F9]/25 bg-white shadow-[0_2px_10px_-2px_rgba(51,133,249,0.2)]"
                    />
                  )}
                  <span>Yearly</span>
                  <span
                    className="rounded-full border border-[#F9266F]/25 bg-[#FEF1F5] px-2.5 py-0.5 text-[10px] font-bold tracking-wide text-[#F9266F]"
                    style={{ textShadow: "0 0 10px rgba(249, 38, 111, 0.42)" }}
                  >
                    {YEARLY_DISCOUNT_PERCENT}% OFF
                  </span>
                </button>
              </div>
            </LayoutGroup>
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
                className="relative flex flex-col rounded-3xl border border-black/[0.06] bg-[#F3F3F3] p-3 text-black transition-[border-color,box-shadow] duration-200 hover:border-black/[0.12] hover:shadow-md sm:p-3.5 last:md:col-span-2 last:md:mx-auto last:md:w-full last:md:max-w-[calc(50%-0.75rem)] lg:last:col-span-1 lg:last:max-w-none"
              >
                {/* ── Upper pricing panel (blue gradient on Business only) ── */}
                <div
                  className={cn(
                    "rounded-2xl p-4 sm:p-5",
                    featured &&
                      "text-white shadow-[0_14px_32px_-12px_rgba(20,47,112,0.45)]",
                  )}
                  style={
                    featured
                      ? {
                          backgroundImage:
                            "linear-gradient(180deg, #69B7FF 0%, #3385F9 48%, #142F70 100%)",
                        }
                      : undefined
                  }
                >
                  {/* Plan Name + Featured Badge */}
                  <div className="flex min-h-[28px] items-center justify-between gap-3">
                    <h3
                      className={cn(
                        "text-xl font-bold tracking-tight sm:text-2xl",
                        featured ? "text-white" : "text-black",
                      )}
                    >
                      {plan.name}
                    </h3>
                    {plan.badge ? (
                      <span className="shrink-0 rounded-full bg-[#F9266F] px-3 py-1 text-[10px] font-bold uppercase tracking-wider text-white shadow-xs">
                        {plan.badge}
                      </span>
                    ) : null}
                  </div>

                  <p
                    className={cn(
                      "mt-1.5 text-sm leading-relaxed",
                      featured ? "text-white/90" : "text-[#575757]",
                    )}
                  >
                    {plan.description}
                  </p>

                  {/* Price row */}
                  <div className="mt-6">
                    <div
                      className="flex min-h-[44px] flex-nowrap items-baseline gap-x-1.5 sm:min-h-[48px]"
                      data-tabular
                    >
                      <RollingPrice
                        formatted={pricing.perMonthFormatted}
                        reducedMotion={reducedMotion}
                        className={cn(
                          "text-4xl font-bold tracking-tight sm:text-[2.35rem] lg:text-[2.15rem] xl:text-[2.5rem]",
                          featured ? "text-white" : "text-black",
                        )}
                      />
                      <span
                        className={cn(
                          "shrink-0 text-xs font-medium",
                          featured ? "text-white/80" : "text-[#575757]",
                        )}
                      >
                        /month
                      </span>

                      <AnimatePresence initial={false}>
                        {pricing.isYearly ? (
                          <motion.span
                            key="orig"
                            initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={reducedMotion ? undefined : { opacity: 0, y: -4 }}
                            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                            className={cn(
                              "ml-1 shrink-0 text-sm font-semibold line-through",
                              featured ? "text-white/70" : "text-[#575757]/75",
                            )}
                          >
                            {formatINR(plan.monthlyPrice)}
                          </motion.span>
                        ) : null}
                      </AnimatePresence>
                    </div>

                    <div className="mt-2 min-h-[42px]">
                      <AnimatePresence initial={false} mode="wait">
                        {pricing.isYearly ? (
                          <motion.div
                            key="yearly-billing"
                            initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={reducedMotion ? undefined : { opacity: 0, y: -4 }}
                            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                            className="flex flex-col justify-center"
                          >
                            <span
                              className={cn(
                                "text-xs font-medium leading-snug",
                                featured ? "text-white/85" : "text-[#575757]",
                              )}
                            >
                              Billed annually at {pricing.annualTotalFormatted}/yr
                            </span>
                            <span
                              className={cn(
                                "mt-0.5 text-xs font-semibold",
                                featured ? "text-[#FFD1E1]" : "text-[#E11D64]",
                              )}
                            >
                              Save {pricing.annualSavingsFormatted} ({YEARLY_DISCOUNT_PERCENT}% off)
                            </span>
                          </motion.div>
                        ) : (
                          <motion.div
                            key="monthly-billing"
                            initial={reducedMotion ? false : { opacity: 0, y: 4 }}
                            animate={{ opacity: 1, y: 0 }}
                            exit={reducedMotion ? undefined : { opacity: 0, y: -4 }}
                            transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
                            className="flex min-h-[42px] items-center"
                          >
                            <span
                              className={cn(
                                "text-xs font-medium leading-snug",
                                featured ? "text-white/85" : "text-[#575757]",
                              )}
                            >
                              Billed monthly · Cancel anytime
                            </span>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  </div>

                  {/* Full-width CTA */}
                  <div className="mt-5">
                    {isUpgradePage && onSelectPlan ? (
                      <button
                        type="button"
                        onClick={() => onSelectPlan(plan)}
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-center gap-2 rounded-xl px-5 py-3.5 text-sm font-semibold transition-all duration-150 active:scale-[0.99] disabled:pointer-events-none disabled:opacity-50",
                          featured
                            ? "bg-white text-[#000812] shadow-xs hover:bg-[#F0F7FF]"
                            : "bg-black text-white hover:bg-[#1E2454]",
                        )}
                      >
                        {plan.ctaLabel}
                      </button>
                    ) : (
                      <Link
                        href={plan.ctaHref}
                        className={cn(
                          "flex w-full items-center justify-center gap-2 rounded-xl px-5 py-3.5 text-sm font-semibold transition-all duration-150 active:scale-[0.99]",
                          featured
                            ? "bg-white text-[#000812] shadow-xs hover:bg-[#F0F7FF]"
                            : "bg-black text-white hover:bg-[#1E2454]",
                        )}
                      >
                        {plan.ctaLabel}
                      </Link>
                    )}
                  </div>
                </div>

                {/* ── Neutral lower card body (credits, divider, features) ── */}
                <div className="flex flex-1 flex-col px-4 pt-5 pb-4 sm:px-5 sm:pt-5 sm:pb-5">
                  {/* Credits information */}
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 shrink-0 text-[#F9266F]" aria-hidden="true" />
                    <span className="text-sm font-semibold text-[#E11D64]">
                      {plan.creditsPerMonth} credits
                    </span>
                    <span className="text-xs font-medium text-[#575757]">per month</span>
                  </div>

                  {/* Divider */}
                  <div className="my-5 border-t border-black/[0.08]" />

                  {/* Feature list */}
                  <div className="flex-1">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-[#575757]">
                      {plan.featuresHeading}
                    </p>
                    <ul className="mt-3.5 space-y-3">
                      {plan.features.map((feature) => (
                        <li
                          key={feature}
                          className="flex items-start gap-2.5 text-[13px] leading-snug"
                        >
                          <span className="mt-0.5 flex h-4.5 w-4.5 shrink-0 items-center justify-center rounded-full border border-black/[0.06] bg-white text-[#3385F9]">
                            <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
                          </span>
                          <span className="text-black">{feature}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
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
