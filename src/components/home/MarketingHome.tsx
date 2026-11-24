
import { ScrollProgressIndicator } from "@/components/common/ScrollProgressIndicator";
import { AmbientTypographyBackground } from "@/components/common/AmbientTypographyBackground";
import { HomeNavigation } from "@/components/home/HomeNavigation";
import { HeroSection } from "@/components/home/HeroSection";
import { ProductShowcaseSection } from "@/components/home/ProductShowcaseSection";
import { FeaturesSection } from "@/components/home/FeaturesSection";
import { PricingSection } from "@/components/home/PricingSection";
import { PromotionalVideoSection } from "@/components/home/PromotionalVideoSection";
import { FAQSection } from "@/components/home/FAQSection";
import { HomeFooter } from "@/components/home/HomeFooter";

/**
 * The public marketing page.
 *
 * The route file (`src/app/page.tsx`) owns the metadata — Next.js only
 * reads `metadata` from a route or layout file, never from a component.
 */
export default function MarketingHome() {
  return (
    <div className="mavly-ambient-host min-h-screen bg-[var(--clay-base)] text-foreground mavly-page-enter">
      {/* Decorative typography texture — lowest layer, never interactive. */}
      <AmbientTypographyBackground />

      {/* Top Edge Neon Scroll Progress Indicator */}
      <ScrollProgressIndicator />

      {/* Navigation */}
      <HomeNavigation />

      <main>
        {/* Hero Section with Headline, Subheading, Google/GitHub Auth, and Showcase Cards */}
        <HeroSection />

        {/* Product Showcase — what Mavly builds, shown on one example */}
        <ProductShowcaseSection />

        {/* Features / Capabilities */}
        <FeaturesSection />

        {/* Pricing */}
        <PricingSection />

        {/* Promotional video */}
        <PromotionalVideoSection />

        {/* FAQs */}
        <FAQSection />
      </main>

      {/* Footer */}
      <HomeFooter />
    </div>
  );
}
