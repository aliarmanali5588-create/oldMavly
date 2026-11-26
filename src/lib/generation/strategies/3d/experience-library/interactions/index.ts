export const interactionPatterns = [
  { id: "pointer-parallax", hook: "src/features/3d/interactions/use3DCapability.ts", bounded: true },
  { id: "scroll-storytelling", hook: "src/features/3d/transitions/useHeroTimeline.ts", bounded: true },
  { id: "keyboard-alternative", hook: "src/features/3d/fallbacks/SceneFallback.tsx", bounded: true },
] as const;
