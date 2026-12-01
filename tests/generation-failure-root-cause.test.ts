/**
 * Regression coverage for the production `crea-sitio-web-premium` failure:
 * 12 provider requests, two files, repeated TIMEOUT/OUTPUT_LIMIT, spend_limit.
 *
 * These are deterministic source-contract tests. No provider call, database
 * write, deployment or live generation is performed.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import {
  batchOutputTokensFor,
  DEFAULT_MAX_PROVIDER_ATTEMPTS_PER_RUN,
  providerAttemptCeiling,
} from "../src/lib/ai/agent";
import {
  outputTokensForBytes,
  planFileOutput,
  usableOutputTokens,
} from "../src/lib/generation/file-output-budget";
import {
  classifyGenerationFailure,
  hasRecoverableTruncationProgress,
} from "../src/lib/generation/state-machine";
import {
  classifyProviderFailureClass,
  identicalRetryAllowed,
  requiresScopeReduction,
} from "../src/lib/ai/timeout-classification";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const agent = read("src/lib/ai/agent.ts");
const runAgent = read("src/lib/mavly/run-agent.ts");
const worker = read("src/lib/generation/worker.ts");
const stateMachine = read("src/lib/generation/state-machine.ts");

test("preflight uses the real per-call ceiling, not the model maximum", () => {
  /**
   * ⚠️ THE PREFLIGHT IS NOW PER DISPATCH GROUP AND PER ASSIGNED MODEL. It
   * resolves the same Coder assignment the dispatch fence uses, and it evaluates
   * the group that will actually be sent rather than one file at a time — so a
   * frontend file can no longer be validated against a larger ceiling than the
   * request it lands in.
   */
  assert.match(
    agent,
    /planBatchFeasibility\(plannedGroups\.groups, profile\)/,
  );
  /** The batch loop dispatches the validated groups and never rebuilds them. */
  assert.match(agent, /let pending = feasibility\.groups/);
  const modelMax = 24_000;
  const callCeiling = batchOutputTokensFor(48_000, false, modelMax);
  assert.ok(callCeiling <= usableOutputTokens(modelMax));
  // A 52 KB stylesheet fits the model's usable maximum but NOT the request's
  // own ceiling: this is the exact band that produced repeated `length` failures.
  const bytes = 52_000;
  const plan = planFileOutput(
    [{ path: "app/globals.css", estimatedBytes: bytes }],
    { modelMaxOutputTokens: modelMax, effectiveOutputTokens: callCeiling },
  );
  assert.deepEqual(plan.decomposePaths, ["app/globals.css"]);
  assert.equal(plan.config.maxFileOutputTokens, callCeiling);
  // The old model-maximum preflight let the impossible request through.
  assert.equal(
    planFileOutput([{ path: "app/globals.css", estimatedBytes: bytes }], {
      modelMaxOutputTokens: modelMax,
    }).decomposePaths.length,
    0,
  );
});

test("the batch ceiling can hold the group it requests", () => {
  assert.ok(outputTokensForBytes(48_000) > 12_000);
  assert.ok(batchOutputTokensFor(48_000) <= usableOutputTokens(24_000));
  assert.ok(batchOutputTokensFor(3_000) >= 12_000);
});

test("decomposed CSS modules are separate bounded provider requests", () => {
  assert.match(agent, /isCssModulePath\(entry\.path\)[\s\S]{0,200}groups\.push\(\[entry\]\)/);
  const cssModules = read("src/lib/generation/css-modules.ts");
  assert.match(cssModules, /CSS_MODULE_ORDER/);
  assert.match(cssModules, /8_000/);
});

test("timeout and output-limit recovery are classified independently", () => {
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", timeoutClassification: "idle" }),
    "provider_timeout_idle",
  );
  assert.equal(
    classifyProviderFailureClass({ errorCode: "TIMEOUT", timeoutClassification: "absolute" }),
    "provider_timeout_absolute",
  );
  assert.equal(classifyProviderFailureClass({ finishReason: "length" }), "output_limit");
  /**
   * ⚠️ THE HELPERS NOW TAKE THE RETRY CONTEXT. A class alone cannot answer
   * "may this be repeated identically?" — the adapter's verdict and the call
   * class's idle opt-in are both part of the policy.
   */
  assert.equal(identicalRetryAllowed("provider_connection", { retryable: true, retryTimeoutAsIs: false }), true);
  assert.equal(identicalRetryAllowed("output_limit", { retryable: true, retryTimeoutAsIs: true }), false);
  assert.equal(requiresScopeReduction("output_limit"), true);
  assert.equal(requiresScopeReduction("provider_timeout_absolute"), true);
  /** An idle stall is not a scope problem: the call class decides. */
  assert.equal(requiresScopeReduction("provider_timeout_idle"), false);
});

test("an unchanged output-limit request is never retried identically", () => {
  /**
   * ⚠️ THE RETRY DECISION IS NOW ONE CALL, NOT A PATCHED CONJUNCTION. The
   * caller passes the class plus the adapter verdict and the call class's
   * opt-in; the module owns the policy.
   */
  assert.match(
    agent,
    /const retryable = identicalRetryAllowed\(failureClass, \{/,
  );
  assert.match(agent, /retryTimeoutAsIs: policy\.retryTimeoutAsIs/);
  assert.match(agent, /maxAttempts: 2/);
  // The ceiling is checked before each wire call, and refusal sends nothing.
  assert.match(agent, /cumulativeProviderAttempts\(state\) >= attemptCeiling/);
  assert.match(agent, /refusedBeforeSending = true/);
});

test("the retry decision and the taxonomy agree for every failure class", () => {
  /**
   * ═══ ONE POLICY SOURCE, ASSERTED EXHAUSTIVELY ═════════════════════════════
   *
   * The production decision is now exactly:
   *
   *   retryable = identicalRetryAllowed(failureClass, {
   *     retryable: result.retryable,
   *     retryTimeoutAsIs: policy.retryTimeoutAsIs,
   *   })
   *
   * There is no local exception left to model here. The full per-class matrix
   * lives in `tests/retry-policy-matrix.test.ts`; this asserts the specific
   * behaviors that must survive the correction.
   */
  const CLASSES = [
    "provider_timeout_idle",
    "provider_timeout_absolute",
    "provider_cancelled",
    "worker_deadline",
    "output_limit",
    "malformed_response",
    "provider_connection",
    "provider_error",
    "rate_limited",
    "unknown",
  ] as const;

  const decide = (
    failureClass: (typeof CLASSES)[number],
    resultRetryable: boolean,
    retryTimeoutAsIs: boolean,
  ): boolean => identicalRetryAllowed(failureClass, { retryable: resultRetryable, retryTimeoutAsIs });

  /** A class needing a reduced scope is never an identical retry. */
  for (const failureClass of CLASSES) {
    if (requiresScopeReduction(failureClass)) {
      assert.equal(
        decide(failureClass, true, true),
        false,
        `${failureClass} requires scope reduction and must not be retried identically`,
      );
    }
  }

  /** The specific behaviors the correction must preserve. */
  assert.equal(decide("provider_timeout_idle", true, true), true);
  assert.equal(decide("provider_timeout_idle", true, false), false);
  assert.equal(decide("provider_timeout_absolute", true, true), false);
  assert.equal(decide("output_limit", true, true), false);
  assert.equal(decide("provider_connection", true, true), true);
  assert.equal(decide("rate_limited", true, true), true);
  /** An unclassified 5xx keeps the adapter's retryability — no regression. */
  assert.equal(decide("provider_error", true, true), true);
  assert.equal(decide("unknown", true, true), true);
  /** A non-retryable failure never becomes retryable. */
  assert.equal(decide("provider_connection", false, true), false);
  assert.equal(decide("provider_error", false, true), false);
  assert.equal(decide("malformed_response", true, true), false);
  assert.equal(decide("provider_cancelled", true, true), false);
  assert.equal(decide("worker_deadline", true, true), false);
});

test("provider request budget remains bounded and is not merely raised", () => {
  assert.equal(DEFAULT_MAX_PROVIDER_ATTEMPTS_PER_RUN, 12);
  const env = (value?: string): NodeJS.ProcessEnv =>
    ({ NODE_ENV: "test", ...(value ? { MAVLY_MAX_PROVIDER_ATTEMPTS_PER_RUN: value } : {}) }) as NodeJS.ProcessEnv;
  assert.equal(providerAttemptCeiling(env()), 12);
  assert.equal(providerAttemptCeiling(env("999")), 40);
  assert.equal(providerAttemptCeiling(env("1")), 4);
});

test("spend_limit is terminal without verified progress and resumable with it", () => {
  const terminal = classifyGenerationFailure({ code: "GENERATION_SPEND_LIMIT" });
  assert.equal(terminal.errorClass, "spend_limit");
  assert.equal(terminal.retryable, false);
  assert.match(stateMachine, /case "GENERATION_SPEND_LIMIT":[\s\S]{0,500}signals\.hasRecoverableProgress === true/);

  const progress = hasRecoverableTruncationProgress(
    ["app/layout.tsx"],
    ["app/layout.tsx", "app/page.tsx", "preview.html"],
  );
  assert.equal(progress, true);
  assert.equal(
    hasRecoverableTruncationProgress([], ["app/layout.tsx", "app/page.tsx"]),
    false,
  );
});

test("a resumed run gets one fresh bounded allowance only with verified work", () => {
  assert.match(agent, /resumeBudgetGranted\?: boolean/);
  assert.match(agent, /if \(input\.resumeBudgetGranted && hasUnfinishedWork\) \{\s*state\.runAttemptOffset = 0;/);
  assert.match(runAgent, /resumeBudgetGranted\?: boolean/);
  assert.match(runAgent, /guard\.leaseToken !== null &&\s*input\.resumeBudgetGranted === true/);
  assert.match(worker, /resumeBudgetGranted: job\.jobAttempt > 1/);
  // The inline continuation deliberately does not receive a fresh allowance.
  assert.doesNotMatch(
    runAgent,
    /attempt === 0 \? input : \{ \.\.\.input, resume: true, resumeBudgetGranted: true \}/,
  );
});

test("checkpoint preservation and resume of only unfinished paths remain intact", () => {
  assert.match(agent, /state\.completedPaths\.has\(entry\.path\)/);
  assert.match(agent, /manifest\.files\.filter\(\(entry\) => !state\.completedPaths\.has\(entry\.path\)\)/);
  assert.match(runAgent, /completedPaths/);
});

test("execution activity is unified in the file panel and survives terminal state", () => {
  const chatPanel = read("src/components/workspace/ChatPanel.tsx");
  const thinking = read("src/components/workspace/generation/ThinkingStream.tsx");
  const projectPage = read("src/app/project/[projectId]/page.tsx");
  const timeline = read("src/components/conversations/AgentActivityTimeline.tsx");
  assert.match(thinking, /activitySlot\?: React\.ReactNode/);
  assert.match(chatPanel, /activitySlot={filePanelActivitySlot}/);
  assert.ok(thinking.indexOf("{activitySlot && (") > thinking.indexOf("</AnimatePresence>"));
  assert.match(projectPage, /retainedRunId/);
  assert.match(timeline, /hasTerminalFailure\(ordered\)/);
  assert.doesNotMatch(projectPage, /<AgentActivityTimeline[\s\S]{0,80}<\/ChatPanel>/);
});

test("completion gate and preview success remain unchanged by these fixes", () => {
  const gate = read("src/lib/mavly/completion-gate.ts");
  assert.match(gate, /verifyRunCompletion/);
  const css = read("src/app/globals.css");
  assert.match(css, /\.chat-generation-activity \{[\s\S]*?max-height: 14rem/);
  assert.match(css, /overscroll-behavior: contain/);
});
