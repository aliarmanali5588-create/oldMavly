import test from "node:test";
import assert from "node:assert/strict";

import {
  combineReportedCost,
  partialCostEvidenceOf,
  reportedCostOf,
} from "../src/lib/observability/cost";
import {
  classifyProviderFailureClass,
  identicalRetryAllowed,
  requiresScopeReduction,
} from "../src/lib/ai/timeout-classification";
import {
  BATCH_OUTPUT_TOKENS,
  PREVIEW_OUTPUT_TOKENS,
  batchOutputTokensFor,
  providerCallPolicyFor,
} from "../src/lib/ai/agent";
import {
  outputTokensForBytes,
  usableOutputTokens,
} from "../src/lib/generation/file-output-budget";
import { verifyRunCompletion } from "../src/lib/mavly/completion-gate";
import { build3DFeatureFiles } from "../src/lib/generation/strategies/3d/builder";
import { createBlueprint } from "../src/lib/generation/strategies/3d/blueprint";
import { createCreativeDirection } from "../src/lib/generation/strategies/3d/creative-director";
import { DEFAULT_PERFORMANCE_BUDGET } from "../src/lib/generation/strategies/3d/performance";
import { starterFileFor } from "../src/lib/project-starter/starter";

const starterPage = starterFileFor("website", "app/page.tsx")!;

test("unknown-cost attempts never become free and partial evidence stays explicit", () => {
  const attempts = [
    { costUsd: 0.01 },
    { costUsd: null },
    { costUsd: 0.01101709364 },
  ];
  assert.deepEqual(reportedCostOf(attempts), { costUsd: null, known: false });
  const evidence = partialCostEvidenceOf(attempts);
  assert.equal(evidence.knownCostUsd, 0.021017);
  assert.equal(evidence.knownCount, 2);
  assert.equal(evidence.unknownCount, 1);
  assert.equal(evidence.uncertain, true);
  assert.deepEqual(combineReportedCost({ costUsd: 0.01, known: true }, [{ costUsd: null }]), {
    costUsd: null,
    known: false,
  });
});

test("timeout classes are distinct and scope-reducing failures never retry identically", () => {
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", timeoutClassification: "idle" }),
    "provider_timeout_idle",
  );
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", timeoutClassification: "absolute" }),
    "provider_timeout_absolute",
  );
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", timeoutClassification: "external" }),
    "provider_cancelled",
  );
  assert.equal(classifyProviderFailureClass({ finishReason: "length" }), "output_limit");
  assert.equal(classifyProviderFailureClass({ errorCode: "NETWORK" }), "provider_connection");
  /**
   * ⚠️ THE HELPERS TAKE THE RETRY CONTEXT. An idle stall is repeated only when
   * the call class opted in; a connection drop is repeated whenever the adapter
   * says it is retryable.
   */
  assert.equal(
    identicalRetryAllowed("provider_timeout_idle", { retryable: true, retryTimeoutAsIs: false }),
    false,
  );
  assert.equal(
    identicalRetryAllowed("provider_timeout_idle", { retryable: true, retryTimeoutAsIs: true }),
    true,
  );
  assert.equal(requiresScopeReduction("output_limit"), true);
  assert.equal(
    identicalRetryAllowed("provider_connection", { retryable: true, retryTimeoutAsIs: false }),
    true,
  );
});

test("the batch ceiling can actually hold the group it describes", () => {
  /**
   * ⚠️ THE CEILING MUST EXCEED THE GROUP'S OWN ESTIMATE. The old contract asked
   * for a flat 12,000 tokens (~36 KB) while the batch planner filled a group to
   * 48 KB, so a large stylesheet was sent with a ceiling that could never fit it
   * and truncated on every attempt, including the compact retry.
   */
  const usable = usableOutputTokens(24_000);
  assert.equal(batchOutputTokensFor(3_000), BATCH_OUTPUT_TOKENS);
  assert.ok(batchOutputTokensFor(48_000) > BATCH_OUTPUT_TOKENS);
  assert.equal(batchOutputTokensFor(48_000), outputTokensForBytes(48_000));
  assert.ok(batchOutputTokensFor(48_000) <= usable);
  assert.equal(batchOutputTokensFor(48_000, true), outputTokensForBytes(48_000));
  // A preview batch never receives less room than its own class floor.
  assert.ok(batchOutputTokensFor(1_000, true) >= PREVIEW_OUTPUT_TOKENS);
  // The model's real maximum always wins, even for an oversized group.
  assert.equal(batchOutputTokensFor(48_000, false, 8_000), usableOutputTokens(8_000));

  const policy = providerCallPolicyFor("batch", {
    modelMaxTokens: 24_000,
    groupBytes: 6_000,
  });
  assert.equal(policy.maxTokens, BATCH_OUTPUT_TOKENS);
  assert.equal(providerCallPolicyFor("batch", { modelMaxTokens: 24_000 }).maxTokens, 12_000);
  assert.equal(policy.retryTimeoutAsIs, false);
  assert.equal(providerCallPolicyFor("manifest", { modelMaxTokens: 24_000 }).retryTimeoutAsIs, true);
});

test("a starter app/page.tsx cannot complete a create run", () => {
  const manifest = {
    message: "build",
    deletedPaths: [],
    files: [
      { path: "app/page.tsx", estimatedBytes: 8_000 },
      { path: "app/layout.tsx", estimatedBytes: 2_000 },
    ],
  };
  const files = [
    { path: "app/page.tsx", content: starterPage.content },
    { path: "app/layout.tsx", content: "export default function Layout() { return null; }" },
  ];
  const gate = verifyRunCompletion({
    manifest,
    files,
    mode: "create",
    profile: "website",
    completedPaths: ["app/page.tsx", "app/layout.tsx"],
  });
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.incompletePaths, ["app/page.tsx"]);

  const completed = verifyRunCompletion({
    manifest,
    files: [{ ...files[0], content: "export default function Page() { return <main>AUREX</main>; }" }, files[1]],
    mode: "create",
    profile: "website",
    completedPaths: ["app/page.tsx", "app/layout.tsx"],
  });
  assert.equal(completed.ok, true);
});

test("unverified planned files block completion even when present", () => {
  const gate = verifyRunCompletion({
    manifest: { message: "build", deletedPaths: [], files: [{ path: "app/page.tsx", estimatedBytes: 8_000 }] },
    files: [{ path: "app/page.tsx", content: "export default function Page() { return null; }" }],
    mode: "update",
    profile: "website",
    completedPaths: [],
  });
  assert.equal(gate.ok, false);
  assert.deepEqual(gate.unverifiedPaths, ["app/page.tsx"]);
});

test("3D scaffold is category-aware and no longer a generic primitive showcase", () => {
  const blueprint = createBlueprint(createCreativeDirection("A hypercar showcase"));
  const output = build3DFeatureFiles(blueprint, { entries: [], notes: [] } as never, { ok: true } as never, DEFAULT_PERFORMANCE_BUDGET);
  const hero = output.files.find((file) => file.path === "src/features/3d/scenes/HeroCanvas.tsx")!;
  const showcase = output.files.find((file) => file.path === "src/features/3d/product-showcases/ProductShowcase.tsx")!;
  const procedural = output.files.find((file) => file.path === "src/features/3d/models/procedural.ts")!;
  assert.doesNotMatch(hero.content, /icosahedronGeometry/);
  assert.match(hero.content, /ExtrudeGeometry/);
  assert.match(hero.content, /Cabin/);
  assert.match(hero.content, /Wheel/);
  assert.match(hero.content, /sceneMaterials/);
  assert.match(hero.content, /scene-angles/);
  assert.match(showcase.content, /export function ProductShowcase/);
  assert.doesNotMatch(showcase.content, /export \{ HeroScene as ProductShowcase \}/);
  assert.match(procedural.content, /body.*cabin.*wheel/);
});

test("AUREX-style completed files are reused and only the incomplete page is retried", () => {
  const completed = [
    "package.json",
    "app/layout.tsx",
    "src/features/3d/scenes/HeroCanvas.tsx",
    "src/features/3d/product-showcases/ProductShowcase.tsx",
  ];
  const planned = [...completed, "app/page.tsx"];
  const verified = verifyRunCompletion({
    manifest: {
      message: "AUREX",
      deletedPaths: [],
      files: planned.map((path) => ({ path, estimatedBytes: 8_000 })),
    },
    files: planned.map((path) => ({
      path,
      content: path === "app/page.tsx" ? starterPage.content : "generated content",
    })),
    mode: "update",
    profile: "website",
    completedPaths: completed,
  });
  assert.deepEqual(verified.incompletePaths, []);
  assert.deepEqual(verified.unverifiedPaths, ["app/page.tsx"]);
});

test("a lone truncated path with a partial checkpoint is recoverable on resume", async () => {
  const { hasRecoverableTruncationProgress } = await import("../src/lib/generation/state-machine");
  const completed = ["package.json", "app/layout.tsx"];
  const planned = [...completed, "app/page.tsx"];
  assert.equal(hasRecoverableTruncationProgress(completed, planned), false);
  assert.equal(
    hasRecoverableTruncationProgress(completed, planned, { hasPartialCheckpoint: true }),
    true,
  );
});
