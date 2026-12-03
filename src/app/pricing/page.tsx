import type { Metadata } from "next";
import { MarketingPageShell } from "@/components/common/MarketingPageShell";
import { PricingSection } from "@/components/home/PricingSection";
import { CreditsPacksSection } from "@/components/pricing/CreditsPacksSection";
import {
  PRICING_PLANS,
  YEARLY_DISCOUNT_PERCENT,
  formatINR,
} from "@/lib/pricing-config";

/** Derived from the shared config so the metadata cannot drift from the page. */
const PRICING_DESCRIPTION = `${PRICING_PLANS.map(
  (plan) => `${plan.name} ${formatINR(plan.monthlyPrice)}`,
).join(", ")} per month — monthly or yearly with ${YEARLY_DISCOUNT_PERCENT}% off. Compare credits, features and one-time credit packs.`;

export const metadata: Metadata = {
  title: "Pricing Plans — Mavly AI Website Builder",
  description: PRICING_DESCRIPTION,
  openGraph: {
    title: "Pricing Plans — Mavly AI Website Builder",
    description: PRICING_DESCRIPTION,
    images: ["/mavly_wordmark_light.png"],
  },
};

export default function PricingPage() {
  return (
    <MarketingPageShell>
      <PricingSection />
      <CreditsPacksSection />
    </MarketingPageShell>
  );
}
