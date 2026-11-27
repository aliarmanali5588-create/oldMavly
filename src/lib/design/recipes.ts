/**
 * Category-aware design recipe registry (deterministic, versioned).
 *
 * Recipes are visual-composition rules, not premade sites. Selection is stable:
 * the same category and explicit preferences always produce the same recipe.
 * Explicit user preferences override automatic choices. No model call, no
 * randomness, no separate design agent.
 */

import type { DesignIntent, DesignTarget } from "./contract";

export interface DesignRecipe {
  id: string;
  category: string;
  visualDirection: string;
  layoutComposition: string[];
  typography: string;
  colorCharacteristics: string;
  spacing: string;
  componentPatterns: string[];
  interactionStyle: string;
  motion: string;
  responsive: string[];
  accessibility: string[];
  performance: string[];
}

const RECIPES: readonly DesignRecipe[] = [
  {
    id: "saas-editorial-v1", category: "saas",
    visualDirection: "confident editorial product story with generous negative space",
    layoutComposition: ["split hero with product proof", "feature triad", "integration strip", "pricing clarity", "single primary CTA rhythm"],
    typography: "geometric sans display, neutral sans body, tight heading tracking",
    colorCharacteristics: "one saturated accent on a near-neutral base, high contrast text",
    spacing: "8px scale, wide section gutters",
    componentPatterns: ["rounded cards", "pill badges", "inline code/product mock", "comparison table"],
    interactionStyle: "immediate, low-friction, keyboard-friendly",
    motion: "subtle entrance and hover transitions only",
    responsive: ["hero stacks before cards", "feature triad collapses to one column", "sticky compact nav"],
    accessibility: ["visible focus", "semantic landmarks", "contrast-checked text"],
    performance: ["no blocking hero video", "system font fallback", "lazy below-fold media"],
  },
  {
    id: "hospitality-sensory-v1", category: "hospitality",
    visualDirection: "warm, sensory, photography-led atmosphere",
    layoutComposition: ["full-bleed image hero", "story band", "menu/experience grid", "reservation CTA", "location footer"],
    typography: "expressive serif display, readable sans body",
    colorCharacteristics: "warm earth tones, cream surfaces, restrained accent",
    spacing: "breathing room, asymmetric editorial gutters",
    componentPatterns: ["image-led cards", "hour/location chips", "testimonial pullquote"],
    interactionStyle: "calm, inviting, clear next step",
    motion: "slow image reveal, no parallax overload",
    responsive: ["hero crops safely", "grid becomes horizontal scroll on mobile", "reservation CTA persists"],
    accessibility: ["alt text for food/space imagery", "large tap targets", "high-contrast booking control"],
    performance: ["responsive images", "blurred placeholders", "defer gallery"],
  },
  {
    id: "commerce-conversion-v1", category: "ecommerce",
    visualDirection: "product-first, trust-forward retail composition",
    layoutComposition: ["product hero with clear offer", "category tiles", "best-seller grid", "trust signals", "cart-forward footer"],
    typography: "clean grotesk display, functional sans body",
    colorCharacteristics: "high-contrast CTA color, neutral product backdrop",
    spacing: "compact grid rhythm, consistent card padding",
    componentPatterns: ["product cards", "price/availability badges", "filter rail", "quantity control"],
    interactionStyle: "fast, decisive, low-friction checkout path",
    motion: "micro-feedback on add-to-cart only",
    responsive: ["filter rail becomes drawer", "two-column grid on tablet", "sticky mobile CTA"],
    accessibility: ["labelled form controls", "focus-visible product actions", "semantic price markup"],
    performance: ["image sizing", "lazy product grid", "minimal client JS"],
  },
  {
    id: "portfolio-curated-v1", category: "portfolio",
    visualDirection: "curated gallery with strong typographic voice",
    layoutComposition: ["statement hero", "selected work grid", "about band", "contact footer"],
    typography: "large expressive display, quiet body",
    colorCharacteristics: "monochrome base with one accent, art-led",
    spacing: "asymmetric, gallery-like",
    componentPatterns: ["case study tiles", "project meta labels", "minimal nav"],
    interactionStyle: "exploratory, content-first",
    motion: "restrained reveal, respect reduced motion",
    responsive: ["work grid reflows to single column", "type scales down", "nav collapses"],
    accessibility: ["descriptive project links", "keyboard gallery navigation", "contrast-safe captions"],
    performance: ["lazy gallery images", "no heavy animation library"],
  },
  {
    id: "corporate-trust-v1", category: "corporate",
    visualDirection: "structured, credible, information-dense business composition",
    layoutComposition: ["statement hero with proof", "services grid", "stats band", "leadership/process", "contact CTA"],
    typography: "traditional sans display, highly legible body",
    colorCharacteristics: "deep brand primary, restrained accent, white surfaces",
    spacing: "regular grid, predictable rhythm",
    componentPatterns: ["service cards", "stat blocks", "process steps"],
    interactionStyle: "clear, formal, action-oriented",
    motion: "minimal, functional",
    responsive: ["grid collapses cleanly", "nav becomes menu", "tables scroll safely"],
    accessibility: ["semantic headings", "labelled links", "contrast-safe palette"],
    performance: ["static-first rendering", "compressed images"],
  },
  {
    id: "editorial-reading-v1", category: "editorial",
    visualDirection: "reading-first, typographic hierarchy with restrained imagery",
    layoutComposition: ["masthead", "lead story", "article grid", "category rails", "newsletter CTA"],
    typography: "serif reading face, sans UI face",
    colorCharacteristics: "paper-like background, ink text, single accent",
    spacing: "column-based, comfortable line length",
    componentPatterns: ["article cards", "byline/meta", "section dividers"],
    interactionStyle: "calm, navigable, scannable",
    motion: "none beyond hover feedback",
    responsive: ["columns collapse", "reading width preserved", "nav becomes drawer"],
    accessibility: ["semantic article structure", "skip link", "readable line height"],
    performance: ["text-first payload", "lazy images"],
  },
  {
    id: "productivity-tool-v1", category: "productivity",
    visualDirection: "focused tool aesthetic with clarity over decoration",
    layoutComposition: ["value hero with workspace preview", "workflow steps", "benefit grid", "integrations", "start CTA"],
    typography: "system sans, compact hierarchy",
    colorCharacteristics: "neutral base, one action color, status colors",
    spacing: "dense but breathable, 4px sub-scale",
    componentPatterns: ["workspace mock", "checklist rows", "keyboard hints"],
    interactionStyle: "keyboard-first, immediate feedback",
    motion: "functional state transitions only",
    responsive: ["workspace preview scales", "steps stack", "compact mobile nav"],
    accessibility: ["keyboard shortcuts documented", "focus rings", "aria-live status"],
    performance: ["small JS bundle", "no blocking fonts"],
  },
  {
    id: "utilitarian-clean-v1", category: "utility",
    visualDirection: "direct, task-focused, minimal visual noise",
    layoutComposition: ["clear purpose hero", "steps", "feature list", "FAQ", "action CTA"],
    typography: "plain sans, strong hierarchy",
    colorCharacteristics: "functional palette, high contrast",
    spacing: "tight, predictable",
    componentPatterns: ["step cards", "FAQ accordion", "inline forms"],
    interactionStyle: "fast, unambiguous",
    motion: "minimal",
    responsive: ["single-column mobile", "readable forms"],
    accessibility: ["labelled inputs", "error messages", "semantic buttons"],
    performance: ["static-first", "no heavy assets"],
  },
];

const DEFAULT_RECIPE = RECIPES[0];

/** Deterministic category detection shared by all modalities. */
export function detectCategory(prompt: string): string {
  const text = prompt.toLowerCase();
  const rules: [string, RegExp][] = [
    ["saas", /\b(saas|subscription|dashboard|analytics|b2b|platform)\b/],
    ["hospitality", /\b(restaurant|cafe|hotel|resort|hospitality|menu|booking|travel)\b/],
    ["ecommerce", /\b(shop|store|ecommerce|e-commerce|product|retail|buy|cart|checkout)\b/],
    ["portfolio", /\b(portfolio|artist|designer|photographer|creative|personal site)\b/],
    ["corporate", /\b(corporate|business|company|agency|consulting|enterprise)\b/],
    ["editorial", /\b(blog|magazine|news|editorial|publication|article|journal)\b/],
    ["productivity", /\b(productivity|task|todo|planner|notes|workflow|collaboration)\b/],
    ["utility", /\b(calculator|tool|converter|tracker|form|utility|generator)\b/],
    ["finance", /\b(finance|banking|fintech|invest|insurance)\b/],
    ["healthcare", /\b(health|clinic|medical|doctor|patient|wellness)\b/],
    ["education", /\b(education|school|course|learning|university|tutor)\b/],
    ["luxury", /\b(luxury|premium|exclusive|high.?end|jewelry|watch)\b/],
    ["social", /\b(community|social|forum|network|members)\b/],
    ["local-services", /\b(plumber|salon|cleaning|repair|local service|booking)\b/],
  ];
  for (const [category, pattern] of rules) if (pattern.test(text)) return category;
  return "other";
}

export function selectRecipe(intent: Pick<DesignIntent, "category" | "explicitPreferences">): DesignRecipe {
  const explicit = intent.explicitPreferences.join(" ").toLowerCase();
  if (/\b(minimal|clean|simple)\b/.test(explicit)) return RECIPES.find((r) => r.id === "utilitarian-clean-v1")!;
  if (/\b(editorial|magazine|reading)\b/.test(explicit)) return RECIPES.find((r) => r.id === "editorial-reading-v1")!;
  return RECIPES.find((r) => r.category === intent.category) ?? DEFAULT_RECIPE;
}

/** All category keys known to the registry, for validation and tests. */
export const DESIGN_CATEGORY_KEYS = RECIPES.map((recipe) => recipe.category);
