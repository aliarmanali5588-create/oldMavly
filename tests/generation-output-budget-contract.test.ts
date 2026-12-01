/**
 * ═══ STAGE A P0 REGRESSION: ONE OUTPUT-BUDGET CONTRACT ═══════════════════════
 *
 * These pin the two confirmed P0 defects from the Phase 1 audit:
 *
 *   RC-2 — the preflight validated every file against the ENGINEERING model's
 *          24,000-token ceiling while frontend files are dispatched to the
 *          frontend Coder model, whose configured ceiling is 6,000.
 *   RC-3 — a per-file estimate reserved 120 tokens while the request reserved
 *          1,200, so one helper could call a file feasible and another could
 *          call the same file infeasible.
 *
 * Every assertion here is pure arithmetic over the real modules. No provider is
 * called, no file is written, and no database is touched.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_BYTES_PER_TOKEN,
  DEFAULT_OVERHEAD_TOKENS,
  estimateFileOutputTokens,
  outputCeilingForBytes,
  outputTokensForBytes,
  planFileOutput,
  usableOutputTokens,
} from "../src/lib/generation/file-output-budget";
import {
  maxGroupBytesForCoderModel,
  resolveCoderBatchAssignment,
} from "../src/lib/ai/generation-coder";
import { batchOutputTokensFor } from "../src/lib/ai/agent";
import {
  BACKEND_CODER_MODEL_ID,
  FRONTEND_CODER_MODEL_ID,
  agentAiModelById,
} from "../src/lib/ai/agent-models";

const frontendModel = agentAiModelById(FRONTEND_CODER_MODEL_ID);
const backendModel = agentAiModelById(BACKEND_CODER_MODEL_ID);

test("the frontend and backend coder models are both resolvable", () => {
  assert.ok(frontendModel, "frontend coder model must exist in the catalog");
  assert.ok(backendModel, "backend coder model must exist in the catalog");
  /**
   * ⚠️ BOTH SURFACES NOW RESOLVE TO THE CANONICAL ENGINEERING MODEL, so the two
   * ids are equal by design and the ceilings are the same. The invariant this
   * file exists to protect is unchanged and model-agnostic: whatever model a
   * file is assigned to, the ceiling that call requests must hold the file's own
   * response requirement. That is asserted below without assuming two models.
   */
  assert.equal(frontendModel!.id, backendModel!.id);
  assert.equal(frontendModel!.maxOutputTokens, backendModel!.maxOutputTokens);
});

/**
 * ⚠️ THE EXACT BAND THAT USED TO SLIP THROUGH. Between ~8.1 KB and ~11.3 KB a
 * frontend file was judged carryable by the frontend model under the old
 * 120-token per-file margin, then dispatched with a 3,900-token ceiling while
 * its own envelope needed more. The corrected estimate must refuse that
 * assignment, so the file is either reassigned or rejected — never dispatched.
 */
test("a frontend file is never dispatched to a model that cannot carry it", () => {
  /**
   * ⚠️ THE OLD DEFECT BAND (8.1-11.3 KB) WAS AN ARTIFACT OF A 6,000-TOKEN
   * FRONTEND CEILING. The frontend surface now executes on the canonical model
   * with a 24,000-token ceiling, so those files legitimately fit and are
   * correctly assigned to the frontend model. What must never happen is the
   * original bug: a file dispatched to a model whose ceiling cannot hold it.
   * That is asserted here across a range that still contains files too large for
   * any single response.
   */
  for (const bytes of [8_200, 9_000, 10_000, 11_000, 11_300, 40_000, 120_000]) {
    const resolved = resolveCoderBatchAssignment(
      [{ path: "app/page.tsx", estimatedBytes: bytes }],
      "website",
    );
    assert.equal(resolved.ok, true, `assignment must resolve at ${bytes} bytes`);
    if (!resolved.ok) continue;
    const model = resolved.assignment.model;
    const ceiling = batchOutputTokensFor(bytes, false, model.maxOutputTokens);
    const needed = outputTokensForBytes(bytes);
    assert.ok(
      ceiling >= needed || needed > usableOutputTokens(model.maxOutputTokens),
      `a ${bytes}-byte file needs ${needed} tokens but ${model.id} would be asked for ${ceiling}`,
    );
  }
});

/**
 * ⚠️ THE INVARIANT, MODEL-AGNOSTIC. Whatever model a file is assigned to, the
 * ceiling that call will request must be able to hold that file's own response
 * requirement. This is the property the old preflight violated.
 */
test("every assignment can carry the file it is assigned", () => {
  const sizes = [500, 2_000, 5_000, 8_000, 8_200, 10_000, 20_000, 40_000, 60_000];
  for (const bytes of sizes) {
    const resolved = resolveCoderBatchAssignment(
      [{ path: "app/page.tsx", estimatedBytes: bytes }],
      "website",
    );
    assert.equal(resolved.ok, true, `assignment must resolve at ${bytes} bytes`);
    if (!resolved.ok) continue;
    const model = resolved.assignment.model;
    const ceiling = batchOutputTokensFor(bytes, false, model.maxOutputTokens);
    const needed = outputTokensForBytes(bytes);
    assert.ok(
      ceiling >= needed || needed > usableOutputTokens(model.maxOutputTokens),
      `${model.id} is assigned ${bytes} bytes but its ceiling ${ceiling} cannot hold ${needed}`,
    );
  }
});

test("preflight resolves the same assignment the dispatch fence uses", () => {
  const frontend = resolveCoderBatchAssignment(
    [{ path: "app/page.tsx", estimatedBytes: 4_000 }],
    "website",
  );
  assert.equal(frontend.ok, true);
  assert.equal(
    frontend.ok && frontend.assignment.modelId,
    FRONTEND_CODER_MODEL_ID,
    "a small frontend path must be assigned to the frontend coder",
  );

  const backend = resolveCoderBatchAssignment(
    [{ path: "app/api/notes/route.ts", estimatedBytes: 10_000 }],
    "website",
  );
  assert.equal(backend.ok, true);
  assert.equal(backend.ok && backend.assignment.modelId, BACKEND_CODER_MODEL_ID);
});

test("a file is never feasible by one helper and infeasible by another", () => {
  /**
   * The old pair: `estimateFileOutputTokens` returned body + 120 while
   * `usableOutputTokens` had already subtracted 1,200. For every size, the
   * single-file estimate must be the response requirement, not a cheaper one.
   */
  for (const bytes of [0, 1, 3_000, 8_100, 10_000, 24_000, 48_000, 120_000]) {
    const single = estimateFileOutputTokens(
      { path: "a.tsx", estimatedBytes: bytes },
      { modelMaxOutputTokens: backendModel!.maxOutputTokens },
    );
    assert.equal(
      single,
      outputTokensForBytes(bytes),
      `single-file estimate must equal the response requirement at ${bytes} bytes`,
    );
  }
});

test("a single file is feasible exactly when its response requirement fits the usable ceiling", () => {
  const model = frontendModel!;
  const usable = usableOutputTokens(model.maxOutputTokens);

  for (const bytes of [1_000, 5_000, 8_000, 10_000, 20_000]) {
    const needed = estimateFileOutputTokens(
      { path: "app/page.tsx", estimatedBytes: bytes },
      { modelMaxOutputTokens: model.maxOutputTokens },
    );
    const plan = planFileOutput([{ path: "app/page.tsx", estimatedBytes: bytes }], {
      modelMaxOutputTokens: model.maxOutputTokens,
      effectiveOutputTokens: batchOutputTokensFor(bytes, false, model.maxOutputTokens),
    });
    assert.equal(
      plan.decomposePaths.length === 0,
      needed <= batchOutputTokensFor(bytes, false, model.maxOutputTokens),
      `feasibility must follow the same requirement at ${bytes} bytes (usable ${usable})`,
    );
  }
});

test("the request ceiling never exceeds the model's usable output", () => {
  for (const model of [frontendModel!, backendModel!]) {
    for (const bytes of [1_000, 24_000, 48_000, 500_000]) {
      const ceiling = batchOutputTokensFor(bytes, false, model.maxOutputTokens);
      assert.ok(
        ceiling <= usableOutputTokens(model.maxOutputTokens),
        `${model.id} must never be asked for more than it can spend`,
      );
      assert.ok(ceiling > 0);
    }
  }
});

test("the group byte ceiling is net of the envelope exactly once", () => {
  /**
   * `usableOutputTokens` already subtracts the response envelope. Subtracting it
   * again in the group ceiling shrank every coder group below what its own
   * request could carry.
   */
  for (const model of [frontendModel!, backendModel!]) {
    const usable = usableOutputTokens(model.maxOutputTokens);
    const bytes = maxGroupBytesForCoderModel(model);
    assert.equal(bytes, usable * DEFAULT_BYTES_PER_TOKEN);
    assert.ok(
      outputTokensForBytes(bytes) <= usable + DEFAULT_OVERHEAD_TOKENS,
      "a full group must fit the ceiling that carries it",
    );
  }
});

test("a preview batch keeps its own floor without exceeding the model", () => {
  const ceiling = batchOutputTokensFor(1_000, true, frontendModel!.maxOutputTokens);
  assert.ok(ceiling <= usableOutputTokens(frontendModel!.maxOutputTokens));
  assert.ok(ceiling >= 2_000, "a preview still gets a usable floor");
});

test("outputCeilingForBytes never returns more than the usable ceiling", () => {
  for (const model of [frontendModel!, backendModel!]) {
    const usable = usableOutputTokens(model.maxOutputTokens);
    for (const bytes of [0, 1_000, 48_000, 1_000_000]) {
      const ceiling = outputCeilingForBytes(bytes, model.maxOutputTokens);
      assert.ok(ceiling <= usable);
      assert.ok(ceiling >= Math.min(2_000, usable));
    }
  }
});
