import { test } from "node:test";
import assert from "node:assert/strict";

import {
  COHERE_NORTH_MINI_CODE_MODEL_ID,
  COHERE_NORTH_MINI_CODE_PROJECTS_ENV,
  OPENROUTER_CLAUDE_SONNET_5_MODEL_ID,
  OPENROUTER_DEEPSEEK_V4_PRO_MODEL_ID,
  OPENROUTER_GPT_6_1_SOL_MODEL_ID,
  clientSelectableModelIds,
  isClientSelectableModel,
  resolveRequestedModel,
} from "../src/lib/ai/models";
import {
  availableGenerationTiers,
  resolveGenerationModelSelection,
  resolveTierModel,
} from "../src/lib/ai/model-tiers";
import { SUPPORTED_MODEL_TIERS } from "../src/lib/model-tier-options";

const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash";

test("a client cannot select an unknown, unverified or ineligible model", () => {
  const env: NodeJS.ProcessEnv = { ...process.env };

  const unknown = resolveRequestedModel({ requestedModel: "openai/made-up", env });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.ok === false && unknown.code, "unknown_model");

  const unverified = resolveRequestedModel({
    requestedModel: OPENROUTER_CLAUDE_SONNET_5_MODEL_ID,
    task: "app-generation",
    env,
  });
  assert.equal(unverified.ok, false);
  assert.equal(unverified.ok === false && unverified.code, "not_verified");

  const wrongTask = resolveRequestedModel({
    requestedModel: OPENROUTER_GPT_6_1_SOL_MODEL_ID,
    task: "app-generation",
    env,
  });
  assert.equal(wrongTask.ok, false);
  assert.equal(wrongTask.ok === false && wrongTask.code, "not_eligible_for_task");

  const cohortOnly = resolveRequestedModel({
    requestedModel: COHERE_NORTH_MINI_CODE_MODEL_ID,
    task: "app-generation",
    projectId: "outside-cohort",
    env,
  });
  assert.equal(cohortOnly.ok, false);
  assert.equal(cohortOnly.ok === false && cohortOnly.code, "not_available_for_project");
});

test("a server-pinned specialist id bypasses only the client rules", () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const pinned = resolveRequestedModel({
    requestedModel: OPENROUTER_DEEPSEEK_V4_PRO_MODEL_ID,
    task: "review",
    env,
    serverPinnedIds: [OPENROUTER_DEEPSEEK_V4_PRO_MODEL_ID],
  });
  assert.equal(pinned.ok, true);
  assert.equal(pinned.ok === true && pinned.model.id, OPENROUTER_DEEPSEEK_V4_PRO_MODEL_ID);

  const notPinned = resolveRequestedModel({
    requestedModel: OPENROUTER_DEEPSEEK_V4_PRO_MODEL_ID,
    task: "review",
    env,
  });
  assert.equal(notPinned.ok, false);
  assert.equal(notPinned.ok === false && notPinned.code, "not_verified");
});

test("only verified, task-eligible, cohort-permitted ids are client-selectable", () => {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    [COHERE_NORTH_MINI_CODE_PROJECTS_ENV]: "inside-cohort",
  };
  assert.deepEqual(clientSelectableModelIds("app-generation", "inside-cohort", env), [
    DEFAULT_MODEL,
    COHERE_NORTH_MINI_CODE_MODEL_ID,
  ]);
  assert.deepEqual(clientSelectableModelIds("app-generation", "outside-cohort", env), [
    DEFAULT_MODEL,
  ]);
  assert.equal(
    isClientSelectableModel(OPENROUTER_CLAUDE_SONNET_5_MODEL_ID, "app-generation", null, env),
    false,
  );
});

test("tiers map to a real server model and unsupported tiers are refused", () => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  assert.deepEqual(availableGenerationTiers(env), [...SUPPORTED_MODEL_TIERS]);

  for (const tier of ["auto", "cheap"]) {
    const resolved = resolveTierModel({ tier, env });
    assert.equal(resolved.ok, true);
    assert.equal(resolved.ok === true && resolved.model.id, DEFAULT_MODEL);
    assert.equal(resolved.ok === true && resolved.tier, tier);
  }

  for (const tier of ["normal", "expensive"]) {
    const resolved = resolveTierModel({ tier, env });
    assert.equal(resolved.ok, false);
    assert.equal(resolved.ok === false && resolved.code, "tier_unavailable");
  }

  const unknown = resolveTierModel({ tier: "turbo", env });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.ok === false && unknown.code, "unknown_tier");
});

test("the generation selection prefers a tier over a legacy model and never downgrades", () => {
  const env: NodeJS.ProcessEnv = { ...process.env };

  const tier = resolveGenerationModelSelection({
    requestedTier: "cheap",
    requestedModel: OPENROUTER_CLAUDE_SONNET_5_MODEL_ID,
    env,
  });
  assert.equal(tier.ok, true);
  assert.equal(tier.ok === true && tier.model.id, DEFAULT_MODEL);
  assert.equal(tier.ok === true && tier.tier, "cheap");

  const legacy = resolveGenerationModelSelection({ requestedModel: "sonnet", env });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.ok === false && legacy.code, "unknown_model");

  const unavailable = resolveGenerationModelSelection({ requestedTier: "normal", env });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.ok === false && unavailable.code, "tier_unavailable");

  const automatic = resolveGenerationModelSelection({ env });
  assert.equal(automatic.ok, true);
  assert.equal(automatic.ok === true && automatic.tier, "auto");
  assert.equal(automatic.ok === true && automatic.model.id, DEFAULT_MODEL);
});
