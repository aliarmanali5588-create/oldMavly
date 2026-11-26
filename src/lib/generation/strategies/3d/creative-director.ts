/**
 * Deterministic creative direction. This is a server-authored brief, not a
 * second model call: it selects a visual treatment from the actual website
 * category and bounds the guidance that reaches the existing planner.
 */

export type WebsiteCategory =
  | "automotive"
  | "saas"
  | "ecommerce"
  | "architecture"
  | "portfolio"
  | "hospitality"
  | "other";

export interface CreativeDirection {
  category: WebsiteCategory;
  audience: string;
  personality: string[];
  visualDirection: string;
  typography: string;
  colorSystem: string;
  heroComposition: string;
  sceneObjects: string[];
  lighting: string;
  materials: string[];
  camera: string;
  sections: string[];
  scrollInteractions: string[];
  choreography: string;
  accessibility: string[];
  assetRequirements: string[];
  performanceConstraints: string[];
}

const CATEGORY_RULES: Record<
  WebsiteCategory,
  Pick<
    CreativeDirection,
    | "audience"
    | "personality"
    | "visualDirection"
    | "typography"
    | "colorSystem"
    | "heroComposition"
    | "sceneObjects"
    | "lighting"
    | "materials"
    | "camera"
    | "sections"
    | "scrollInteractions"
    | "choreography"
  >
> = {
  automotive: {
    audience: "prospective buyers and enthusiasts comparing a vehicle visually",
    personality: ["cinematic", "precise", "premium"],
    visualDirection: "Cinematic product scenes with a restrained studio palette and strong silhouette lighting.",
    typography: "Wide-tracked uppercase display headings with a neutral sans body.",
    colorSystem: "Deep graphite, warm silver and one high-contrast accent.",
    heroComposition: "Vehicle as the focal point, low camera, generous negative space for the headline.",
    sceneObjects: ["stylized vehicle form", "ground plane", "subtle reflective environment"],
    lighting: "Three-point studio rig with a soft key and cool rim light.",
    materials: ["brushed metal", "matte paint", "tempered glass"],
    camera: "Slow dolly-in on load; scroll-controlled orbit around the hero object.",
    sections: ["hero", "model highlights", "interior detail", "specifications", "gallery", "test drive CTA"],
    scrollInteractions: ["camera orbit", "detail callouts", "section crossfade"],
    choreography: "GSAP timeline for the hero reveal; Motion for section entrances.",
  },
  saas: {
    audience: "evaluators scanning for product clarity and credibility",
    personality: ["confident", "technical", "approachable"],
    visualDirection: "Layered depth around an abstract product visualization, not decorative noise.",
    typography: "Geometric sans display with highly legible sans body copy.",
    colorSystem: "Dark navy or off-white base, electric blue or indigo accent, restrained neutrals.",
    heroComposition: "Product dashboard metaphor floating over a calm 3D environment with a direct CTA.",
    sceneObjects: ["abstract data panels", "soft gradient field", "floating cards"],
    lighting: "Soft ambient plus one directional light to create depth without glare.",
    materials: ["frosted glass", "matte polymer", "subtle emissive surfaces"],
    camera: "Shallow parallax on pointer; minimal movement on scroll.",
    sections: ["hero", "social proof", "feature depth", "workflow", "integrations", "pricing", "CTA"],
    scrollInteractions: ["layered parallax", "workflow step reveal"],
    choreography: "Motion for UI entrances; GSAP only for a staged product walkthrough.",
  },
  ecommerce: {
    audience: "shoppers who need to inspect a product before buying",
    personality: ["desirable", "tactile", "trustworthy"],
    visualDirection: "Immersive product showcase with honest scale, texture and detail.",
    typography: "Elegant serif or refined sans display with compact utility text.",
    colorSystem: "Warm neutral canvas, product-true color, restrained contrast accent.",
    heroComposition: "Large interactive product with clear price, availability and purchase controls.",
    sceneObjects: ["interactive product model", "pedestal", "soft contact shadow"],
    lighting: "Large softbox key, gentle fill and a controlled rim highlight.",
    materials: ["physically based product material", "brushed metal or ceramic", "matte backdrop"],
    camera: "Orbit constrained to useful product angles; zoom limited to detail inspection.",
    sections: ["hero product", "details", "gallery", "specifications", "reviews", "purchase CTA"],
    scrollInteractions: ["material/detail switch", "gallery transition"],
    choreography: "GSAP for the product reveal; Motion for cart and detail interactions.",
  },
  architecture: {
    audience: "clients assessing space, light and material quality",
    personality: ["spatial", "precise", "editorial"],
    visualDirection: "Architectural visualization with believable scale, daylight and material honesty.",
    typography: "Editorial serif headings with technical sans captions.",
    colorSystem: "Stone, concrete and warm white with a single muted accent.",
    heroComposition: "Wide establishing view of the space with a clear project identity.",
    sceneObjects: ["spatial massing", "floor plane", "glazing and openings"],
    lighting: "Directional daylight with soft ambient bounce.",
    materials: ["concrete", "wood", "glass", "brushed metal"],
    camera: "Slow architectural push-in; scroll-driven walkthrough between fixed viewpoints.",
    sections: ["hero", "concept", "spatial sequence", "materials", "location", "contact"],
    scrollInteractions: ["viewpoint transitions", "material callouts"],
    choreography: "GSAP timeline for the walkthrough; Motion for understated section reveals.",
  },
  portfolio: {
    audience: "visitors judging craft and point of view quickly",
    personality: ["expressive", "curated", "memorable"],
    visualDirection: "Original motion-led composition that supports the work, never a generic particle field.",
    typography: "High-contrast display type with quiet body copy.",
    colorSystem: "Monochrome base plus one signature accent.",
    heroComposition: "A distinctive 3D motif tied to the creator's discipline and a clear intro.",
    sceneObjects: ["signature abstract form", "typographic plane", "soft shadow"],
    lighting: "Graphic directional lighting with strong shape definition.",
    materials: ["matte sculptural surfaces", "glass", "subtle metal"],
    camera: "Controlled reveal with restrained parallax.",
    sections: ["hero", "selected work", "about", "process", "contact"],
    scrollInteractions: ["project transitions", "motif morph"],
    choreography: "GSAP for the signature reveal; Motion for list and card entrances.",
  },
  hospitality: {
    audience: "guests imagining the experience and checking practical details",
    personality: ["warm", "inviting", "refined"],
    visualDirection: "Atmospheric environment with tactile materials and welcoming light.",
    typography: "Elegant display serif with clear reservation-focused body copy.",
    colorSystem: "Warm neutrals, deep accent and natural material tones.",
    heroComposition: "Inviting spatial view with immediate booking or reservation action.",
    sceneObjects: ["warm interior vignette", "soft furnishing forms", "ambient light pools"],
    lighting: "Warm key light with gentle ambient fill.",
    materials: ["wood", "linen", "stone", "aged metal"],
    camera: "Gentle push-in; no disorienting motion.",
    sections: ["hero", "experience", "spaces", "menu or services", "gallery", "booking CTA"],
    scrollInteractions: ["soft parallax", "space-to-space transition"],
    choreography: "GSAP for atmosphere; Motion for booking and gallery interactions.",
  },
  other: {
    audience: "general visitors looking for a clear, credible first impression",
    personality: ["polished", "confident", "purposeful"],
    visualDirection: "A restrained 3D motif that supports the message and business goal.",
    typography: "Clean sans display with readable body copy.",
    colorSystem: "Neutral base with one purposeful accent.",
    heroComposition: "Single meaningful 3D object with a direct headline and action.",
    sceneObjects: ["purposeful abstract form", "ground plane", "soft shadow"],
    lighting: "Soft key and ambient fill.",
    materials: ["matte surface", "subtle glass", "neutral metal"],
    camera: "Minimal entrance move and gentle pointer parallax.",
    sections: ["hero", "value proposition", "features", "proof", "CTA"],
    scrollInteractions: ["layered reveal", "section transition"],
    choreography: "Motion for entrances; GSAP only where a staged timeline adds value.",
  },
};

const CATEGORY_PATTERNS: readonly [WebsiteCategory, RegExp][] = [
  ["automotive", /\b(car|vehicle|auto|automotive|ev|motorcycle|showroom)\b/i],
  ["saas", /\b(saas|software|platform|dashboard|analytics|developer|api|b2b|productivity)\b/i],
  ["ecommerce", /\b(shop|store|ecommerce|e-commerce|product|retail|buy|fashion|jewelry)\b/i],
  ["architecture", /\b(architect|architecture|building|interior|real estate|property|space|studio)\b/i],
  ["portfolio", /\b(portfolio|artist|designer|photographer|creative|personal site)\b/i],
  ["hospitality", /\b(hotel|restaurant|cafe|resort|spa|hospitality|booking|travel)\b/i],
];

export function categorizePrompt(prompt: string): WebsiteCategory {
  for (const [category, pattern] of CATEGORY_PATTERNS) {
    if (pattern.test(prompt)) return category;
  }
  return "other";
}

/** Deterministic plan produced before any code is written. */
export function createCreativeDirection(prompt: string): CreativeDirection {
  const category = categorizePrompt(prompt);
  const rules = CATEGORY_RULES[category];
  return {
    category,
    ...rules,
    accessibility: [
      "Respect prefers-reduced-motion and provide an equivalent static composition.",
      "Provide a WebGL failure fallback that preserves all content and actions.",
      "Keep contrast and focus order valid without the 3D layer.",
      "Expose interactive 3D controls with keyboard-operable alternatives.",
    ],
    assetRequirements: [
      "Use procedural geometry or persisted image URLs only; never invent a model URL.",
      "Reference generated textures only when their persisted URL was supplied by the image stage.",
      "Keep 3D assets under the generated project's public/assets/3d paths.",
    ],
    performanceConstraints: [
      "Lazy-load heavy scenes and suspend them outside the viewport.",
      "Cap device pixel ratio on high-density screens.",
      "Reuse geometry and materials; dispose Three.js resources on unmount.",
      "Provide a lower-detail mobile path and an explicit static fallback.",
      "Keep the hero's first meaningful render independent of remote model downloads.",
    ],
  };
}

export function renderCreativeBrief(direction: CreativeDirection): string {
  return [
    "3D STUDIO CREATIVE DIRECTION (server-authored; follow it unless current files contradict it):",
    `Category: ${direction.category}. Audience: ${direction.audience}.`,
    `Personality: ${direction.personality.join(", ")}.`,
    `Visual direction: ${direction.visualDirection}`,
    `Typography: ${direction.typography}`,
    `Color system: ${direction.colorSystem}`,
    `Hero: ${direction.heroComposition}`,
    `Scene objects: ${direction.sceneObjects.join(", ")}.`,
    `Lighting: ${direction.lighting}`,
    `Materials: ${direction.materials.join(", ")}.`,
    `Camera: ${direction.camera}`,
    `Sections: ${direction.sections.join(" > ")}.`,
    `Scroll interactions: ${direction.scrollInteractions.join(", ")}.`,
    `Choreography: ${direction.choreography}`,
    `Mobile: Use a reduced-detail scene with the same content and actions.`,
    `Accessibility: ${direction.accessibility.join(" ")}`,
    `Assets: ${direction.assetRequirements.join(" ")}`,
    `Performance: ${direction.performanceConstraints.join(" ")}`,
    "Implement the 3D layer in src/features/3d/ and keep ordinary page content in normal components/pages.",
  ].join("\n");
}
