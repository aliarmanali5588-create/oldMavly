/**
 * Starter template showcase entries reused across the dashboard Home and
 * `/dashboard/templates` views, aligned with `TemplatePreviewSection.tsx` and `/templates`.
 */
export interface StarterTemplateItem {
  id: string;
  title: string;
  category: string;
  description: string;
  tint: string;
  accent: string;
}

export const DASHBOARD_STARTER_TEMPLATES: readonly StarterTemplateItem[] = [
  {
    id: "saas-product",
    title: "SaaS Product",
    category: "Software & AI",
    description: "Hero showcase, interactive pricing matrix, and product workflow grid.",
    tint: "bg-[var(--tint)]",
    accent: "bg-[var(--primary)]",
  },
  {
    id: "creative-studio",
    title: "Creative Studio",
    category: "Agency & Portfolio",
    description: "Editorial typography, full-bleed case study cards, and inquiry CTA.",
    tint: "bg-[#F3F4F6]",
    accent: "bg-[#142F70]",
  },
  {
    id: "modern-storefront",
    title: "Modern Storefront",
    category: "Ecommerce",
    description: "Featured collections, product cards, lookbook band, and streamlined cart layout.",
    tint: "bg-[#FEF1F5]",
    accent: "bg-[#F0447F]",
  },
  {
    id: "editorial-journal",
    title: "Editorial Journal",
    category: "Publishing & Media",
    description: "Magazine layout, featured stories, category index, and newsletter capture.",
    tint: "bg-[#F3F4F6]",
    accent: "bg-[var(--ink)]",
  },
  {
    id: "local-business",
    title: "Local Business",
    category: "Booking & Services",
    description: "Service highlights, customer reviews, team bios, and appointment scheduling.",
    tint: "bg-[var(--tint)]",
    accent: "bg-[var(--primary)]",
  },
  {
    id: "waitlist-launch",
    title: "Waitlist Launch",
    category: "Startup",
    description: "Focused value proposition, early-access signup, and social proof strip.",
    tint: "bg-[#EEF2FF]",
    accent: "bg-[#1E2454]",
  },
] as const;
