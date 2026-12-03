/**
 * ═══ SINGLE FRONTEND PRICING SOURCE ══════════════════════════════════════════
 *
 * Every pricing surface in Mavly — the marketing homepage section, `/pricing`,
 * `/upgrade`, the credits packs grid, the FAQ answers and the docs tier cards —
 * reads its plans, prices, credit allowances, features and packs from this file.
 *
 * ⚠️ PRESENTATION ONLY. This module is imported by client components and holds
 * no provider, checkout, ledger or API logic. Changing a number here changes
 * what the UI SHOWS; it does not change what any server charges.
 */

export type BillingCycle = "monthly" | "yearly";

export type PlanId = "starter" | "pro" | "business";

export const YEARLY_DISCOUNT_PERCENT = 20;

/** The guarantee pill beside the billing toggle. */
export const MONEY_BACK_GUARANTEE = "14-day money-back guarantee";

/** The line under the pricing heading. */
export const PRICING_TRUST_LINE = "Trusted by 250k+ users. Cancel anytime.";

export const PRICING_HEADLINE = "Find the right plan for you.";

export const PRICING_FOOTER_LINKS: ReadonlyArray<{ label: string; href: string }> = [
  { label: "*Money-back guarantee terms", href: "/terms#billing" },
  { label: "Terms of Service", href: "/terms" },
  { label: "Privacy Policy", href: "/privacy" },
];

export interface PricingPlan {
  id: PlanId;
  name: string;
  /** The one-line "who is this for" under the plan name. */
  description: string;
  /** Base price in INR, billed monthly. */
  monthlyPrice: number;
  /** Monthly generation credits included with the plan. */
  creditsPerMonth: number;
  ctaLabel: string;
  ctaHref: string;
  /** The blue gradient card with the BEST VALUE badge. */
  featured: boolean;
  badge?: string;
  /** "The essentials:" / "Everything in Starter, plus:" */
  featuresHeading: string;
  features: string[];
}

export const PRICING_PLANS: PricingPlan[] = [
  {
    id: "starter",
    name: "Starter",
    description: "For your first website",
    monthlyPrice: 699,
    creditsPerMonth: 150,
    ctaLabel: "Get Starter",
    ctaHref: "/login?plan=starter",
    featured: false,
    featuresHeading: "The essentials:",
    features: [
      "Publish your website in minutes",
      "Edit anything with AI",
      "Free domain, or connect your own",
      "Free secure hosting, SEO done for you",
      'Remove "Built with Mavly" badge',
      "AI image generation",
      "Built-in contact forms",
    ],
  },
  {
    id: "pro",
    name: "Pro",
    description: "For polished, growing sites",
    monthlyPrice: 1399,
    creditsPerMonth: 350,
    ctaLabel: "Get Pro",
    ctaHref: "/login?plan=pro",
    featured: false,
    featuresHeading: "Everything in Starter, plus:",
    features: [
      "2x the credits of Starter",
      "Faster, more powerful AI",
      "Premium templates",
      "3D Mode for award-level sites",
      "Advanced animations & interactions",
      "Track website analytics",
      "Priority support",
    ],
  },
  {
    id: "business",
    name: "Business",
    description: "For ambitious businesses",
    monthlyPrice: 2799,
    creditsPerMonth: 800,
    ctaLabel: "Get Business",
    ctaHref: "/login?plan=business",
    featured: true,
    badge: "BEST VALUE",
    featuresHeading: "Everything in Pro, plus:",
    features: [
      "5x the credits of Starter",
      "Unlimited websites",
      "Transfer websites and export code",
      "Ideal for ambitious businesses and agencies",
      "Fastest generation queue",
      "Early access to new features",
      "Personal support",
    ],
  },
];

export interface CreditPack {
  id: string;
  name: string;
  credits: number;
  priceINR: number;
  isProvisional: boolean;
}

/**
 * One-time credit packs, shown on `/pricing` and on `/credit-topup`.
 * Final INR catalogue; ids are the package identity handed to the top-up UI.
 */
export const CREDIT_PACKS: CreditPack[] = [
  { id: "pack-1", name: "Pack 1", credits: 90, priceINR: 199, isProvisional: false },
  { id: "pack-2", name: "Pack 2", credits: 225, priceINR: 499, isProvisional: false },
  { id: "pack-3", name: "Pack 3", credits: 360, priceINR: 799, isProvisional: false },
  { id: "pack-4", name: "Pack 4", credits: 450, priceINR: 999, isProvisional: false },
  { id: "pack-5", name: "Pack 5", credits: 675, priceINR: 1499, isProvisional: false },
  { id: "pack-6", name: "Pack 6", credits: 900, priceINR: 1999, isProvisional: false },
  { id: "pack-7", name: "Pack 7", credits: 1125, priceINR: 2499, isProvisional: false },
  { id: "pack-8", name: "Pack 8", credits: 1350, priceINR: 2999, isProvisional: false },
  { id: "pack-9", name: "Pack 9", credits: 1800, priceINR: 3999, isProvisional: false },
  { id: "pack-10", name: "Pack 10", credits: 2250, priceINR: 4999, isProvisional: false },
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

export interface PlanPricing {
  /** The headline per-month figure for the selected cycle. */
  perMonth: number;
  perMonthFormatted: string;
  /** What is actually collected for a year (monthly price × 12 on monthly view). */
  annualTotal: number;
  annualTotalFormatted: string;
  /** Rupees saved over a year on the yearly view. */
  annualSavings: number;
  annualSavingsFormatted: string;
  isYearly: boolean;
}

/**
 * Yearly is exactly 80% of the monthly price, shown as a clean whole-rupee
 * monthly rate, with the annual charge derived from that same rate so the
 * "/month" figure and the yearly total can never disagree.
 */
export function calculatePlanPricing(
  plan: PricingPlan,
  cycle: BillingCycle,
): PlanPricing {
  if (cycle === "yearly") {
    const perMonth = Math.round(plan.monthlyPrice * (1 - YEARLY_DISCOUNT_PERCENT / 100));
    const annualTotal = perMonth * 12;
    const annualSavings = plan.monthlyPrice * 12 - annualTotal;
    return {
      perMonth,
      perMonthFormatted: formatINR(perMonth),
      annualTotal,
      annualTotalFormatted: formatINR(annualTotal),
      annualSavings,
      annualSavingsFormatted: formatINR(annualSavings),
      isYearly: true,
    };
  }

  const annualTotal = plan.monthlyPrice * 12;
  return {
    perMonth: plan.monthlyPrice,
    perMonthFormatted: formatINR(plan.monthlyPrice),
    annualTotal,
    annualTotalFormatted: formatINR(annualTotal),
    annualSavings: 0,
    annualSavingsFormatted: formatINR(0),
    isYearly: false,
  };
}
