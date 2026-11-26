import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGenerationMode, routeGenerationStrategy } from "../src/lib/generation/strategy-router";
import { createCreativeDirection } from "../src/lib/generation/strategies/3d/creative-director";
import { createBlueprint, validateBlueprint } from "../src/lib/generation/strategies/3d/blueprint";
import { plan3DDependencies, REQUIRED_3D_PACKAGES } from "../src/lib/generation/strategies/3d/dependency-manager";
import { plan3DAssets } from "../src/lib/generation/strategies/3d/asset-planner";
import { evaluateVisualQA, staticVisualEvidence } from "../src/lib/generation/strategies/3d/visual-qa";
import { checkPerformanceBudget, DEFAULT_PERFORMANCE_BUDGET } from "../src/lib/generation/strategies/3d/performance";
import { installCommand } from "../src/lib/runtime-sandbox/policy";

const packageJson = JSON.stringify({
  name: "customer-site",
  private: true,
  scripts: { dev: "next dev", build: "next build" },
  dependencies: { next: "16.4.6", react: "19.3.1", "react-dom": "19.3.1" },
});

test("generation mode defaults to standard and rejects unknown values", () => {
  assert.equal(parseGenerationMode(undefined), "standard");
  assert.equal(parseGenerationMode(null), "standard");
  assert.equal(parseGenerationMode("standard"), "standard");
  assert.equal(parseGenerationMode("3d"), "3d");
  assert.equal(parseGenerationMode("premium"), null);
});

test("standard strategy is a no-op and 3d adds deterministic guidance", () => {
  const request = {
    projectId: "demo",
    runId: "00000000-0000-4000-8000-000000000001",
    prompt: "Build a cinematic car showcase",
    files: [{ path: "package.json", content: packageJson }],
    mode: "standard" as const,
  };
  const standard = routeGenerationStrategy(request);
  assert.equal(standard.promptBlock, null);
  assert.deepEqual(standard.files, []);
  const threeD = routeGenerationStrategy({ ...request, mode: "3d" });
  assert.match(threeD.promptBlock ?? "", /3D STUDIO CREATIVE DIRECTION/);
  assert.ok(threeD.files.some((file) => file.path === "src/features/3d/scenes/HeroScene.tsx"));
  assert.equal(threeD.metadata.strategy, "3d");
});

test("creative direction is category-specific and bounded", () => {
  assert.equal(createCreativeDirection("A car dealership").category, "automotive");
  assert.equal(createCreativeDirection("A SaaS analytics platform").category, "saas");
  assert.equal(createCreativeDirection("Something unique").category, "other");
  const direction = createCreativeDirection("A premium ecommerce watch store");
  assert.ok(direction.accessibility.some((value) => /reduced-motion/i.test(value)));
  assert.ok(direction.performanceConstraints.some((value) => /dispose/i.test(value)));
});

test("blueprint validates and fails closed on invalid paths", () => {
  const direction = createCreativeDirection("A hotel booking site");
  const result = validateBlueprint(createBlueprint(direction));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.blueprint.category, "hospitality");
  assert.equal(
    validateBlueprint({ ...result.blueprint, scenes: [{ id: "x", kind: "hero", path: "../evil.tsx" }] }).ok,
    false,
  );
});

test("dependency manager reuses compatible packages and adds only missing ones", () => {
  const files = [
    { path: "package.json", content: packageJson },
    { path: "package-lock.json", content: JSON.stringify({ lockfileVersion: 3, packages: { "": {} } }) },
  ];
  const plan = plan3DDependencies(files);
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.added, REQUIRED_3D_PACKAGES.map((entry) => entry.name).sort());
  assert.equal(plan.lockfilePresent, true);
  const manifest = JSON.parse(plan.manifestContent ?? "{}");
  assert.equal(manifest.scripts.dev, "next dev");
  assert.equal(manifest.dependencies.react, "19.3.1");

  const withThree = files.map((file) =>
    file.path === "package.json"
      ? {
          ...file,
          content: JSON.stringify({
            ...JSON.parse(file.content),
            dependencies: { ...JSON.parse(file.content).dependencies, three: "0.187.0" },
          }),
        }
      : file,
  );
  const reuse = plan3DDependencies(withThree);
  assert.ok(reuse.decisions.some((decision) => decision.name === "three" && decision.action === "reuse"));
  assert.ok(!reuse.added.includes("three"));
});

test("dependency manager refuses unsafe sources and incompatible React", () => {
  const unsafe = plan3DDependencies([
    {
      path: "package.json",
      content: JSON.stringify({
        dependencies: { react: "19.3.1", evil: "git+https://example.com/repo.git" },
      }),
    },
  ]);
  assert.equal(unsafe.ok, false);
  assert.match(unsafe.reason ?? "", /Non-registry/);
  const oldReact = plan3DDependencies([
    {
      path: "package.json",
      content: JSON.stringify({ dependencies: { react: "18.2.0", "react-dom": "18.2.0" } }),
    },
  ]);
  assert.equal(oldReact.ok, false);
  assert.match(oldReact.reason ?? "", /React/);
});

test("asset plan never presents a 2D image as a 3D model", () => {
  const direction = createCreativeDirection("A product store");
  const blueprint = createBlueprint(direction, [{ path: "public/hero.png", url: "https://cdn.example/hero.png" }]);
  const plan = plan3DAssets(blueprint);
  assert.ok(plan.entries.some((entry) => entry.kind === "texture"));
  assert.ok(plan.notes.some((note) => /not GLB\/GLTF/i.test(note)));
});

test("visual QA requires real evidence and static checks are honest", () => {
  const evidence = staticVisualEvidence([
    { path: "src/features/3d/animations/usePrefersReducedMotion.ts", content: "prefers-reduced-motion" },
    { path: "src/features/3d/fallbacks/SceneFallback.tsx", content: "WebGL fallback" },
    { path: "src/features/3d/scenes/HeroScene.tsx", content: "dynamic(() => import(...))" },
    { path: "src/features/3d/models/procedural.ts", content: "dispose()" },
  ]);
  assert.equal(evaluateVisualQA(evidence).status, "unavailable");
  const failed = evaluateVisualQA([
    ...evidence,
    { check: "scene-render", passed: false, source: "runtime-sandbox", detail: "canvas failed" },
  ]);
  assert.equal(failed.status, "failed");
  assert.match(failed.repairInstruction ?? "", /scene-render/);
});

test("performance budget is deterministic and stale lockfiles use safe install", () => {
  const budget = DEFAULT_PERFORMANCE_BUDGET;
  assert.equal(checkPerformanceBudget([], budget).ok, true);
  assert.equal(
    checkPerformanceBudget(
      Array.from({ length: 17 }, (_, index) => ({ path: `src/features/3d/f${index}.ts`, content: "" })),
      budget,
    ).ok,
    false,
  );
  assert.deepEqual(installCommand({ hasLockfile: true, lockfileStale: true }).args.slice(0, 2), [
    "install",
    "--ignore-scripts",
  ]);
  assert.deepEqual(installCommand({ hasLockfile: true }).args.slice(0, 2), ["ci", "--ignore-scripts"]);
});
