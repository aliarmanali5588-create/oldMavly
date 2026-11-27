import { test } from "node:test";
import assert from "node:assert/strict";

import {
  BATCH_OUTPUT_TOKENS,
  generateApp,
  isGenerationFailure,
  type AgentProgressEvent,
} from "../src/lib/ai/agent";
import {
  type ChatCompletionFailure,
  type ChatCompletionResult,
  type ChatCompletionSuccess,
  type ChatMessage,
} from "../src/lib/ai/provider";
import { resolveModel } from "../src/lib/ai/models";
import {
  CSS_DECOMPOSE_THRESHOLD_BYTES,
  CSS_MODULE_ORDER,
  cssModulePathsFor,
  entryPointPreambleOf,
  planCssDecomposition,
  renderCssAggregator,
} from "../src/lib/generation/css-modules";
import { starterFileFor } from "../src/lib/project-starter/starter";
import {
  outputTokensForBytes,
  usableOutputTokens,
} from "../src/lib/generation/file-output-budget";

/**
 * ═══ THE OUTPUT-LIMIT INCIDENT, REPRODUCED WITHOUT A PAID REQUEST ═══════════
 *
 * Reported failure: `OUTPUT_LIMIT on app/globals.css after compact retry;
 * completed batches preserved; project incomplete.`
 *
 * These mocks pin the correction end to end:
 *   · an oversized planned stylesheet is split BEFORE any provider call;
 *   · the split entry point is server-authored and checkpointed, never requested;
 *   · a stylesheet the planner underestimated is split after truncation instead
 *     of being re-asked identically;
 *   · a non-stylesheet file above the ceiling still fails before any spend.
 */

const model = resolveModel();

function success(content: string, finishReason = "stop"): ChatCompletionSuccess {
  return {
    ok: true,
    content,
    model: model.id,
    finishReason,
    truncated: false,
    metadata: {
      status: 200,
      requestedModel: model.id,
      model: model.id,
      responseId: "gen-css-test",
      generationId: "gen-css-test",
      provider: "deepseek",
      maxTokens: model.maxOutputTokens,
      finishReason,
      usage: {
        promptTokens: 11,
        completionTokens: 7,
        totalTokens: 18,
        reasoningTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        costUsd: 0.001,
      },
      providerRequestId: "req-css-test",
      retryAfterMs: null,
      errorCode: null,
      errorDetail: null,
    },
  };
}

function outputLimit(partialContent?: string): ChatCompletionFailure {
  return {
    ok: false,
    code: "OUTPUT_LIMIT",
    error: "synthetic output limit",
    retryable: false,
    retryAfterMs: null,
    ...(partialContent ? { partialContent } : {}),
    metadata: {
      status: 200,
      requestedModel: model.id,
      model: model.id,
      responseId: "gen-css-test",
      generationId: "gen-css-test",
      provider: "deepseek",
      maxTokens: model.maxOutputTokens,
      finishReason: "length",
      usage: {
        promptTokens: 11,
        completionTokens: model.maxOutputTokens,
        totalTokens: 11 + model.maxOutputTokens,
        reasoningTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        costUsd: null,
      },
      providerRequestId: "req-css-test",
      retryAfterMs: null,
      errorCode: "OUTPUT_LIMIT",
      errorDetail: null,
    },
  };
}

function manifestJson(files: ReadonlyArray<[string, number]>): string {
  return JSON.stringify({
    message: "Built the requested site.",
    files: files.map(([path, estimatedBytes]) => ({ path, estimatedBytes })),
    deletedPaths: [],
  });
}

function batchJson(files: ReadonlyArray<[string, string]>): string {
  return JSON.stringify({
    message: "Batch complete.",
    files: files.map(([path, content]) => ({ path, content })),
  });
}

function messageText(message: ChatMessage | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

function isPlanner(messages: ChatMessage[]): boolean {
  return messageText(messages[0]).includes("project planner");
}

function requestedPaths(messages: ChatMessage[]): string[] {
  const paths: string[] = [];
  for (const message of messages) {
    for (const match of messageText(message).matchAll(/^- (.+?) \(about \d+ bytes\)$/gm)) {
      paths.push(match[1]);
    }
  }
  return paths;
}

const noop = async () => {};

// ── Pure policy ─────────────────────────────────────────────────────────────

test("a stylesheet at the ceiling is split into ordered semantic modules", () => {
  const plan = planCssDecomposition({ path: "app/globals.css", estimatedBytes: 48_000 });
  assert.ok(plan);
  assert.equal(plan.aggregator.path, "app/globals.css");
  // The entry point keeps its path, so app/layout.tsx needs no rewrite.
  assert.deepEqual(
    plan.modules.map((module) => module.path),
    cssModulePathsFor("app/globals.css"),
  );
  assert.deepEqual(
    plan.modules.map((module) => module.path),
    [
      "app/styles/tokens.css",
      "app/styles/base.css",
      "app/styles/layout.css",
      "app/styles/components.css",
      "app/styles/responsive.css",
      "app/styles/motion.css",
    ],
  );
  // Every module fits one response with margin.
  for (const module of plan.modules) {
    assert.ok(module.estimatedBytes <= 8_000, `${module.path} is ${module.estimatedBytes} bytes`);
  }
  assert.equal(plan.aggregator.estimatedBytes, 0);
});

test("the entry point keeps the project's framework directive and managed rules", () => {
  /**
   * ⚠️ REGRESSION GUARD. Mavly's website starter styles a project with Tailwind v4
   * (`@import "tailwindcss";`) and requires the managed `::selection` block. The
   * split entry point is server-authored, so it must carry both forward; dropping
   * them would turn a truncated page into an unstyled one.
   */
  const starter = starterFileFor("website", "app/globals.css");
  assert.ok(starter);
  const plan = planCssDecomposition({
    path: "app/globals.css",
    estimatedBytes: 48_000,
    existingStylesheet: starter.content,
  });
  assert.ok(plan);
  const content = plan.aggregator.content;
  assert.match(content, /@import "tailwindcss";/);
  assert.match(content, /::selection/);
  assert.ok(
    content.indexOf('@import "tailwindcss";') < content.indexOf('@import "./styles/tokens.css";'),
  );

  // A re-run must not append a second copy of the local module imports.
  const rerendered = renderCssAggregator(entryPointPreambleOf(content));
  assert.equal([...rerendered.matchAll(/styles\/tokens\.css/g)].length, 1);
  assert.equal([...rerendered.matchAll(/@import "tailwindcss";/g)].length, 1);
});

test("the entry point imports the modules in one fixed, server-owned order", () => {
  const content = renderCssAggregator();
  const imports = [...content.matchAll(/@import "(.+?)";/g)].map((match) => match[1]);
  assert.deepEqual(imports, CSS_MODULE_ORDER.map((spec) => `./styles/${spec.fileName}`));
  // Compact by construction: imports only, no rules.
  assert.equal(content.replace(/@import "(.+?)";/g, "").includes("{"), false);
});

test("a small stylesheet is never decomposed", () => {
  assert.equal(planCssDecomposition({ path: "app/globals.css", estimatedBytes: 4_000 }), null);
  assert.equal(
    planCssDecomposition({
      path: "app/globals.css",
      estimatedBytes: CSS_DECOMPOSE_THRESHOLD_BYTES - 1,
    }),
    null,
  );
});

test("an already-modular project is not split again", () => {
  assert.equal(
    planCssDecomposition({
      path: "app/globals.css",
      estimatedBytes: 60_000,
      existingPaths: ["app/styles/tokens.css"],
    }),
    null,
  );
  // A non-stylesheet is never decomposed by this policy.
  assert.equal(planCssDecomposition({ path: "app/page.tsx", estimatedBytes: 120_000 }), null);
});

test("the batch ceiling can hold the group the planner builds", () => {
  // The old flat cap (12k ≈ 36 KB) sat below the planner's own 48 KB group.
  assert.ok(outputTokensForBytes(48_000) > BATCH_OUTPUT_TOKENS);
  assert.ok(outputTokensForBytes(48_000) <= usableOutputTokens(model.maxOutputTokens));
});

// ── Pipeline ────────────────────────────────────────────────────────────────

test("an oversized planned stylesheet is split before any provider call", async () => {
  const batches: Array<Array<{ path: string; content: string }>> = [];
  const requested: string[][] = [];
  const manifests: string[][] = [];

  const outcome = await generateApp(
    {
      prompt: "Create a premium gym landing page.",
      mode: "update",
      onManifest: (manifest) => {
        manifests.push(manifest.files.map((file) => file.path));
      },
      onBatch: (batch) => {
        batches.push(batch.files.map((file) => ({ path: file.path, content: file.content })));
      },
    },
    {
      complete: async (_selectedModel, messages): Promise<ChatCompletionResult> => {
        if (isPlanner(messages)) {
          return success(
            manifestJson([
              ["app/globals.css", 48_000],
              ["app/page.tsx", 4_000],
            ]),
          );
        }
        const paths = requestedPaths(messages);
        requested.push(paths);
        return success(batchJson(paths.map((path) => [path, `/* content:${path} */`] as [string, string])));
      },
      sleep: noop,
    },
  );

  assert.equal(isGenerationFailure(outcome), false);
  if (isGenerationFailure(outcome)) return;

  // The persisted plan is already decomposed, before the first batch.
  assert.deepEqual(manifests[0], [
    "app/globals.css",
    "app/styles/tokens.css",
    "app/styles/base.css",
    "app/styles/layout.css",
    "app/styles/components.css",
    "app/styles/responsive.css",
    "app/styles/motion.css",
    "app/page.tsx",
  ]);

  // The oversized stylesheet is NEVER requested from the provider.
  assert.ok(requested.every((paths) => !paths.includes("app/globals.css")));
  assert.ok(requested.some((paths) => paths.includes("app/styles/tokens.css")));

  // Its server-authored entry point is the first checkpointed batch.
  assert.deepEqual(batches[0].map((file) => file.path), ["app/globals.css"]);
  assert.match(batches[0][0].content, /@import "\.\/styles\/tokens\.css";/);
  assert.match(batches[0][0].content, /@import "\.\/styles\/motion\.css";/);

  // Every module was generated and the stylesheet is part of the result.
  const returned = new Set(outcome.result.files.map((file) => file.path));
  for (const path of cssModulePathsFor("app/globals.css")) {
    assert.ok(returned.has(path), `${path} was not generated`);
  }
  assert.ok(returned.has("app/globals.css"));
  assert.ok(returned.has("app/page.tsx"));
});

test("an underestimated stylesheet is split after truncation, never re-asked", async () => {
  const requested: string[][] = [];
  const manifestRevisions: string[][] = [];
  const progress: AgentProgressEvent[] = [];
  let stylesheetCalls = 0;

  const outcome = await generateApp(
    {
      prompt: "Change the accent colour.",
      mode: "update",
      onManifestRevision: (manifest) => {
        manifestRevisions.push(manifest.files.map((file) => file.path));
      },
      onProgress: (event) => {
        progress.push(event);
      },
    },
    {
      complete: async (_selectedModel, messages): Promise<ChatCompletionResult> => {
        if (isPlanner(messages)) {
          // Deliberately underestimates the file: this is the real incident shape.
          return success(manifestJson([["app/globals.css", 4_000]]));
        }
        const paths = requestedPaths(messages);
        requested.push(paths);
        if (paths.includes("app/globals.css")) {
          stylesheetCalls += 1;
          return outputLimit("body { margin: 0 }");
        }
        return success(batchJson(paths.map((path) => [path, `/* content:${path} */`] as [string, string])));
      },
      sleep: noop,
    },
  );

  assert.equal(isGenerationFailure(outcome), false);
  if (isGenerationFailure(outcome)) return;

  // Exactly ONE attempt at the oversized file, then a semantic split.
  assert.equal(stylesheetCalls, 1);
  assert.equal(requested.filter((paths) => paths.includes("app/globals.css")).length, 1);
  assert.equal(manifestRevisions.length, 1);
  assert.deepEqual(
    manifestRevisions[0],
    ["app/globals.css", ...cssModulePathsFor("app/globals.css")],
  );
  // No identical compact retry of the same file.
  assert.equal(progress.filter((event) => event.type === "shrinking").length, 1);
  assert.equal(
    (progress.find((event) => event.type === "shrinking") as { reason?: string }).reason,
    "decomposed",
  );
  assert.ok(requested.some((paths) => paths.includes("app/styles/components.css")));

  const returned = new Set(outcome.result.files.map((file) => file.path));
  assert.ok(returned.has("app/globals.css"));
  for (const path of cssModulePathsFor("app/globals.css")) {
    assert.ok(returned.has(path), `${path} was not generated`);
  }
});

test("a non-stylesheet above the output ceiling fails before any provider spend", async () => {
  let batchCalls = 0;
  const outcome = await generateApp(
    {
      prompt: "Build a huge single page.",
      mode: "update",
    },
    {
      complete: async (_selectedModel, messages): Promise<ChatCompletionResult> => {
        if (isPlanner(messages)) {
          return success(manifestJson([["app/page.tsx", 256 * 1024]]));
        }
        batchCalls += 1;
        return success(batchJson([["app/page.tsx", "export default function Page() { return null; }"]]));
      },
      sleep: noop,
    },
  );

  assert.equal(isGenerationFailure(outcome), true);
  if (!isGenerationFailure(outcome)) return;
  assert.equal(outcome.code, "GENERATION_TOO_LARGE");
  assert.equal(batchCalls, 0);
  assert.match(outcome.error, /app\/page\.tsx/);
});
