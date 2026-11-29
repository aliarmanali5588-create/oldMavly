import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AI_MODEL_REGISTRY,
  activeModelIds,
  activeProviderIds,
  engineeringModel,
  findRegisteredModel,
  imageGenerationModel,
  isActiveModelId,
  modelCategoryOf,
  modelsByCategory,
} from "../src/lib/ai/registry";
import { ENGINEERING_MODEL_ID } from "../src/lib/ai/models";
import { DEFAULT_IMAGE_MODEL_ID } from "../src/lib/ai/image-models";

/**
 * ═══ THE TWO-MODEL REGISTRY IS THE ARCHITECTURE ═════════════════════════════
 *
 * These tests pin the claim the admin surfaces make: Mavly runs exactly two
 * models, one for image generation and one for engineering, both through
 * OpenRouter, and nothing else may be routed.
 */

test("the registry contains exactly the two approved models", () => {
  assert.equal(AI_MODEL_REGISTRY.length, 2);
  assert.deepEqual(activeModelIds(), [DEFAULT_IMAGE_MODEL_ID, ENGINEERING_MODEL_ID]);
  assert.deepEqual(activeModelIds(), [
    "black-forest-labs/flux-3-image-klein",
    "deepseek/deepseek-v4.1-flash",
  ]);
});

test("each model carries its category, provider and adapter", () => {
  const image = imageGenerationModel();
  assert.equal(image.id, DEFAULT_IMAGE_MODEL_ID);
  assert.equal(image.label, "FLUX 3 Image Klein");
  assert.equal(image.category, "image-generation");
  assert.equal(image.provider, "openrouter");
  assert.equal(image.adapter, "src/lib/ai/openrouter-images.ts");
  assert.equal(image.active, true);
  assert.equal(image.usage.tokens, false, "an image asset has no text-token metric");
  assert.equal(image.usage.providerCost, true);

  const engineering = engineeringModel();
  assert.equal(engineering.id, ENGINEERING_MODEL_ID);
  assert.equal(engineering.label, "DeepSeek V4.1 Flash");
  assert.equal(engineering.category, "engineering");
  assert.equal(engineering.provider, "openrouter");
  assert.equal(engineering.adapter, "src/lib/ai/openrouter.ts");
  assert.equal(engineering.active, true);
  assert.equal(engineering.usage.tokens, true);
  assert.equal(engineering.usage.providerCost, true);
});

test("one model per category, and the provider list is derived not typed", () => {
  assert.equal(modelsByCategory("image-generation").length, 1);
  assert.equal(modelsByCategory("engineering").length, 1);
  assert.deepEqual(activeProviderIds(), ["openrouter"]);
});

test("only the two approved ids are active; everything else is legacy", () => {
  assert.equal(isActiveModelId(DEFAULT_IMAGE_MODEL_ID), true);
  assert.equal(isActiveModelId(ENGINEERING_MODEL_ID), true);

  for (const retired of [
    "openai/gpt-oss-120b",
    "anthropic/claude-opus-5.5",
    "deepseek/deepseek-v4.1-flash-1017",
    "deepseek/deepseek-v4.1-flash:free",
    "anthropic/claude-opus-4.7",
    "anthropic/claude-sonnet-5.5",
    "openai/gpt-6.1-sol",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isActiveModelId(retired), false, `${String(retired)} must not be active`);
    assert.equal(modelCategoryOf(retired), null);
    assert.equal(findRegisteredModel(retired), null);
  }
});

test("a legacy id resolves to no category rather than throwing", () => {
  // The admin surfaces keep a historical usage row and label it; they never
  // discard it and never present it as current.
  assert.equal(modelCategoryOf("deepseek/deepseek-v4.1-flash-1017"), null);
  assert.equal(modelCategoryOf(ENGINEERING_MODEL_ID), "engineering");
  assert.equal(modelCategoryOf(DEFAULT_IMAGE_MODEL_ID), "image-generation");
});

test("the registry is client-safe: no server-only import and no env read", async () => {
  const source = await import("node:fs").then((fs) =>
    fs.readFileSync(new URL("../src/lib/ai/registry.ts", import.meta.url), "utf8")
  );
  // Strip block and line comments first: the prose in this module *describes*
  // `process.env` and `server-only`, and a naive match would read that as a
  // dependency. Only executable lines are checked.
  const code = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");

  const importLines = code
    .split("\n")
    .filter((line) => line.trimStart().startsWith("import "));
  assert.deepEqual(importLines, [
    'import { ENGINEERING_MODEL_ID } from "./models";',
    'import { DEFAULT_IMAGE_MODEL_ID } from "./image-models";',
  ]);
  assert.doesNotMatch(code, /from "server-only"/);
  assert.doesNotMatch(code, /process\.env/);
  assert.doesNotMatch(code, /from "node:/);
});
