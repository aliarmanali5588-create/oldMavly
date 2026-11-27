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

test("the approved engineering model is the only configured text model", () => {
  assert.equal(ENGINEERING_MODEL_ID, "deepseek/deepseek-v4.1-flash");
  assert.deepEqual(AI_PROVIDER_IDS, ["openrouter"]);
  assert.deepEqual(AI_MODEL_CATALOG, [ENGINEERING_MODEL]);
  assert.deepEqual(OPENROUTER_MODEL_CATALOG.map((model) => model.id), [
    ENGINEERING_MODEL_ID,
  ]);
  assert.equal(configuredDefaultModelId(), ENGINEERING_MODEL_ID);
  assert.deepEqual(clientSelectableModelIds(), [ENGINEERING_MODEL_ID]);
  assert.equal(isClientSelectableModel(ENGINEERING_MODEL_ID), true);
});

test("only the approved model resolves internally; stale persisted model IDs are rejected", () => {
  assert.equal(resolveModel().id, ENGINEERING_MODEL_ID);
  assert.equal(resolveModel(ENGINEERING_MODEL_ID, "repair").id, ENGINEERING_MODEL_ID);
  assert.equal(resolveOpenRouterModel().id, ENGINEERING_MODEL_ID);
  assert.equal(isModelEnabledForProject(ENGINEERING_MODEL_ID), true);

  for (const oldId of [
    "anthropic/claude-opus-5.5",
    "deepseek/deepseek-v4.1-flash-1017",
    "cohere/north-mini-code:free",
    "deepseek/deepseek-v4-pro-0813",
    "anthropic/claude-sonnet-5.5",
    "openai/gpt-6.1-sol",
  ]) {
    assert.throws(() => resolveModel(oldId), /not the configured engineering model/);
    assert.equal(isModelEnabledForProject(oldId), false);
  }
});

test("selection accepts only the approved ID while access verification stays in the runtime checks", () => {
  const access = resolveRequestedModel({ requestedModel: ENGINEERING_MODEL_ID });
  assert.equal(access.ok, true);
  if (access.ok) assert.equal(access.model.id, ENGINEERING_MODEL_ID);

  const selection = resolveGenerationModelSelection({
    requestedModel: ENGINEERING_MODEL_ID,
  });
  assert.equal(selection.ok, true);
  if (selection.ok) assert.equal(selection.model.id, ENGINEERING_MODEL_ID);

  const legacyModel = resolveGenerationModelSelection({
    requestedModel: "anthropic/claude-opus-5.5",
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

test("the approved model cannot be changed by a model or verification environment override", () => {
  const originalDefault = process.env.MAVLY_DEFAULT_MODEL;
  const originalVerify = process.env.MAVLY_ENGINEERING_MODEL_VERIFIED;
  try {
    process.env.MAVLY_DEFAULT_MODEL = "anthropic/claude-opus-5.5";
    process.env.MAVLY_ENGINEERING_MODEL_VERIFIED = "true";
    assert.equal(configuredDefaultModelId(), ENGINEERING_MODEL_ID);
    assert.deepEqual(clientSelectableModelIds(), [ENGINEERING_MODEL_ID]);
    assert.equal(isClientSelectableModel(ENGINEERING_MODEL_ID), true);
  } finally {
    if (originalDefault === undefined) delete process.env.MAVLY_DEFAULT_MODEL;
    else process.env.MAVLY_DEFAULT_MODEL = originalDefault;
    if (originalVerify === undefined) delete process.env.MAVLY_ENGINEERING_MODEL_VERIFIED;
    else process.env.MAVLY_ENGINEERING_MODEL_VERIFIED = originalVerify;
  }
});
