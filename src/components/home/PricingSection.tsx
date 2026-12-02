"use client";

import React, { useState } from "react";
import Link from "next/link";
import { Check, ArrowRight, Sparkles, Building2, ShieldCheck } from "lucide-react";

/**
 * Single source of truth for Mavly pricing definitions, formulas, and tiers.
 * Preserved unchanged from Mavly's canonical INR pricing.
 */
export type BillingCycle = "monthly" | "yearly";

export interface PricingPlan {
  id: "free" | "starter" | "creator" | "pro";
  name: string;
  badge?: string;
  tierLabel: string;
  description: string;
  monthlyPrice: number; // Base price in INR
  ctaLabel: string;
  ctaHref: string;
  isPrimaryChoice: boolean;
  features: string[];
}

export interface EnterprisePlan {
  id: "agency" | "custom";
  name: string;
  priceDisplay: string;
  badge: string;
  description: string;
  ctaLabel: string;
  ctaHref: string;
  icon: typeof Building2;
  features: string[];
}

export const YEARLY_DISCOUNT_PERCENT = 20;

export const PRIMARY_PLANS: PricingPlan[] = [
  {
    id: "free",
    name: "Free",
    tierLabel: "Free",
    description: "First-time users and testing",
    monthlyPrice: 0,
    ctaLabel: "Get Started",
    ctaHref: "/login",
    isPrimaryChoice: false,
    features: [
      "10 one-time AI credits",
      "1 active project",
      "AI prompt-based website generation",
      "Chat-based editing and live preview",
      "Basic code viewing and restore",
      "Basic publishing on a Mavly subdomain",
      "Basic project settings",
      "Basic visitor analytics",
    ],
  },
  {
    id: "starter",
    name: "Starter",
    badge: "Most Popular",
    tierLabel: "Starter",
    description: "Individual creators",
    monthlyPrice: 399,
    ctaLabel: "Try the Magic",
    ctaHref: "/login?plan=starter",
    isPrimaryChoice: true,
    features: [
      "100 monthly AI credits",
      "Up to 5 active projects",
      "Everything included in Free",
      "Source-code export and ZIP download",
      "Custom domain connection with SSL",
      "Encrypted project secrets",
      "Standard usage and project limits",
      "Basic scheduled jobs, subject to fair-use limits",
    ],
  },
  {
    id: "creator",
    name: "Creator",
    tierLabel: "Creator",
    description: "Regular website builders",
    monthlyPrice: 599,
    ctaLabel: "Choose Creator",
    ctaHref: "/login?plan=creator",
    isPrimaryChoice: false,
    features: [
      "200 monthly AI credits",
      "Up to 15 active projects",
      "Everything included in Starter",
      "Multiple custom domains",
      "Supabase connection and advanced database workflows",
      "Website visitor analytics with longer history",
      "GitHub repository sync",
      "Version history and rollback",
      "Higher usage limits and priority build queue",
    ],
  },
  {
    id: "pro",
    name: "Pro",
    tierLabel: "Pro",
    description: "Professional developers and commercial projects",
    monthlyPrice: 1999,
    ctaLabel: "Choose Pro",
    ctaHref: "/login?plan=pro",
    isPrimaryChoice: false,
    features: [
      "600 monthly AI credits",
      "Higher project limits, proposed as 50",
      "Everything included in Creator",
      "Advanced scheduled jobs and webhooks",
      "Custom MCP server integrations",
      "Advanced API and project controls",
      "Extended logs and usage insights",
      "Advanced project transfer and cloning",
      "Priority support",
      "Highest standard build priority",
    ],
  },
];

export const ENTERPRISE_PLANS: EnterprisePlan[] = [
  {
    id: "agency",
    name: "Agency",
    priceDisplay: "Custom",
    badge: "Multi-Client Studio",
    description:
      "For digital agencies building, delivering, and managing client websites collaboratively.",
    ctaLabel: "Contact Sales",
    ctaHref: "mailto:hello@mavly.xyz?subject=Mavly%20Agency%20Plan%20Inquiry",
    icon: Building2,
    features: [
      "Multi-client workspace isolation and permissions",
      "Client project handoff and transfer workflows",
      "Bulk custom domain provisioning and management",
      "High-concurrency AI generation allowances",
    ],
  },
  {
    id: "custom",
    name: "Custom",
    priceDisplay: "Custom pricing",
    badge: "Enterprise SLA",
    description:
      "For organizations requiring specialized compute isolation, negotiated limits, or tailored contracts.",
    ctaLabel: "Contact Us",
    ctaHref: "mailto:hello@mavly.xyz?subject=Mavly%20Custom%20Plan%20Inquiry",
    icon: ShieldCheck,
    features: [
      "Dedicated cloud compute sandboxes & isolated databases",
      "Custom SLA guarantees & priority support escalation",
      "Tailored compute and storage quotas per organization",
      "Invoicing, custom purchase orders & enterprise terms",
    ],
  },
];

export function formatINR(amount: number): string {
  if (amount === 0) return "₹0";
  const hasDecimals = amount % 1 !== 0;
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: hasDecimals ? 2 : 0,
  }).format(amount);
}

export function calculatePlanPricing(plan: PricingPlan, cycle: BillingCycle) {
  if (plan.monthlyPrice === 0) {
    return {
      displayMonthly: "₹0",
      integerPart: "₹0",
      decimalPart: "",
      isFree: true,
      annualTotal: 0,
      annualSavings: 0,
      annualTotalFormatted: "₹0",
      annualSavingsFormatted: "₹0",
    };
  }

  if (cycle === "monthly") {
    const formatted = formatINR(plan.monthlyPrice);
    return {
      displayMonthly: formatted,
      integerPart: formatted,
      decimalPart: "",
      isFree: false,
      annualTotal: plan.monthlyPrice * 12,
      annualSavings: 0,
      annualTotalFormatted: formatINR(plan.monthlyPrice * 12),
      annualSavingsFormatted: "₹0",
    };
  }

  const monthlyEquivalent = Math.round(plan.monthlyPrice * (1 - YEARLY_DISCOUNT_PERCENT / 100));
  const annualTotal = Math.round(plan.monthlyPrice * 12 * (1 - YEARLY_DISCOUNT_PERCENT / 100) * 100) / 100;
  const annualSavings = Math.round((plan.monthlyPrice * 12 - annualTotal) * 100) / 100;

  const fullFormatted = formatINR(monthlyEquivalent);
  const dotIndex = fullFormatted.indexOf(".");
  const integerPart = dotIndex !== -1 ? fullFormatted.slice(0, dotIndex) : fullFormatted;
  const decimalPart = dotIndex !== -1 ? fullFormatted.slice(dotIndex) : "";

  return {
    displayMonthly: fullFormatted,
    integerPart,
    decimalPart,
    isFree: false,
    annualTotal,
    annualSavings,
    annualTotalFormatted: formatINR(annualTotal),
    annualSavingsFormatted: formatINR(annualSavings),
  };
}

export interface PricingSectionProps {
  id?: string;
  badge?: string;
  title?: React.ReactNode;
  description?: React.ReactNode;
  showEnterprise?: boolean;
  className?: string;
  isUpgradePage?: boolean;
  userEmail?: string | null;
  onSelectPlan?: (plan: PricingPlan) => void;
}

export function PricingSection({
  id = "pricing",
  badge = "Pricing",
  title = "Transparent pricing for every project.",
  description = "Start building your website today with complimentary starter credits. Upgrade to dedicated resources as your traffic grows.",
  showEnterprise = true,
  className = "",
  isUpgradePage = false,
  userEmail,
  onSelectPlan,
}: PricingSectionProps = {}) {
  const [billingCycle, setBillingCycle] = useState<BillingCycle>("monthly");

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      setBillingCycle((prev) => (prev === "monthly" ? "yearly" : "monthly"));
    }
  };

  return (
    <section id={id} className={`relative bg-white py-20 sm:py-24 md:py-28 ${className}`}>
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        {/* Section Header */}
        <div className="mx-auto mb-12 max-w-2xl text-center sm:mb-16">
          <span className="inline-flex items-center rounded-full bg-[var(--brand-pale-blue)] px-3.5 py-1 text-xs font-semibold tracking-wide text-[var(--brand-blue)]">
            {badge}
          </span>
          <h2 className="mt-4 text-3xl font-bold leading-tight tracking-tight text-foreground sm:text-4xl md:text-5xl">
            {title}
          </h2>
          <p className="mt-4 text-sm leading-relaxed text-muted-foreground sm:text-base">
            {description}
          </p>

          {/* Monthly / Yearly Toggle */}
          <div className="mt-8 flex items-center justify-center">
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
                  Save 20%
                </span>
              </button>
            </div>
          </div>
        </div>

        {/* ── 4 Primary Pricing Cards ── */}
        <div className="grid grid-cols-1 items-stretch gap-6 md:grid-cols-2 lg:grid-cols-4">
          {PRIMARY_PLANS.map((plan) => {
            const pricing = calculatePlanPricing(plan, billingCycle);

            return (
              <div
                key={plan.id}
                className={`relative flex flex-col justify-between rounded-2xl p-6 transition-[border-color,box-shadow] duration-200 sm:p-7 ${
                  plan.isPrimaryChoice
                    ? "border-2 border-[var(--brand-blue)] bg-[var(--brand-pale-blue)]/35 shadow-md"
                    : "border border-border bg-white shadow-xs hover:border-[var(--border-strong)] hover:shadow-md"
                }`}
              >
                <div>
                  <div className="flex min-h-[26px] items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                      {plan.tierLabel}
                    </span>
                    {plan.badge && (
                      <span className="rounded-full bg-[var(--brand-pink)] px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-white">
                        {plan.badge}
                      </span>
                    )}
                  </div>

                  <h3 className="mt-2.5 text-2xl font-bold tracking-tight text-foreground">
                    {plan.name}
                  </h3>

                  <p className="mt-1 min-h-[34px] text-xs leading-relaxed text-muted-foreground">
                    {plan.description}
                  </p>

                  {/* Price */}
                  <div className="mt-5 border-b border-border pb-5">
                    <div className="flex items-baseline gap-0.5" data-tabular>
                      <span className="text-3xl font-bold tracking-tight text-foreground sm:text-4xl">
                        {pricing.integerPart}
                      </span>
                      {pricing.decimalPart && (
                        <span className="text-lg font-bold tracking-tight text-muted-foreground sm:text-xl">
                          {pricing.decimalPart}
                        </span>
                      )}
                      {!pricing.isFree && (
                        <span className="ml-1.5 text-xs font-medium text-muted-foreground">
                          / month
                        </span>
                      )}
                    </div>

                    <div className="mt-2 flex min-h-[38px] flex-col justify-center">
                      {pricing.isFree ? (
                        <span className="text-[11px] font-medium text-muted-foreground">
                          Free forever · No card required
                        </span>
                      ) : billingCycle === "yearly" ? (
                        <>
                          <span className="text-[11px] font-medium leading-tight text-muted-foreground">
                            Effective monthly rate · Billed annually at {pricing.annualTotalFormatted}/yr
                          </span>
                          <span className="mt-0.5 text-[11px] font-semibold text-success">
                            Save {pricing.annualSavingsFormatted} (20% off)
                          </span>
                        </>
                      ) : (
                        <span className="text-[11px] font-medium text-muted-foreground">
                          Billed monthly · Cancel anytime
                        </span>
                      )}
                    </div>
                  </div>

                  {/* Features */}
                  <div className="mt-5 space-y-2.5">
                    {plan.features.map((feat, i) => (
                      <div key={i} className="flex items-start gap-2.5 text-xs leading-snug text-foreground">
                        <Check
                          className="mt-0.5 h-4 w-4 shrink-0 text-[var(--brand-blue)]"
                          aria-hidden="true"
                        />
                        <span>{feat}</span>
                      </div>
                    ))}
                    {plan.id === "free" && (
                      <div className="mt-3 border-t border-border pt-2.5">
                        <p className="text-[11px] leading-snug text-muted-foreground">
                          <span className="font-medium text-foreground">Paid limits:</span> custom
                          domains, advanced developer tools, and premium build capacity.
                        </p>
                      </div>
                    )}
                  </div>
                </div>

                {/* CTA */}
                <div className="mt-8 border-t border-border pt-5">
                  {isUpgradePage && userEmail && plan.id === "free" ? (
                    <Link
                      href="/dashboard"
                      className="mavly-btn-secondary w-full py-2.5 text-xs font-semibold"
                    >
                      <span>Current Plan</span>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    </Link>
                  ) : isUpgradePage && userEmail && onSelectPlan ? (
                    <button
                      type="button"
                      onClick={() => onSelectPlan(plan)}
                      className={`w-full py-2.5 text-xs font-semibold ${
                        plan.isPrimaryChoice ? "mavly-btn-primary" : "mavly-btn-secondary"
                      }`}
                    >
                      <span>{plan.ctaLabel}</span>
                      {plan.isPrimaryChoice ? (
                        <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      )}
                    </button>
                  ) : (
                    <Link
                      href={plan.ctaHref}
                      className={`w-full py-2.5 text-xs font-semibold ${
                        plan.isPrimaryChoice ? "mavly-btn-primary" : "mavly-btn-secondary"
                      }`}
                    >
                      <span>{plan.ctaLabel}</span>
                      {plan.isPrimaryChoice ? (
                        <Sparkles className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      ) : (
                        <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      )}
                    </Link>
                  )}

                  <p className="mt-2.5 text-center text-[11px] text-muted-foreground">
                    {pricing.isFree
                      ? isUpgradePage && userEmail
                        ? "Active Free Tier"
                        : "No credit card required"
                      : isUpgradePage
                        ? "Select plan to review"
                        : "Direct entry to AI workspace"}
                  </p>
                </div>
              </div>
            );
          })}
        </div>

        {/* ── Agency & Custom Plans ── */}
        {showEnterprise && (
          <div className="mt-20 border-t border-border pt-16">
            <div className="mx-auto mb-10 max-w-xl text-center">
              <span className="inline-flex items-center rounded-full bg-[#F3F3F3] px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-muted-foreground">
                Specialized Solutions
              </span>
              <h3 className="mt-3 text-2xl font-bold tracking-tight text-foreground sm:text-3xl">
                Agency &amp; Custom Plans
              </h3>
              <p className="mt-2 text-xs leading-relaxed text-muted-foreground sm:text-sm">
                High-volume delivery, client management, and tailored infrastructure for growing
                businesses and enterprises.
              </p>
            </div>

            <div className="mx-auto grid max-w-4xl grid-cols-1 gap-6 md:grid-cols-2">
              {ENTERPRISE_PLANS.map((item) => {
                const Icon = item.icon;
                return (
                  <div
                    key={item.id}
                    className="flex flex-col justify-between rounded-2xl border border-border bg-[#F3F3F3]/60 p-6 transition-[border-color,box-shadow] duration-200 hover:border-[var(--border-strong)] hover:bg-white hover:shadow-md sm:p-8"
                  >
                    <div>
                      <div className="mb-4 flex items-center justify-between">
                        <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-[var(--brand-pale-blue)] text-[var(--brand-blue)]">
                          <Icon className="h-5 w-5" aria-hidden="true" />
                        </div>
                        <span className="rounded-full border border-border bg-white px-2.5 py-0.5 text-[10px] font-bold uppercase tracking-wide text-foreground">
                          {item.badge}
                        </span>
                      </div>

                      <h4 className="text-xl font-bold tracking-tight text-foreground sm:text-2xl">
                        {item.name}
                      </h4>

                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        {item.description}
                      </p>

                      <div className="mt-4 flex items-baseline gap-1.5">
                        <span className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                          Pricing
                        </span>
                        <span className="text-sm font-bold tracking-tight text-foreground">
                          {item.priceDisplay}
                        </span>
                      </div>

                      <div className="mt-5 space-y-2 border-t border-border pt-4">
                        {item.features.map((feat, fIdx) => (
                          <div
                            key={fIdx}
                            className="flex items-start gap-2 text-xs leading-snug text-foreground"
                          >
                            <Check
                              className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--brand-blue)]"
                              aria-hidden="true"
                            />
                            <span>{feat}</span>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="mt-6 border-t border-border pt-5">
                      <a
                        href={item.ctaHref}
                        className="mavly-btn-secondary w-full py-2.5 text-xs font-semibold"
                      >
                        <span>{item.ctaLabel}</span>
                        <ArrowRight className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        <div className="mx-auto mt-12 max-w-lg text-center text-[11px] text-muted-foreground">
          All prices in Indian Rupees (INR). Annual plans billed as a single annual charge. Need a
          custom plan structure or have questions? Contact our team.
        </div>
      </div>
    </section>
  );
}
