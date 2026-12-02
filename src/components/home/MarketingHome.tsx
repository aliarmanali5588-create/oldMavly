import { ScrollProgressIndicator } from "@/components/common/ScrollProgressIndicator";
import { HomeNavigation } from "@/components/home/HomeNavigation";
import { HeroSection } from "@/components/home/HeroSection";
import { TemplatePreviewSection } from "@/components/home/TemplatePreviewSection";
import { HowItWorksSection } from "@/components/home/HowItWorksSection";
import { BuildInMinutesSection } from "@/components/home/BuildInMinutesSection";
import { DomainSection } from "@/components/home/DomainSection";
import { PricingSection } from "@/components/home/PricingSection";
import { FAQSection } from "@/components/home/FAQSection";
import { HomeFooter } from "@/components/home/HomeFooter";

/**
 * The public marketing page.
 *
 * The route file (`src/app/page.tsx`) owns the metadata — Next.js only
 * reads `metadata` from a route or layout file, never from a component.
 *
 * ═══ SECTION ORDER IS THE SPEC ═══════════════════════════════════════════
 * Hero (with the one chat panel) → template preview → How it works → Build in
 * minutes → Domain → the existing pricing and FAQ sections → footer.
 *
 * ⚠️ WHAT WAS REMOVED, AND WHY. The old page opened with an ambient
 * typography texture, a showcase carousel and two OAuth buttons. All three are
 * gone: the redesign replaced the carousel with a single scenic banner and
 * moved sign-in to `/login`. `ProductShowcaseSection`, `FeaturesSection` and
 * `PromotionalVideoSection` are no longer mounted here — the new sections
 * replace them. Their files are untouched, so anything else that imports them
 * still works.
 *
 * ⚠️ PRICING KEEPS ITS CONTENT. It is the same component with the same plans
 * and the same behaviour; it only gained the `pricing` id so the nav can
 * scroll to it.
 */
export default function MarketingHome() {
  return (
    <div className="min-h-screen bg-white text-foreground mavly-page-enter">
      {/* Top edge scroll progress indicator */}
      <ScrollProgressIndicator />

      {/* Navigation */}
      <HomeNavigation />

      <main>
        {/* Hero: scenic banner + the single chat input */}
        <HeroSection />

        {/* Template placeholders */}
        <TemplatePreviewSection />

        {/* How it works — three cards */}
        <HowItWorksSection />

        {/* Build in minutes — video frame */}
        <BuildInMinutesSection />

        {/* Domain — dark band with the illustrative search field */}
        <DomainSection />

        {/* Pricing — unchanged content, now addressable by the nav */}
        <PricingSection id="pricing" />

        {/* FAQs */}
        <FAQSection />
      </main>

      {/* Footer */}
      <HomeFooter />
    </div>
  );
}
