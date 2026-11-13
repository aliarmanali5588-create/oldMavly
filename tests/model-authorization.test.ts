import { test } from "node:test";
import assert from "node:assert/strict";

import {
  AI_MODEL_CATALOG,
  AI_PROVIDER_IDS,
  ENGINEERING_MODEL,
  ENGINEERING_MODEL_ID,
  OPENROUTER_MODEL_CATALOG,
  clientSelectableModelIds,
  configuredDefaultModelId,
  isClientSelectableModel,
  isModelEnabledForProject,
  resolveGenerationModelSelection,
  resolveModel,
  resolveOpenRouterModel,
  resolveRequestedModel,
} from "../src/lib/ai/models";

test("the approved engineering model is the only text model and its account access stays unverified", () => {
  assert.equal(ENGINEERING_MODEL_ID, "anthropic/claude-opus-5.5");
  assert.deepEqual(AI_PROVIDER_IDS, ["openrouter"]);
  assert.deepEqual(AI_MODEL_CATALOG, [ENGINEERING_MODEL]);
  assert.deepEqual(OPENROUTER_MODEL_CATALOG.map((model) => model.id), [
    ENGINEERING_MODEL_ID,
  ]);
  assert.equal(configuredDefaultModelId(), ENGINEERING_MODEL_ID);
  assert.equal(ENGINEERING_MODEL.verified, false);
  assert.deepEqual(clientSelectableModelIds(), []);
  assert.equal(isClientSelectableModel(ENGINEERING_MODEL_ID), false);
});

test("only the approved model resolves internally; stale persisted model IDs are rejected", () => {
  assert.equal(resolveModel().id, ENGINEERING_MODEL_ID);
  assert.equal(resolveModel(ENGINEERING_MODEL_ID, "repair").id, ENGINEERING_MODEL_ID);
  assert.equal(resolveOpenRouterModel().id, ENGINEERING_MODEL_ID);
  assert.equal(isModelEnabledForProject(ENGINEERING_MODEL_ID), false);

  for (const oldId of [
    "deepseek/deepseek-v4.1-flash",
    "cohere/north-mini-code:free",
    "deepseek/deepseek-v4-pro-0813",
    "anthropic/claude-sonnet-5.5",
    "openai/gpt-6.1-sol",
  ]) {
    assert.throws(() => resolveModel(oldId), /not the configured engineering model/);
    assert.equal(isModelEnabledForProject(oldId), false);
  }
});

test("request authorization refuses unverified access and every legacy tier", () => {
  const access = resolveRequestedModel({ requestedModel: ENGINEERING_MODEL_ID });
  assert.equal(access.ok, false);
  if (!access.ok) assert.equal(access.code, "not_verified");

  const selection = resolveGenerationModelSelection({
    requestedModel: ENGINEERING_MODEL_ID,
  });
  assert.equal(selection.ok, false);
  if (!selection.ok) assert.equal(selection.code, "not_verified");

  const legacyModel = resolveGenerationModelSelection({
    requestedModel: "deepseek/deepseek-v4.1-flash",
  });
  assert.equal(legacyModel.ok, false);
  if (!legacyModel.ok) assert.equal(legacyModel.code, "unknown_model");

  for (const tier of ["fast", "balanced", "premium", "legacy-tier"]) {
    const result = resolveGenerationModelSelection({
      requestedModel: ENGINEERING_MODEL_ID,
      requestedTier: tier,
    });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.code, "unsupported_selection");
  }
});

test("client selection cannot be enabled by an environment override", () => {
  const originalDefault = process.env.MAVLY_DEFAULT_MODEL;
  const originalVerify = process.env.MAVLY_ENGINEERING_MODEL_VERIFIED;
  try {
    process.env.MAVLY_DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";
    process.env.MAVLY_ENGINEERING_MODEL_VERIFIED = "true";
    assert.equal(configuredDefaultModelId(), ENGINEERING_MODEL_ID);
    assert.deepEqual(clientSelectableModelIds(), []);
    assert.equal(isClientSelectableModel(ENGINEERING_MODEL_ID), false);
  } finally {
    if (originalDefault === undefined) delete process.env.MAVLY_DEFAULT_MODEL;
    else process.env.MAVLY_DEFAULT_MODEL = originalDefault;
    if (originalVerify === undefined) delete process.env.MAVLY_ENGINEERING_MODEL_VERIFIED;
    else process.env.MAVLY_ENGINEERING_MODEL_VERIFIED = originalVerify;
  }
});
