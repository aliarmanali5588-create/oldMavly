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

/**
 * ⚠️ NO GENERIC PRIMITIVE AS A FINISHED PRODUCT. The old scaffold shipped an
 * icosahedron as the hero and re-exported it as the product showcase, which is
 * exactly what the AUREX run produced. The scaffold now emits a category-aware
 * procedural vehicle: separate body, cabin and four wheels, blueprint-driven
 * materials, lighting and camera, plus a distinct showcase with multiple views.
 * A real GLB/GLTF asset is preferred by the prompt when one is available; the
 * procedural path is the honest fallback, never a placeholder sold as a model.
 */
function heroCanvasSource(blueprint: ThreeDBlueprint): string {
  const camera = JSON.stringify(blueprint.camera.position);
  const fov = blueprint.camera.fov;
  const light = JSON.stringify(blueprint.lighting.key);
  const intensity = blueprint.lighting.intensity;
  const preset = JSON.stringify(blueprint.lighting.preset);
  const materials = JSON.stringify(blueprint.materials, null, 2);
  const automotive = blueprint.category === "automotive";
  const bodyColor = automotive ? "#9a1f2f" : "#d8d8d8";
  return `"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Canvas, useFrame } from "@react-three/fiber";
import { Environment } from "@react-three/drei";
import * as THREE from "three";
import { use3DCapability } from "../interactions/use3DCapability";
import { usePrefersReducedMotion } from "../animations/usePrefersReducedMotion";
import { SceneFallback } from "../fallbacks/SceneFallback";

export const sceneMaterials = ${materials} as const;

function VehicleBody({ color }: { color: string }) {
  const body = useMemo(() => {
    const shape = new THREE.Shape();
    shape.moveTo(-1.8, -0.45);
    shape.lineTo(-1.1, 0.15);
    shape.lineTo(0.5, 0.3);
    shape.lineTo(1.5, 0.05);
    shape.lineTo(1.85, -0.25);
    shape.lineTo(1.85, -0.5);
    shape.lineTo(-1.8, -0.5);
    shape.closePath();
    const geometry = new THREE.ExtrudeGeometry(shape, {
      depth: 1.5, bevelEnabled: true, bevelThickness: 0.12, bevelSize: 0.1, bevelSegments: 2,
    });
    geometry.center();
    return geometry;
  }, []);
  useEffect(() => () => body.dispose(), [body]);
  return <mesh geometry={body} castShadow receiveShadow><meshStandardMaterial color={color} metalness={0.72} roughness={0.28} /></mesh>;
}

function Cabin() {
  const geometry = useMemo(() => new THREE.BoxGeometry(1.5, 0.55, 1.28), []);
  useEffect(() => () => geometry.dispose(), [geometry]);
  return (
    <mesh geometry={geometry} position={[-0.15, 0.62, 0]} castShadow>
      <meshPhysicalMaterial color="#111820" metalness={0.35} roughness={0.12} transparent opacity={0.82} />
    </mesh>
  );
}

function Wheel({ position }: { position: [number, number, number] }) {
  const geometry = useMemo(() => new THREE.CylinderGeometry(0.42, 0.42, 0.24, 24), []);
  useEffect(() => () => geometry.dispose(), [geometry]);
  return (
    <mesh geometry={geometry} position={position} rotation={[Math.PI / 2, 0, 0]} castShadow>
      <meshStandardMaterial color="#151515" roughness={0.85} />
    </mesh>
  );
}

function Vehicle({ color, angle, reducedMotion }: { color: string; angle: number; reducedMotion: boolean }) {
  const group = useRef<THREE.Group>(null);
  const target = [0, Math.PI / 2, Math.PI][angle] ?? 0;
  useFrame((state) => {
    if (!group.current) return;
    const sway = reducedMotion ? 0 : Math.sin(state.clock.elapsedTime * 0.25) * 0.08;
    group.current.rotation.y += (target + sway - group.current.rotation.y) * 0.08;
  });
  return (
    <group ref={group}>
      <VehicleBody color={color} />
      <Cabin />
      <Wheel position={[-1.15, -0.42, 0.78]} />
      <Wheel position={[-1.15, -0.42, -0.78]} />
      <Wheel position={[1.15, -0.42, 0.78]} />
      <Wheel position={[1.15, -0.42, -0.78]} />
    </group>
  );
}

export default function HeroCanvas() {
  const capability = use3DCapability();
  const reducedMotion = usePrefersReducedMotion();
  const [angle, setAngle] = useState(0);
  if (capability === "unavailable") return <SceneFallback label="${automotive ? "Vehicle" : "Product"} composition" />;
  if (capability === "checking") return <div className="scene-loading" aria-hidden="true" />;
  return (
    <div className="scene-stage">
      <Canvas
        dpr={[1, 1.5]}
        camera={{ position: ${camera}, fov: ${fov} }}
        frameloop={reducedMotion ? "demand" : "always"}
        shadows
        gl={{ antialias: true, powerPreference: "high-performance" }}
      >
        <ambientLight intensity={0.55} />
        <directionalLight position={${light}} intensity={${intensity}} castShadow />
        <spotLight position={[-4, 5, -3]} intensity={0.6} angle={0.5} penumbra={0.8} />
        <Vehicle color="${bodyColor}" angle={angle} reducedMotion={reducedMotion} />
        <Environment preset={${preset}} />
      </Canvas>
      <div className="scene-angles" role="group" aria-label="Product views">
        {["front", "side", "rear"].map((view, index) => (
          <button key={view} type="button" onClick={() => setAngle(index)} aria-pressed={angle === index}>{view}</button>
        ))}
      </div>
    </div>
  );
}
`;
}

const PRODUCT_SHOWCASE = `"use client";

import dynamic from "next/dynamic";

const HeroCanvas = dynamic(() => import("../scenes/HeroCanvas"), {
  ssr: false,
  loading: () => <div className="scene-loading" aria-hidden="true" />,
});

export function ProductShowcase() {
  return (
    <section className="product-showcase" aria-label="Product showcase">
      <HeroCanvas />
    </section>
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
    { path: "src/features/3d/scenes/HeroCanvas.tsx", content: heroCanvasSource(blueprint) },
    { path: "src/features/3d/scenes/Environment.tsx", content: `export { HeroScene as Environment } from "./HeroScene";\n` },
    { path: "src/features/3d/product-showcases/ProductShowcase.tsx", content: PRODUCT_SHOWCASE },
    { path: "src/features/3d/interactions/use3DCapability.ts", content: CAPABILITY_HOOK },
    { path: "src/features/3d/animations/usePrefersReducedMotion.ts", content: MOTION_HOOK },
    { path: "src/features/3d/transitions/useHeroTimeline.ts", content: GSAP_TIMELINE },
    { path: "src/features/3d/fallbacks/SceneFallback.tsx", content: FALLBACK_COMPONENT },
    { path: "src/features/3d/materials/materials.ts", content: `export const materials = ${JSON.stringify(blueprint.materials, null, 2)} as const;\n` },
    { path: "src/features/3d/models/procedural.ts", content: `export const proceduralModel = { parts: ["body", "cabin", "wheel.front.left", "wheel.front.right", "wheel.rear.left", "wheel.rear.right"], geometry: "extruded-body+box-cabin+cylindrical-wheels" } as const;\n` },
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
