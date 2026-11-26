import type { ThreeDBlueprint } from "./blueprint";
import type { AssetPlan } from "./asset-planner";
import type { DependencyPlan } from "./dependency-manager";
import type { PerformanceBudget } from "./performance";

export interface BuilderOutput {
  files: { path: string; content: string }[];
  metadata: Record<string, string | number | boolean | null>;
}

/**
 * Deterministic 3D scaffolding. The engineering agent still writes the actual
 * application and scene code; these files enforce the customer-project
 * separation, lazy loading, reduced-motion behavior and WebGL fallback that a
 * model can otherwise forget.
 */

const FALLBACK_COMPONENT = `export function SceneFallback({ label }: { label: string }) {
  return (
    <div role="img" aria-label={label} className="scene-fallback">
      <span>{label}</span>
    </div>
  );
}
`;

const CAPABILITY_HOOK = `"use client";

import { useEffect, useState } from "react";

export function use3DCapability() {
  const [state, setState] = useState<"checking" | "available" | "unavailable">("checking");
  useEffect(() => {
    try {
      const canvas = document.createElement("canvas");
      const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
      setState(gl ? "available" : "unavailable");
    } catch {
      setState("unavailable");
    }
  }, []);
  return state;
}
`;

const MOTION_HOOK = `"use client";

import { useEffect, useState } from "react";

export function usePrefersReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    setReduced(query.matches);
    const onChange = (event: MediaQueryListEvent) => setReduced(event.matches);
    query.addEventListener("change", onChange);
    return () => query.removeEventListener("change", onChange);
  }, []);
  return reduced;
}
`;

const SCENE_SHELL = `"use client";

import dynamic from "next/dynamic";

export const HeroScene = dynamic(() => import("./HeroCanvas"), {
  ssr: false,
  loading: () => <div className="scene-loading" aria-hidden="true" />,
});
`;

const HERO_CANVAS = `"use client";

import { Canvas } from "@react-three/fiber";
import { Environment, Float } from "@react-three/drei";
import { use3DCapability } from "../interactions/use3DCapability";
import { usePrefersReducedMotion } from "../animations/usePrefersReducedMotion";
import { SceneFallback } from "../fallbacks/SceneFallback";

function HeroObject() {
  return (
    <Float speed={1.2} rotationIntensity={0.2} floatIntensity={0.35}>
      <mesh castShadow receiveShadow>
        <icosahedronGeometry args={[1.25, 2]} />
        <meshStandardMaterial color="#d8d8d8" roughness={0.35} metalness={0.55} />
      </mesh>
    </Float>
  );
}

export default function HeroCanvas() {
  const capability = use3DCapability();
  const reducedMotion = usePrefersReducedMotion();
  if (capability === "unavailable") return <SceneFallback label="Static hero composition" />;
  if (capability === "checking") return <div className="scene-loading" aria-hidden="true" />;
  return (
    <Canvas
      dpr={[1, 1.5]}
      camera={{ position: [0, 1.4, 5], fov: 42 }}
      frameloop={reducedMotion ? "demand" : "always"}
      gl={{ antialias: true, powerPreference: "high-performance" }}
    >
      <ambientLight intensity={0.55} />
      <directionalLight position={[4, 6, 4]} intensity={1.15} castShadow />
      <HeroObject />
      <Environment preset="studio" />
    </Canvas>
  );
}
`;

const GSAP_TIMELINE = `"use client";

import { useEffect, useRef } from "react";
import gsap from "gsap";

export function useHeroTimeline<T extends HTMLElement>(enabled: boolean) {
  const ref = useRef<T | null>(null);
  useEffect(() => {
    if (!enabled || !ref.current) return;
    const context = gsap.context(() => {
      gsap.fromTo("[data-hero-reveal]", { autoAlpha: 0, y: 24 }, { autoAlpha: 1, y: 0, duration: 0.9, stagger: 0.12, ease: "power3.out" });
    }, ref);
    return () => context.revert();
  }, [enabled]);
  return ref;
}
`;

const SECTION_REVEAL = `"use client";

import { motion, useReducedMotion } from "motion/react";

export function SectionReveal({ children }: { children: React.ReactNode }) {
  const reducedMotion = useReducedMotion();
  if (reducedMotion) return <>{children}</>;
  return (
    <motion.div initial={{ opacity: 0, y: 18 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true }}>
      {children}
    </motion.div>
  );
}
`;

const STYLES = `.scene-fallback {
  display: grid;
  place-items: center;
  min-height: 320px;
  border-radius: 1rem;
  background: linear-gradient(135deg, rgba(120, 120, 120, 0.18), rgba(120, 120, 120, 0.04));
  color: inherit;
}
.scene-loading {
  min-height: 320px;
  border-radius: 1rem;
  background: rgba(120, 120, 120, 0.08);
}
@media (prefers-reduced-motion: reduce) {
  .scene-fallback, .scene-loading { animation: none !important; }
}
`;

const README = `# 3D Studio feature layer

This directory is server-authored scaffolding for the premium 3D experience.
The application's normal content stays in \`app/\`, \`components/\` and \`pages/\`.
3D scenes, models, materials, animations, interactions and fallbacks live here.

- Scenes are lazy-loaded and never rendered during SSR.
- Reduced-motion visitors get a static frame with the same content and controls.
- WebGL failure falls back to a labelled static composition.
- Three.js resources must be disposed on unmount.
- Generated 2D images are textures or backgrounds, not GLB/GLTF models.
`;

export function build3DFeatureFiles(
  blueprint: ThreeDBlueprint,
  _assetPlan: AssetPlan,
  _dependencyPlan: DependencyPlan,
  budget: PerformanceBudget,
): BuilderOutput {
  const files = [
    { path: "src/features/3d/scenes/HeroScene.tsx", content: SCENE_SHELL },
    { path: "src/features/3d/scenes/HeroCanvas.tsx", content: HERO_CANVAS },
    { path: "src/features/3d/scenes/Environment.tsx", content: `export { HeroScene as Environment } from "./HeroScene";\n` },
    { path: "src/features/3d/product-showcases/ProductShowcase.tsx", content: `export { HeroScene as ProductShowcase } from "../scenes/HeroScene";\n` },
    { path: "src/features/3d/interactions/use3DCapability.ts", content: CAPABILITY_HOOK },
    { path: "src/features/3d/animations/usePrefersReducedMotion.ts", content: MOTION_HOOK },
    { path: "src/features/3d/transitions/useHeroTimeline.ts", content: GSAP_TIMELINE },
    { path: "src/features/3d/fallbacks/SceneFallback.tsx", content: FALLBACK_COMPONENT },
    { path: "src/features/3d/materials/materials.ts", content: `export const materials = ${JSON.stringify(blueprint.materials, null, 2)} as const;\n` },
    { path: "src/features/3d/models/procedural.ts", content: `export const proceduralModel = { geometry: "icosahedron", detail: 2 } as const;\n` },
    { path: "src/features/3d/effects/effects.css", content: STYLES },
    { path: "src/features/3d/animations/SectionReveal.tsx", content: SECTION_REVEAL },
    { path: "src/features/3d/README.md", content: README },
  ];
  return {
    files,
    metadata: {
      strategy: "3d",
      blueprintCategory: blueprint.category,
      sceneCount: blueprint.scenes.length,
      scaffoldFiles: files.length,
      lazyScenes: budget.lazyScenes,
      disposeResources: budget.disposeResources,
    },
  };
}
