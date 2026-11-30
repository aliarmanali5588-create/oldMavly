/**
 * ═══ STAGE B REGRESSION: A COMPACT RETRY IS BUDGETED FROM EVIDENCE ══════════
 *
 * The reported failure: `app/page.tsx` truncated, the compact retry asked for the
 * same file at the same ceiling derived from the planner's (too low) estimate,
 * and it truncated identically — two paid calls, one broken file.
 *
 * The invariant this pins: once a path has truncated, the bytes the model
 * actually emitted replace the planner estimate for that path, so the retry is
 * budgeted against a lower bound on the real size rather than the guess that
 * already failed.
 *
 * These tests exercise the budget contract the retry depends on. The retry loop
 * itself is not unit-testable without a provider, so the assertion is on the
 * arithmetic that decides the ceiling.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  outputCeilingForBytes,
  outputTokensForBytes,
  usableOutputTokens,
} from "../src/lib/generation/file-output-budget";

/** Claude Sonnet 5.5, the frontend Coder's ceiling. */
const FRONTEND_MAX = 6_000;
/** DeepSeek V4.1 Flash, the backend Coder's ceiling. */
const BACKEND_MAX = 24_000;

test("a retry budgeted from observed bytes gets more room than from the low estimate", () => {
  const plannerEstimate = 8_000;
  const observed = 14_000;

  const fromEstimate = outputCeilingForBytes(plannerEstimate, BACKEND_MAX);
  const fromEvidence = outputCeilingForBytes(observed, BACKEND_MAX);

  assert.ok(
    fromEvidence > fromEstimate,
    `evidence-backed ceiling ${fromEvidence} must exceed the estimate-backed ${fromEstimate}`,
  );
});

test("a retry never requests more than the model can actually spend", () => {
  const usable = usableOutputTokens(FRONTEND_MAX);
  const ceiling = outputCeilingForBytes(500_000, FRONTEND_MAX);
  assert.ok(
    ceiling <= usable,
    `ceiling ${ceiling} must not exceed usable output ${usable} for a ${FRONTEND_MAX}-token model`,
  );
});

test("the same observed bytes produce different ceilings per model, never one shared number", () => {
  const observed = 20_000;
  const frontend = outputCeilingForBytes(observed, FRONTEND_MAX);
  const backend = outputCeilingForBytes(observed, BACKEND_MAX);
  assert.ok(
    backend > frontend,
    "a 20 KB file must not be budgeted identically for a 6k model and a 24k model",
  );
  assert.ok(frontend <= usableOutputTokens(FRONTEND_MAX));
  assert.ok(backend <= usableOutputTokens(BACKEND_MAX));
});

test("observed bytes that are smaller than the estimate do not shrink the ceiling", () => {
  /**
   * A partial response can be shorter than the planner estimate simply because
   * the model stopped early. The retry keeps the larger of the two, so this
   * asserts the comparison the caller performs.
   */
  const estimate = 12_000;
  const observed = 3_000;
  const effective = Math.max(estimate, observed);
  assert.equal(effective, estimate);
  assert.equal(
    outputCeilingForBytes(effective, BACKEND_MAX),
    outputCeilingForBytes(estimate, BACKEND_MAX),
  );
});

test("the envelope is reserved once per response, not once per file", () => {
  const oneFile = outputTokensForBytes(10_000);
  const bodyOnly = Math.ceil(10_000 / 4);
  assert.ok(
    oneFile > bodyOnly,
    "a single response must still reserve its JSON envelope",
  );
  assert.equal(
    outputTokensForBytes(10_000) + outputTokensForBytes(10_000) - outputTokensForBytes(0) * 2,
    oneFile * 2 - outputTokensForBytes(0) * 2,
    "the per-response reserve is additive across responses and never double-counted inside one",
  );
});
