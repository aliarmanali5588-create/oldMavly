import { test } from "node:test";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";

import { resolveDesignTarget } from "../src/lib/design/contract";
import { compileDesignContract } from "../src/lib/design/compiler";
import { renderDesignBrief, MAX_DESIGN_BRIEF_CHARS } from "../src/lib/design/brief";
import { validateDesignContract } from "../src/lib/design/validate";
import { detectCategory, selectRecipe } from "../src/lib/design/recipes";

const base = { projectId: "p", runId: "r", files: [] };

test("exactly one target owns each request", () => {
  assert.equal(resolveDesignTarget({ projectType: "website", generationMode: "standard" }), "STANDARD_WEB");
  assert.equal(resolveDesignTarget({ projectType: "website", generationMode: "3d" }), "IMMERSIVE_3D_WEB");
  assert.equal(resolveDesignTarget({ projectType: "android", generationMode: "3d" }), "ANDROID_APP");
});

test("standard web compiles semantic tokens and recipe-specific layout", () => {
  const c = compileDesignContract({ ...base, prompt: "a restaurant website", projectType: "website", generationMode: "standard" });
  assert.equal(c.target, "STANDARD_WEB");
  assert.equal(c.design.kind, "STANDARD_WEB");
  assert.ok(c.recipeId.startsWith("hospitality"));
  if (c.design.kind === "STANDARD_WEB") {
    assert.ok(Object.keys(c.design.tokens.color).length >= 3);
    assert.ok(c.design.layout.sections.length >= 3);
  }
  assert.equal(validateDesignContract(c).ok, true);
});

test("3D compiles scene, camera, lighting and fallback contracts", () => {
  const c = compileDesignContract({ ...base, prompt: "a luxury automotive 3d experience", projectType: "website", generationMode: "3d" });
  assert.equal(c.target, "IMMERSIVE_3D_WEB");
  assert.equal(c.design.kind, "IMMERSIVE_3D_WEB");
  if (c.design.kind === "IMMERSIVE_3D_WEB") {
    assert.ok(c.design.scene.hierarchy.length > 0);
    assert.ok(c.design.lighting.length > 0);
    assert.ok(c.design.fallback.length > 0);
  }
});

test("Android compiles Compose theme, navigation and UI states", () => {
  const c = compileDesignContract({ ...base, prompt: "an expense tracker app", projectType: "android", generationMode: "standard" });
  assert.equal(c.target, "ANDROID_APP");
  assert.equal(c.design.kind, "ANDROID_APP");
  if (c.design.kind === "ANDROID_APP") {
    assert.ok(c.design.theme.colorTokens.includes("primary"));
    assert.ok(c.design.screens.length > 0);
    assert.ok(c.design.states.includes("error with retry"));
  }
});

test("RTL locale produces direction-aware standard web rules", () => {
  const c = compileDesignContract({ ...base, prompt: "an Arabic business website", projectType: "website", generationMode: "standard", languageCode: "ar" });
  assert.equal(c.intent.locale.direction, "rtl");
  if (c.design.kind === "STANDARD_WEB") {
    assert.ok(c.design.layout.responsive.some((rule) => rule.includes("RTL")));
  }
});

test("design direction is stable across retries", () => {
  const input = { ...base, prompt: "a SaaS dashboard", projectType: "website" as const, generationMode: "standard" as const };
  const a = compileDesignContract(input);
  const b = compileDesignContract(input);
  assert.equal(a.stabilityKey, b.stabilityKey);
  assert.equal(a.recipeId, b.recipeId);
});

test("explicit preferences override automatic recipe selection", () => {
  assert.equal(detectCategory("a corporate site"), "corporate");
  const recipe = selectRecipe({ category: "corporate", explicitPreferences: ["editorial layout"] });
  assert.equal(recipe.id, "editorial-reading-v1");
});

test("design brief is bounded", () => {
  const c = compileDesignContract({ ...base, prompt: "a SaaS landing page", projectType: "website", generationMode: "standard" });
  const brief = renderDesignBrief(c);
  assert.ok(brief.length > 0 && brief.length <= MAX_DESIGN_BRIEF_CHARS);
  assert.ok(brief.includes("PREMIUM DESIGN SPECIFICATION"));
});

test("strategy router compiles one design contract into the existing prompt block", () => {
  const router = readFileSync("src/lib/generation/strategy-router.ts", "utf8");
  assert.ok(router.includes("compileDesignContract("));
  assert.ok(router.includes("renderDesignBrief("));
  assert.ok(router.includes("validateDesignContract("));
  assert.ok(router.includes("promptBlock: designBrief || null"));
  assert.ok(router.includes("promptBlock: [guidance.promptBlock, designBrief]"));
  assert.ok(!router.includes("chatCompletion")); // no second model call
});
