/**
 * ═══ P1: PREDICTABLY IMPOSSIBLE FILES ARE REFUSED BEFORE THE PROVIDER CALL ═══
 *
 * The confirmed defect this file pins:
 *
 *   `planFileOutput` computed `suggestedParts` and nothing in `src/` read it.
 *   Only stylesheets had a structural decomposition path, so a `.tsx` or `.ts`
 *   file too large for any single response was discovered by paying for
 *   `finish_reason: "length"` and then paying again for a compact retry that
 *   could not possibly succeed.
 *
 * The fix is not a new splitter. It is the existing output-budget arithmetic,
 * applied to the group that will actually be dispatched, refusing the plan
 * before the first provider call.
 *
 * Every test injects a provider. No live call, no file write, no database.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  generateApp,
  isGenerationFailure,
  type AgentGenerationInput,
} from "../src/lib/ai/agent";
import {
  type ChatCompletionResult,
  type ChatMessage,
} from "../src/lib/ai/provider";
import { resolveModel } from "../src/lib/ai/models";
import {
  outputTokensForBytes,
  usableOutputTokens,
} from "../src/lib/generation/file-output-budget";
import { resolveCoderBatchAssignment } from "../src/lib/ai/generation-coder";

const model = resolveModel();
const USABLE = usableOutputTokens(model.maxOutputTokens);
/** The byte count at which one response stops being able to hold a file. */
const THRESHOLD_BYTES = (USABLE - 1_200) * 3;

function success(content: string): ChatCompletionResult {
  return {
    ok: true,
    content,
    model: model.id,
    finishReason: "stop",
    truncated: false,
    metadata: {
      status: 200,
      requestedModel: model.id,
      model: model.id,
      responseId: "gen-oversized",
      generationId: "gen-oversized",
      provider: "deepseek",
      maxTokens: model.maxOutputTokens,
      finishReason: "stop",
      usage: {
        promptTokens: 11,
        completionTokens: 7,
        totalTokens: 18,
        reasoningTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        costUsd: 0.001,
      },
      providerRequestId: "req-oversized",
      retryAfterMs: null,
      errorCode: null,
      errorDetail: null,
    },
  };
}

function messageText(message: ChatMessage | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return message.content
    .map((part) => (part.type === "text" ? part.text : ""))
    .join("\n");
}

function isPlanner(messages: ChatMessage[]): boolean {
  return messageText(messages[0]).includes("project planner");
}

function manifestJson(files: ReadonlyArray<{ path: string; estimatedBytes: number }>): string {
  return JSON.stringify({
    message: "Built the requested app.",
    files,
    deletedPaths: [],
  });
}

function batchJson(files: ReadonlyArray<[string, string]>): string {
  return JSON.stringify({
    message: "Batch complete.",
    files: files.map(([path, content]) => ({ path, content })),
  });
}

const noop = async () => {};

/**
 * Run `generateApp` with a planner that returns `files`, and a provider that
 * records every batch call. The planner is always answered; the batch phase is
 * what these tests are about.
 */
async function run(
  files: ReadonlyArray<{ path: string; estimatedBytes: number }>,
  options: {
    mode?: "create" | "update";
    existingFiles?: AgentGenerationInput["existingFiles"];
    resume?: AgentGenerationInput["resume"];
    onBatch?: AgentGenerationInput["onBatch"];
  } = {},
): Promise<{
  outcome: Awaited<ReturnType<typeof generateApp>>;
  batchCalls: string[][];
  plannerCalls: number;
}> {
  const batchCalls: string[][] = [];
  let plannerCalls = 0;

  const outcome = await generateApp(
    {
      prompt: "Build the requested page.",
      mode: options.mode ?? "update",
      ...(options.existingFiles ? { existingFiles: options.existingFiles } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.onBatch ? { onBatch: options.onBatch } : {}),
    },
    {
      complete: async (
        _selectedModel: unknown,
        messages: ChatMessage[],
      ): Promise<ChatCompletionResult> => {
        if (isPlanner(messages)) {
          plannerCalls += 1;
          return success(manifestJson(files));
        }
        /** Record which paths this batch actually asked for. */
        const requested: string[] = [];
        for (const message of messages) {
          for (const match of messageText(message).matchAll(/^- (.+?) \(about \d+ bytes\)$/gm)) {
            requested.push(match[1]);
          }
        }
        batchCalls.push(requested);
        return success(
          batchJson(requested.map((path) => [
            path,
            path === "package.json"
              ? JSON.stringify({ name: "generated-app", version: "0.1.0", private: true })
              : `complete source for ${path}`,
          ])),
        );
      },
      sleep: noop,
    },
  );

  return { outcome, batchCalls, plannerCalls };
}

test("a clearly oversized .tsx file is rejected during preflight", async () => {
  const { outcome, batchCalls } = await run([
    { path: "app/page.tsx", estimatedBytes: 120_000 },
  ]);

  assert.equal(isGenerationFailure(outcome), true);
  if (!isGenerationFailure(outcome)) return;
  assert.equal(outcome.code, "GENERATION_TOO_LARGE");
  assert.deepEqual(batchCalls, [], "no batch provider call may be made");
});

test("a clearly oversized .ts file is rejected during preflight", async () => {
  const { outcome, batchCalls } = await run([
    { path: "lib/engine.ts", estimatedBytes: 120_000 },
  ]);

  assert.equal(isGenerationFailure(outcome), true);
  if (!isGenerationFailure(outcome)) return;
  assert.equal(outcome.code, "GENERATION_TOO_LARGE");
  assert.deepEqual(batchCalls, []);
});

test("the error identifies the exact path and the part count", async () => {
  const { outcome } = await run([{ path: "app/page.tsx", estimatedBytes: 120_000 }]);

  assert.equal(isGenerationFailure(outcome), true);
  if (!isGenerationFailure(outcome)) return;
  assert.match(outcome.error, /app\/page\.tsx/, "the message must name the file");
  assert.match(outcome.error, /needs about \d+ parts/, "the message must report the part count");
  assert.match(outcome.error, /Nothing was changed/, "the message must state the outcome");
});

test("a file that fits the budget is not rejected", async () => {
  const { outcome, batchCalls } = await run([
    { path: "app/page.tsx", estimatedBytes: 4_000 },
  ]);

  assert.equal(isGenerationFailure(outcome), false, "a feasible file must still generate");
  assert.equal(batchCalls.length, 1, "the feasible file must reach the provider");
});

test("the boundary is the output budget, not an arbitrary byte threshold", async () => {
  /**
   * One byte below the threshold must generate; one byte above must be refused.
   * This is what makes the check a contract rather than a magic number.
   */
  const below = await run([{ path: "app/page.tsx", estimatedBytes: THRESHOLD_BYTES - 1 }]);
  assert.equal(
    isGenerationFailure(below.outcome),
    false,
    `${THRESHOLD_BYTES - 1} bytes must fit one response`,
  );

  const above = await run([{ path: "app/page.tsx", estimatedBytes: THRESHOLD_BYTES + 1 }]);
  assert.equal(isGenerationFailure(above.outcome), true);
  if (!isGenerationFailure(above.outcome)) return;
  assert.equal(above.outcome.code, "GENERATION_TOO_LARGE");
  assert.deepEqual(above.batchCalls, []);
});

test("the threshold is the ceiling the assigned model is actually asked for", () => {
  /**
   * The refusal must use the same arithmetic the request uses. If the model's
   * ceiling and this threshold ever disagree, the preflight is lying again.
   */
  const assignment = resolveCoderBatchAssignment(
    [{ path: "app/page.tsx", estimatedBytes: 1_000 }],
    "website",
  );
  assert.equal(assignment.ok, true);
  if (!assignment.ok) return;
  assert.equal(
    usableOutputTokens(assignment.assignment.model.maxOutputTokens),
    USABLE,
    "the fixture model must be the one the dispatcher uses",
  );
  assert.ok(
    outputTokensForBytes(THRESHOLD_BYTES) <= USABLE,
    "the threshold must sit at or below the usable ceiling",
  );
  assert.ok(
    outputTokensForBytes(THRESHOLD_BYTES + 1) > USABLE,
    "one byte above the threshold must exceed the usable ceiling",
  );
});

test("a multi-file group is split before any single file is declared oversized", async () => {
  /**
   * Four 20 KB files are individually feasible but infeasible together. P0 must
   * split them and generate all four; the run must NOT fail as oversized.
   */
  const files = [
    { path: "app/page.tsx", estimatedBytes: 20_000 },
    { path: "app/layout.tsx", estimatedBytes: 20_000 },
    { path: "components/hero.tsx", estimatedBytes: 20_000 },
    { path: "components/nav.tsx", estimatedBytes: 20_000 },
  ];
  const { outcome, batchCalls } = await run(files);

  assert.equal(
    isGenerationFailure(outcome),
    false,
    "a splittable group must be split, not refused",
  );
  assert.ok(batchCalls.length > 1, "the group must have been split into more than one call");
  const requested = new Set(batchCalls.flat());
  for (const file of files) {
    assert.ok(requested.has(file.path), `${file.path} must still be requested`);
  }
});

test("previously completed paths are never re-requested", async () => {
  /**
   * A resumed run carries verified checkpoints. Those paths must be excluded
   * from the feasibility pass and from dispatch, so no provider call pays for
   * work that is already on disk.
   *
   * ⚠️ `completedPaths` comes from `resume`, NOT from `existingFiles`. Existing
   * files are context; only a verified checkpoint marks a path complete.
   */
  const { outcome, batchCalls } = await run(
    [
      { path: "app/page.tsx", estimatedBytes: 4_000 },
      { path: "app/layout.tsx", estimatedBytes: 4_000 },
    ],
    {
      existingFiles: [
        { path: "app/page.tsx", content: "already generated page" },
        { path: "app/layout.tsx", content: "already generated layout" },
      ],
      resume: { completedPaths: ["app/page.tsx", "app/layout.tsx"] },
    },
  );

  assert.equal(isGenerationFailure(outcome), false);
  assert.deepEqual(batchCalls, [], "completed paths must not be dispatched");
});

test("CSS keeps its existing decomposition path and is not refused", async () => {
  /**
   * A stylesheet above `CSS_DECOMPOSE_THRESHOLD_BYTES` is split by the existing
   * server-authored aggregator path. It must never reach the oversized refusal,
   * even when its estimate is far above the single-response ceiling.
   *
   * ⚠️ AND THE AGGREGATOR IS NEVER REQUESTED. It is server-authored and
   * checkpointed, so a batch that asks the model for it would replace the
   * `@import` lines with ordinary CSS and silently detach every module. The
   * preflight builds its groups BEFORE that checkpoint exists, so the exclusion
   * has to be explicit — this asserts it.
   */
  const { outcome, batchCalls } = await run([
    { path: "app/globals.css", estimatedBytes: 120_000 },
    { path: "app/page.tsx", estimatedBytes: 4_000 },
  ]);

  assert.equal(
    isGenerationFailure(outcome),
    false,
    "an oversized stylesheet must be decomposed, not refused",
  );
  if (isGenerationFailure(outcome)) return;

  const requested = batchCalls.flat();
  assert.equal(
    requested.includes("app/globals.css"),
    false,
    "the server-authored aggregator must never be requested from the model",
  );
  assert.ok(
    requested.some((path) => path.startsWith("app/styles/")),
    "the model must be asked for the decomposed style modules",
  );

  const paths = outcome.result.manifest.files.map((file) => file.path);
  assert.ok(paths.includes("app/globals.css"), "the entry point keeps its path");
  assert.ok(
    paths.some((path) => path.startsWith("app/styles/")),
    "the decomposition must add ordered style modules",
  );
});
