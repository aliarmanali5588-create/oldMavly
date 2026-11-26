export const scenePatterns = [
  { id: "floating-elements", path: "src/features/3d/scenes/HeroCanvas.tsx", purpose: "Layered depth around the primary message" },
  { id: "particle-environment", path: "src/features/3d/scenes/Environment.tsx", purpose: "Atmospheric background with bounded particle count" },
  { id: "animated-background", path: "src/features/3d/effects/effects.css", purpose: "CSS-first background motion with reduced-motion fallback" },
] as const;
