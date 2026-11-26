export const transitionPatterns = [
  { id: "gsap-hero-reveal", hook: "src/features/3d/transitions/useHeroTimeline.ts", library: "gsap" },
  { id: "motion-section-entrance", library: "motion", note: "Use the motion React package for component-level entrances." },
  { id: "reduced-motion-static", library: "none", note: "Render one static frame with all content and controls." },
] as const;
