import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_IMAGE_MODEL_ID,
  IMAGE_PLAN_ASPECT_RATIOS,
  IMAGE_PLAN_RESOLUTIONS,
} from "../src/lib/ai/image-models";
import { imageCacheKey, validateImagePlan } from "../src/lib/images/manifest";
import {
  authorizationUsability,
  bindPlannerImageAuthorization,
  parsePlannerImageDecision,
  type PlannerImageAuthorization,
} from "../src/lib/images/authorization";
import { runImageStage } from "../src/lib/images/service";
import { imageJobState, isRetryableImageFailureCode } from "../src/lib/images/lifecycle";
import { imageCostConfig, imageCostInInr, summarizeImageCost } from "../src/lib/images/cost";
import { imagePlanningPolicyFor } from "../src/lib/images/policy";
import { plannerImageAddendum } from "../src/lib/images/prompt";

/**
 * ═══ PLANNER-CONTROLLED IMAGE AUTHORIZATION — PURE ═══════════════════════════
 *
 * Nothing here calls a provider or a database. What is asserted is the
 * boundary: a decision is bound to ONE project and ONE run, an id is derived
 * (never trusted), a contradiction is refused, and no asset becomes a paid
 * request outside a consumed authorization.
 */

const PROJECT = "demo-site";
const RUN = "0f3f6f5e-1c2b-4f7a-9d61-5a3f2f9b7c11";
const MODEL = DEFAULT_IMAGE_MODEL_ID;

function asset(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    assetId: "hero-home",
    pagePath: "/",
    sectionId: "hero",
    purpose: "hero",
    required: true,
    priority: 1,
    prompt: "Editorial photograph of a bright studio workspace, soft daylight",
    aspectRatio: "16:9",
    resolution: "1K",
    alt: "Workspace bathed in daylight",
    ...overrides,
  };
}

function decision(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    imagesRequired: true,
    websiteCategory: "landing",
    visualStyle: "warm editorial photography",
    brandGuidelines: ["muted palette", "no people"],
    reasoningSummary: "The landing page hero needs a real photograph.",
    assets: [asset()],
    ...overrides,
  };
}

function parse(raw: unknown) {
  return parsePlannerImageDecision(raw, {
    maxAssets: 8,
    modelId: MODEL,
    defaultResolution: "1K",
  });
}

// ── the model replacement ───────────────────────────────────────────────────

test("the locked image model is FLUX 3 Image Klein and exposes its verified parameters", () => {
  assert.equal(MODEL, "black-forest-labs/flux-3-image-klein");
  // The retired FLUX.2 slug is not in the plan enums any more.
  assert.equal(IMAGE_PLAN_ASPECT_RATIOS.includes("16:9"), true);
  assert.equal(IMAGE_PLAN_ASPECT_RATIOS.includes("5:4"), true);
  assert.deepEqual([...IMAGE_PLAN_RESOLUTIONS], ["768", "1K", "1.5K", "2K", "4K"]);
});

// ── the decision contract ───────────────────────────────────────────────────

test("a planner decision that requires images is parsed with every field bounded", () => {
  const parsed = parse(decision());
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.decision.imagesRequired, true);
  assert.equal(parsed.decision.websiteCategory, "landing");
  assert.equal(parsed.decision.visualStyle, "warm editorial photography");
  assert.deepEqual(parsed.decision.brandGuidelines, ["muted palette", "no people"]);
  assert.equal(parsed.decision.assets.length, 1);
  assert.equal(parsed.decision.assets[0].resolution, "1K");
  assert.match(parsed.decision.assets[0].cacheKey, /^[a-f0-9]{40}$/);
});

test("a planner decision that declines images authorizes nothing and stays valid", () => {
  const parsed = parse(
    decision({ imagesRequired: false, assets: [], reasoningSummary: "CSS and SVG suffice." }),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.decision.imagesRequired, false);
  assert.equal(parsed.decision.assets.length, 0);

  const bound = bindPlannerImageAuthorization(parsed.decision, {
    projectId: PROJECT,
    runId: RUN,
    modelId: MODEL,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  // `imagesRequired: false` cannot become an execution authorization.
  assert.equal(bound.authorization.imagesRequired, false);
  assert.equal(bound.authorization.assets.length, 0);
});

test("a contradictory decision is refused in both directions", () => {
  const declinedWithAssets = parse(
    decision({ imagesRequired: false, assets: [asset()], reasoningSummary: "No images needed." }),
  );
  assert.equal(declinedWithAssets.ok, false);
  if (declinedWithAssets.ok) return;
  assert.equal(declinedWithAssets.code, "authorization_invalid");

  const requiredWithoutAssets = parse(
    decision({ imagesRequired: true, assets: [] }),
  );
  assert.equal(requiredWithoutAssets.ok, false);

  const missingDecision = parse(decision({ imagesRequired: undefined }));
  assert.equal(missingDecision.ok, false);
  if (missingDecision.ok) return;
  assert.equal(missingDecision.code, "authorization_invalid");
});

test("an approved plan must carry a factual reason, never a reasoning transcript", () => {
  const tooShort = parse(decision({ reasoningSummary: "yes" }));
  assert.equal(tooShort.ok, false);

  const chainOfThought = parse(
    decision({ reasoningSummary: "Let me think step by step about which images to use." }),
  );
  assert.equal(chainOfThought.ok, false);
  if (chainOfThought.ok) return;
  assert.equal(chainOfThought.code, "authorization_invalid");
});

test("asset validation is the same validator the plan has always used", () => {
  const traversal = parse(decision({ assets: [asset({ pagePath: "/../../etc/passwd" })] }));
  assert.equal(traversal.ok, false);

  const badResolution = parse(decision({ assets: [asset({ resolution: "8K" })] }));
  assert.equal(badResolution.ok, false);

  const badId = parse(decision({ assets: [asset({ assetId: "Hero Home" })] }));
  assert.equal(badId.ok, false);

  // The plan validator alone still accepts the widened enums.
  const plan = validateImagePlan({
    siteType: "landing",
    images: [asset({ aspectRatio: "5:4", resolution: "2K" })],
  });
  assert.equal(plan.ok, true);
  if (!plan.ok) return;
  assert.equal(plan.plan.images[0].aspectRatio, "5:4");
  assert.equal(plan.plan.images[0].resolution, "2K");
});

// ── scope binding: another project / another run / a forged id ──────────────

test("an authorization cannot be pointed at another project or another run", () => {
  const parsed = parse(decision({ projectId: "someone-elses-site" }));
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const wrongProject = bindPlannerImageAuthorization(parsed.decision, {
    projectId: PROJECT,
    runId: RUN,
    modelId: MODEL,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(wrongProject.ok, false);
  if (wrongProject.ok) return;
  assert.equal(wrongProject.code, "authorization_scope_mismatch");

  const otherRun = parse(decision({ runId: "11111111-1111-4111-8111-111111111111" }));
  assert.equal(otherRun.ok, true);
  if (!otherRun.ok) return;
  const wrongRun = bindPlannerImageAuthorization(otherRun.decision, {
    projectId: PROJECT,
    runId: RUN,
    modelId: MODEL,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(wrongRun.ok, false);
  if (wrongRun.ok) return;
  assert.equal(wrongRun.code, "authorization_scope_mismatch");
});

test("the decision id is derived, and a model-supplied id is only ever checked", () => {
  const parsed = parse(decision());
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const bound = bindPlannerImageAuthorization(parsed.decision, {
    projectId: PROJECT,
    runId: RUN,
    modelId: MODEL,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) return;
  assert.match(bound.authorization.plannerDecisionId, /^[a-f0-9]{64}$/);
  assert.match(bound.authorization.authorizationHash, /^[a-f0-9]{64}$/);

  // Same decision + same run is deterministic (idempotent authorization).
  const again = bindPlannerImageAuthorization(parsed.decision, {
    projectId: PROJECT,
    runId: RUN,
    modelId: MODEL,
    createdAt: "2026-01-02T00:00:00.000Z",
  });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.equal(again.authorization.plannerDecisionId, bound.authorization.plannerDecisionId);

  // A different run, or a different asset set, is a different authorization.
  const otherRun = bindPlannerImageAuthorization(parsed.decision, {
    projectId: PROJECT,
    runId: "22222222-2222-4222-8222-222222222222",
    modelId: MODEL,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(otherRun.ok, true);
  if (!otherRun.ok) return;
  assert.notEqual(
    otherRun.authorization.plannerDecisionId,
    bound.authorization.plannerDecisionId,
  );

  const forged = parse(
    decision({ plannerDecisionId: "c".repeat(64) }),
  );
  assert.equal(forged.ok, true);
  if (!forged.ok) return;
  const rejected = bindPlannerImageAuthorization(forged.decision, {
    projectId: PROJECT,
    runId: RUN,
    modelId: MODEL,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(rejected.ok, false);
  if (rejected.ok) return;
  assert.equal(rejected.code, "authorization_invalid");

  const malformed = parse(decision({ plannerDecisionId: "not-a-digest" }));
  assert.equal(malformed.ok, false);
});

// ── usability: expired, revoked, consumed ──────────────────────────────────

test("only an unexpired, authorized (not yet consumed) record is usable for a new stage", () => {
  const now = Date.parse("2026-01-01T00:00:00.000Z");
  const base = {
    status: "authorized",
    expiresAt: "2026-01-01T00:15:00.000Z",
    plannerDecisionId: "a".repeat(64),
  };

  assert.equal(authorizationUsability(base, now).usable, true);

  assert.equal(
    authorizationUsability({ ...base, status: "expired" }, now).code,
    "authorization_expired",
  );
  assert.equal(
    authorizationUsability({ ...base, status: "revoked" }, now).code,
    "authorization_revoked",
  );
  assert.equal(
    authorizationUsability({ ...base, status: "consumed" }, now).code,
    "authorization_consumed",
  );
  assert.equal(
    authorizationUsability({ ...base, expiresAt: "2025-12-31T23:59:00.000Z" }, now).code,
    "authorization_expired",
  );
  assert.equal(
    authorizationUsability({ ...base, expiresAt: "not a date" }, now).code,
    "authorization_expired",
  );
  assert.equal(
    authorizationUsability({ ...base, plannerDecisionId: "short" }, now).code,
    "authorization_invalid",
  );
});

// ── cache key ──────────────────────────────────────────────────────────────

test("the cache key is deterministic, normalized, and purpose-sensitive", () => {
  const base = {
    prompt: "  A RED Fox in Snow  ",
    modelId: MODEL,
    resolution: "1K" as const,
    aspectRatio: "16:9" as const,
  };
  const key = imageCacheKey({ ...base, purpose: "hero" });

  // Case and whitespace do not create a new image.
  assert.equal(
    imageCacheKey({ ...base, prompt: "a red fox in snow", purpose: "hero" }),
    key,
  );
  // A different purpose, ratio, resolution or model does.
  assert.notEqual(imageCacheKey({ ...base, purpose: "product" }), key);
  assert.notEqual(
    imageCacheKey({ ...base, aspectRatio: "1:1", purpose: "hero" }),
    key,
  );
  assert.notEqual(
    imageCacheKey({ ...base, resolution: "2K", purpose: "hero" }),
    key,
  );
  // A genuinely different prompt is never treated as "similar".
  assert.notEqual(
    imageCacheKey({ ...base, prompt: "a red fox in rain", purpose: "hero" }),
    key,
  );
});

// ── job lifecycle ──────────────────────────────────────────────────────────

test("the job lifecycle distinguishes retryable from permanent failure", () => {
  assert.equal(imageJobState({ status: "planned" }), "pending");
  assert.equal(imageJobState({ status: "generating" }), "processing");
  assert.equal(imageJobState({ status: "ready" }), "completed");
  assert.equal(imageJobState({ status: "deferred" }), "deferred");
  assert.equal(imageJobState({ status: "skipped" }), "cancelled");
  assert.equal(imageJobState({ status: "planned", cancelled: true }), "cancelled");

  // Attempts remain: a transient failure is retryable.
  assert.equal(
    imageJobState({
      status: "failed",
      failureCode: "TIMEOUT",
      attemptCount: 1,
      maxAttempts: 2,
    }),
    "retryable_failed",
  );
  // A permanent provider answer is never retried.
  assert.equal(
    imageJobState({
      status: "failed",
      failureCode: "INVALID_REQUEST",
      attemptCount: 1,
      maxAttempts: 2,
    }),
    "permanent_failed",
  );
  // Budget exhausted: the same transient code is now permanent.
  assert.equal(
    imageJobState({
      status: "failed",
      failureCode: "TIMEOUT",
      attemptCount: 2,
      maxAttempts: 2,
    }),
    "permanent_failed",
  );
  // An unclassified row is never reported ready.
  assert.equal(imageJobState({ status: "something-new" }), "pending");

  assert.equal(isRetryableImageFailureCode("RATE_LIMITED"), true);
  assert.equal(isRetryableImageFailureCode("CONTENT_FILTER"), false);
});

// ── INR cost ───────────────────────────────────────────────────────────────

test("provider cost is normalized to INR only with an explicit, sourced rate", () => {
  const configured = imageCostConfig({
    MAVLY_USD_INR_RATE: "88.50",
    MAVLY_USD_INR_RATE_SOURCE: "operator:test",
    MAVLY_USD_INR_RATE_CAPTURED_AT: "2026-11-29T00:00:00Z",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(configured.fxConfigured, true);
  assert.equal(configured.fxRateMicros, 88_500_000n);

  const converted = imageCostInInr(0.008, configured);
  assert.equal(converted.ok, true);
  if (!converted.ok) return;
  // $0.008 × ₹88.50 = ₹0.708 = 70.8 paise → 71 paise (rounded up).
  assert.equal(converted.cost.inrPaise, 71n);
  assert.equal(converted.cost.fxRateMicros, 88_500_000n);
  assert.equal(converted.cost.fxSource, "operator:test");
  assert.equal(converted.cost.fxCapturedAt, "2026-11-29T00:00:00Z");

  const unconfigured = imageCostConfig({} as unknown as NodeJS.ProcessEnv);
  assert.equal(unconfigured.fxConfigured, false);
  const missing = imageCostInInr(0.008, unconfigured);
  assert.equal(missing.ok, false);
  if (missing.ok) return;
  assert.equal(missing.code, "missing_exchange_rate");

  // A rate without a capture timestamp is not auditable, so it is not usable.
  const noTime = imageCostConfig({
    MAVLY_USD_INR_RATE: "88.50",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(noTime.fxConfigured, false);
});

test("an unknown attempt makes the whole image cost unknown, never partial", () => {
  const configured = imageCostConfig({
    MAVLY_USD_INR_RATE: "88.50",
    MAVLY_USD_INR_RATE_CAPTURED_AT: "2026-11-29T00:00:00Z",
  } as unknown as NodeJS.ProcessEnv);

  const known = summarizeImageCost([0.008, 0.008], configured);
  assert.equal(known.fullyKnown, true);
  assert.equal(known.inrPaise, 142n);

  const partial = summarizeImageCost([0.008, null], configured);
  assert.equal(partial.fullyKnown, false);
  assert.equal(partial.inrPaise, null);
  assert.equal(partial.providerCostUsd, null);

  const noRate = summarizeImageCost([0.008], imageCostConfig({} as unknown as NodeJS.ProcessEnv));
  assert.equal(noRate.fullyKnown, false);
  assert.equal(noRate.inrPaise, null);
  // The USD figure is still evidence even when the rate is missing.
  assert.equal(noRate.providerCostUsd, 0.008);

  const empty = summarizeImageCost([], configured);
  assert.equal(empty.fullyKnown, true);
  assert.equal(empty.inrPaise, 0n);
});

// ── the planner prompt asks for a decision, not a wish list ────────────────

test("the planner addendum requires an explicit decision and forbids invention", () => {
  const policy = imagePlanningPolicyFor({
    siteType: "landing",
    projectId: PROJECT,
    projectType: "website",
    providerConfigured: true,
    env: { MAVLY_IMAGE_PLANNING_ENABLED: "1" } as unknown as NodeJS.ProcessEnv,
  });
  const addendum = plannerImageAddendum(policy);

  assert.match(addendum, /"imagesRequired": true \| false/);
  assert.match(addendum, /"websiteCategory"/);
  assert.match(addendum, /"visualStyle"/);
  assert.match(addendum, /"brandGuidelines"/);
  assert.match(addendum, /"reasoningSummary"/);
  assert.match(addendum, /resolution only from: 768, 1K, 1.5K, 2K, 4K/);
  assert.match(addendum, /NOT your thinking process/);
  // The planner is told the ceiling but can never raise it.
  assert.match(addendum, new RegExp(`at most ${policy.maxAssets} NEW image assets`));
});

// ── the paid stage refuses before any provider call ─────────────────────────

function enabledStagePolicy() {
  return imagePlanningPolicyFor({
    siteType: "landing",
    projectId: PROJECT,
    projectType: "website",
    providerConfigured: true,
    env: { MAVLY_IMAGE_PLANNING_ENABLED: "1" } as unknown as NodeJS.ProcessEnv,
  });
}

function stagePlan(assetId: string) {
  const planned = validateImagePlan({
    siteType: "landing",
    images: [asset({ assetId })],
  });
  assert.equal(planned.ok, true);
  if (!planned.ok) throw new Error("test plan was rejected");
  return planned.plan;
}

function stageAuthorization(): PlannerImageAuthorization {
  const parsed = parse(decision());
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error("test decision was rejected");
  const bound = bindPlannerImageAuthorization(parsed.decision, {
    projectId: PROJECT,
    runId: RUN,
    modelId: MODEL,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(bound.ok, true);
  if (!bound.ok) throw new Error("test authorization could not be bound");
  return bound.authorization;
}

test("the image stage makes no provider call without a consumed planner authorization", async () => {
  let generateCalls = 0;
  const result = await runImageStage({
    client: null,
    projectId: PROJECT,
    runId: RUN,
    policy: enabledStagePolicy(),
    plan: stagePlan("hero-home"),
    authorization: null as unknown as PlannerImageAuthorization,
    deadlineAt: Date.parse("2026-01-01T00:15:00.000Z"),
    deps: {
      generate: async () => {
        generateCalls += 1;
        throw new Error("the paid provider must never be reached in this test");
      },
    },
  });

  assert.equal(result.status, "unauthorized");
  assert.equal(result.reason, "planner_authorization_missing");
  assert.equal(generateCalls, 0);
  assert.deepEqual(result.references, []);
});

test("a plan that changed after authorization is refused before any claim or provider call", async () => {
  let generateCalls = 0;
  const authorization = stageAuthorization();
  const result = await runImageStage({
    client: null,
    projectId: PROJECT,
    runId: RUN,
    policy: enabledStagePolicy(),
    plan: stagePlan("different-asset-after-authorization"),
    authorization,
    deadlineAt: Date.parse("2026-01-01T00:15:00.000Z"),
    deps: {
      generate: async () => {
        generateCalls += 1;
        throw new Error("the paid provider must never be reached in this test");
      },
    },
  });

  assert.equal(result.status, "unauthorized");
  assert.equal(result.reason, "planned_assets_not_authorized");
  assert.equal(generateCalls, 0);
});
