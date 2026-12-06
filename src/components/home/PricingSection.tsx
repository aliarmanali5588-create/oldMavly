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
          className="mx-1 inline-block h-[0.95em] w-[0.95em] -translate-y-[0.06em] -rotate-[8deg] select-none object-contain align-middle sm:mx-1.5"
        />{" "}
        plan for <span className="hl">you.</span>
      </>
    ) : (
      title
    );

  return (
    <section id={id} className={`section relative bg-[var(--bg)] ${className}`}>
      <div className="container">
        {/* ── Centered header & billing toggle ── */}
        <div className="reveal mx-auto flex max-w-3xl flex-col items-center text-center">
          {badge ? (
            <span className="badge mb-4">
              {badge}
            </span>
          ) : null}

          <h2 className="font-semibold tracking-[-0.035em] text-[var(--ink)]">
            {renderedTitle}
          </h2>

          <p className="mt-4 max-w-xl text-base leading-relaxed text-[var(--ink-3)] sm:text-lg">
            {description ?? PRICING_TRUST_LINE}
          </p>

          {isUpgradePage && userEmail ? (
            <p className="mt-2 text-xs text-[var(--ink-3)]">
              Signed in as <span className="font-semibold text-[var(--ink)]">{userEmail}</span>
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
                className="relative inline-flex select-none items-center gap-1 rounded-full border border-[var(--line)] bg-[var(--surface-2)] p-1.5 outline-none focus-visible:outline-2 focus-visible:outline-[var(--accent)] focus-visible:outline-offset-3"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={billingCycle === "monthly"}
                  onClick={() => setBillingCycle("monthly")}
                  className={cn(
                    "relative z-10 cursor-pointer rounded-full px-5 py-2 text-xs font-semibold transition-colors duration-200 sm:px-6 sm:text-sm",
                    billingCycle === "monthly"
                      ? "text-[var(--ink)]"
                      : "text-[var(--ink-3)] hover:text-[var(--ink)]",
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
                      className="absolute inset-0 -z-10 rounded-full border border-[var(--line-strong)] bg-[var(--surface)] shadow-[var(--sh-2)]"
                    />
                  )}
                  Monthly
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={billingCycle === "yearly"}
                  onClick={() => setBillingCycle("yearly")}
                  className={cn(
                    "relative z-10 flex cursor-pointer items-center gap-2 rounded-full px-5 py-2 text-xs font-semibold transition-colors duration-200 sm:px-6 sm:text-sm",
                    billingCycle === "yearly"
                      ? "text-[var(--ink)]"
                      : "text-[var(--ink-2)] hover:text-[var(--ink)]",
                  )}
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
                      className="absolute inset-0 -z-10 rounded-full border border-[var(--line-strong)] bg-[var(--surface)] shadow-[var(--sh-2)]"
                    />
                  )}
                  <span>Yearly</span>
                  <span className="rounded-full bg-[var(--peach-soft)] px-2.5 py-0.5 text-[10px] font-bold tracking-wide text-[var(--accent)]">
                    {YEARLY_DISCOUNT_PERCENT}% OFF
                  </span>
                </button>
              </div>
            </LayoutGroup>
          </div>
        </div>

        {/* ── Three plans ── */}
        <div
          className="reveal mt-14 grid grid-cols-1 items-stretch gap-6 md:grid-cols-2 lg:grid-cols-3"
          style={{ "--d": 1 } as React.CSSProperties}
        >
          {PRICING_PLANS.map((plan) => {
            const pricing = calculatePlanPricing(plan, billingCycle);
            const featured = plan.featured;

            return (
              <article
                key={plan.id}
                className={cn(
                  "relative flex flex-col rounded-[24px] border p-7 transition-all duration-300 ease-[var(--ease)] sm:p-8 last:md:col-span-2 last:md:mx-auto last:md:w-full last:md:max-w-[calc(50%-0.75rem)] lg:last:col-span-1 lg:last:max-w-none",
                  featured
                    ? "border-black bg-black text-[#C9C5C4] shadow-[var(--sh-3)] lg:-translate-y-2"
                    : "border-[var(--line)] bg-[var(--surface)] text-[var(--ink)] shadow-[var(--sh-1)] hover:-translate-y-1.5 hover:border-[var(--line-strong)] hover:shadow-[var(--sh-3)]",
                )}
              >
                {/* ── Upper pricing panel ── */}
                <div>
                  {/* Plan Name + Featured Badge */}
                  <div className="flex min-h-[28px] items-center justify-between gap-3">
                    <h3
                      className={cn(
                        "text-xl font-semibold tracking-[-0.02em] sm:text-2xl",
                        featured ? "text-white" : "text-[var(--ink)]",
                      )}
                    >
                      {plan.name}
                    </h3>
                    {plan.badge ? (
                      <span className="shrink-0 rounded-full bg-[var(--accent)] px-3 py-1 text-xs font-semibold tracking-tight text-white">
                        {plan.badge}
                      </span>
                    ) : null}
                  </div>

                  <p
                    className={cn(
                      "mt-2 text-sm leading-relaxed",
                      featured ? "text-[#A8A3A2]" : "text-[var(--ink-3)]",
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
                          "text-[3rem] font-semibold leading-none tracking-[-0.05em]",
                          featured ? "text-white" : "text-[var(--ink)]",
                        )}
                      />
                      <span
                        className={cn(
                          "shrink-0 text-sm font-medium",
                          featured ? "text-[#A8A3A2]" : "text-[var(--ink-3)]",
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
                              featured ? "text-white/55" : "text-[var(--ink-3)]",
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
                                featured ? "text-[#C9C5C4]" : "text-[var(--ink-3)]",
                              )}
                            >
                              Billed annually at {pricing.annualTotalFormatted}/yr
                            </span>
                            <span
                              className={cn(
                                "mt-0.5 text-xs font-semibold",
                                featured ? "text-[var(--peach)]" : "text-[var(--accent)]",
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
                                featured ? "text-[#C9C5C4]" : "text-[var(--ink-3)]",
                              )}
                            >
                              Billed monthly · Cancel anytime
                            </span>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  </div>

                  {/* Full-width pill CTA */}
                  <div className="mt-6">
                    {isUpgradePage && onSelectPlan ? (
                      <button
                        type="button"
                        onClick={() => onSelectPlan(plan)}
                        className={cn(
                          "flex h-12 w-full cursor-pointer items-center justify-center gap-2 rounded-full px-6 text-sm font-semibold transition-all duration-200 ease-[var(--ease)] hover:-translate-y-0.5 active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50",
                          featured
                            ? "bg-white text-black hover:bg-[var(--peach)]"
                            : "bg-[var(--ink)] text-[var(--bg)] shadow-[var(--sh-1)] hover:shadow-[var(--sh-3)]",
                        )}
                      >
                        {plan.ctaLabel}
                      </button>
                    ) : (
                      <Link
                        href={plan.ctaHref}
                        className={cn(
                          "flex h-12 w-full items-center justify-center gap-2 rounded-full px-6 text-sm font-semibold transition-all duration-200 ease-[var(--ease)] hover:-translate-y-0.5 active:scale-[0.97]",
                          featured
                            ? "bg-white text-black hover:bg-[var(--peach)]"
                            : "bg-[var(--ink)] text-[var(--bg)] shadow-[var(--sh-1)] hover:shadow-[var(--sh-3)]",
                        )}
                      >
                        {plan.ctaLabel}
                      </Link>
                    )}
                  </div>
                </div>

                {/* ── Lower card body (credits, divider, features) ── */}
                <div className="mt-6 flex flex-1 flex-col">
                  {/* Credits information */}
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 shrink-0 text-[var(--accent)]" aria-hidden="true" />
                    <span className={cn("text-sm font-semibold", featured ? "text-white" : "text-[var(--ink)]")}>
                      {plan.creditsPerMonth} credits
                    </span>
                    <span className={cn("text-xs font-medium", featured ? "text-[#A8A3A2]" : "text-[var(--ink-3)]")}>
                      per month
                    </span>
                  </div>

                  {/* Divider */}
                  <div className={cn("my-5 border-t", featured ? "border-white/12" : "border-[var(--line)]")} />

                  {/* Feature list */}
                  <div className="flex-1">
                    <p
                      className={cn(
                        "text-[11px] font-semibold uppercase tracking-wider",
                        featured ? "text-[#A8A3A2]" : "text-[var(--ink-3)]",
                      )}
                    >
                      {plan.featuresHeading}
                    </p>
                    <ul className="mt-3.5 space-y-3">
                      {plan.features.map((feature) => (
                        <li
                          key={feature}
                          className="flex items-start gap-2.5 text-sm leading-snug"
                        >
                          <span
                            className={cn(
                              "mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full",
                              featured
                                ? "bg-[#333333] text-white"
                                : "bg-[var(--peach)] text-[#000000]",
                            )}
                          >
                            <Check className="h-3 w-3" strokeWidth={2.5} aria-hidden="true" />
                          </span>
                          <span className={featured ? "text-[#C9C5C4]" : "text-[var(--ink-2)]"}>
                            {feature}
                          </span>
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
        <div className="mt-12 flex flex-col items-center gap-3 border-t border-[var(--line)] pt-6 text-center sm:flex-row sm:justify-between sm:text-left">
          <p className="text-xs text-[var(--ink-3)]">
            All prices in Indian Rupees (INR). Yearly billing is charged once per year.
          </p>
          <div className="flex flex-wrap items-center justify-center gap-x-5 gap-y-2 text-xs text-[var(--ink-3)]">
            {legalLinks.map((link) => (
              <Link
                key={link.href}
                href={link.href}
                className="transition-colors hover:text-[var(--accent)]"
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
