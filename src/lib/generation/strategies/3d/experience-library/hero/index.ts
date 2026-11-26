/**
 * Cinematic hero pattern. The generation-ready implementation lives in the
 * builder's HeroScene/HeroCanvas pair; this export documents the reusable
 * pattern and its required constraints for the Creative Director.
 */
export const cinematicHeroPattern = {
  id: "cinematic-hero",
  scenePath: "src/features/3d/scenes/HeroScene.tsx",
  requirements: ["lazy", "reduced-motion", "webgl-fallback", "dpr-cap", "dispose-resources"],
  description: "Low camera, single focal object, generous copy space and a bounded reveal timeline.",
} as const;
