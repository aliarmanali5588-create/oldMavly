import { ScrollProgressIndicator } from "@/components/common/ScrollProgressIndicator";
import { HomeNavigation } from "@/components/home/HomeNavigation";
import { HeroSection } from "@/components/home/HeroSection";
import { TemplatePreviewSection } from "@/components/home/TemplatePreviewSection";
import { HowItWorksSection } from "@/components/home/HowItWorksSection";
import { PromotionalVideoSection } from "@/components/home/PromotionalVideoSection";
import { ProductShowcaseSection } from "@/components/home/ProductShowcaseSection";
import { FeaturesSection } from "@/components/home/FeaturesSection";
import { DomainSection } from "@/components/home/DomainSection";
import { PricingSection } from "@/components/home/PricingSection";
import { FAQSection } from "@/components/home/FAQSection";
import { HomeFooter } from "@/components/home/HomeFooter";

export default function MarketingHome() {
  return (
    <div className="min-h-screen bg-white text-foreground mavly-page-enter">
      <ScrollProgressIndicator />
      <HomeNavigation variant="hero" />

      <main>
        <HeroSection />
        <TemplatePreviewSection />
        <HowItWorksSection />
        <PromotionalVideoSection />
        <ProductShowcaseSection />
        <FeaturesSection />
        <DomainSection />
        <PricingSection id="pricing" />
        <FAQSection />
      </main>

      <HomeFooter />
    </div>
  );
}
