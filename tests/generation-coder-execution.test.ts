/**
 * ═══ REAL FRONTEND CODER EXECUTION IN THE EXISTING ENGINE ═══════════════════
 *
 * These are pure/adapter tests: no OpenRouter, no Supabase, no worker. They prove
 * that `generateApp` itself dispatches the approved Claude model for saved
 * frontend paths while keeping DeepSeek on backend work, and that the trusted
 * role/surface attribution reaches attempt records and multi-model reporting.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  generateApp,
  isGenerationFailure,
  type AgentProviderAttempt,
} from "../src/lib/ai/agent";
import {
  BACKEND_CODER_MODEL_ID,
  FRONTEND_CODER_MODEL_ID,
  agentAiModelById,
} from "../src/lib/ai/agent-models";
import {
  approveCoderAssignment,
  coderSurfaceForPath,
  partitionCoderBatch,
  resolveCoderBatchAssignment,
} from "../src/lib/ai/generation-coder";
import { ENGINEERING_MODEL_ID } from "../src/lib/ai/models";
import { generationCostEvidence } from "../src/lib/credits/generation-cost-evidence";
import type {
  ChatCompletionOptions,
  ChatCompletionResult,
  ChatCompletionSuccess,
  ChatMessage,
} from "../src/lib/ai/provider";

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

function requestedPaths(messages: ChatMessage[]): string[] {
  const paths: string[] = [];
  for (const message of messages) {
    for (const match of messageText(message).matchAll(/^- (.+?) \(about \d+ bytes\)$/gm)) {
      paths.push(match[1]);
    }
  }
  return paths;
}

function accepted(modelId: string, content: string): ChatCompletionSuccess {
  return {
    ok: true,
    content,
    model: modelId,
    finishReason: "stop",
    truncated: false,
    metadata: {
      status: 200,
      requestedModel: modelId,
      model: modelId,
      responseId: "gen-coder-test",
      generationId: "gen-coder-test",
      provider: "openrouter",
      maxTokens: 6_000,
      finishReason: "stop",
      usage: {
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        reasoningTokens: 0,
        cachedReadTokens: 0,
        cachedWriteTokens: 0,
        costUsd: 0.002,
      },
      providerRequestId: "req-coder-test",
      retryAfterMs: null,
      errorCode: null,
      errorDetail: null,
    },
  };
}

test("the Coder selector refuses with typed results instead of throwing", () => {
  const source = readFileSync(
    new URL("../src/lib/ai/generation-coder.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /throw new Error/);
  assert.match(source, /return \{ ok: false, reason: result\.reason \};/);
  assert.match(source, /return \{ ok: true, groups \};/);
});

test("saved path evidence selects only the approved Coder model", () => {
  assert.equal(coderSurfaceForPath("app/page.tsx", "website"), "frontend");
  assert.equal(coderSurfaceForPath("src/components/Hero.tsx", "website"), "frontend");
  assert.equal(coderSurfaceForPath("app/api/orders/route.ts", "website"), "backend");
  assert.equal(coderSurfaceForPath("src/server/db/client.ts", "website"), "backend");
  assert.equal(coderSurfaceForPath("package.json", "website"), "backend");
  assert.equal(coderSurfaceForPath("MainActivity.kt", "android"), "backend");

  assert.equal(approveCoderAssignment("frontend_coder", FRONTEND_CODER_MODEL_ID), true);
  assert.equal(approveCoderAssignment("backend_coder", BACKEND_CODER_MODEL_ID), true);
  /**
   * ⚠️ BOTH SURFACES NOW RESOLVE TO THE SAME MODEL, so a role cannot be told
   * apart by model id alone. The authorization boundary that still holds is
   * that ONLY the two coder roles are approved, and only for the canonical
   * model. A foreign model is refused for every role.
   */
  assert.equal(FRONTEND_CODER_MODEL_ID, BACKEND_CODER_MODEL_ID);
  assert.equal(approveCoderAssignment("frontend_coder", "openai/gpt-6-luna"), false);
  assert.equal(approveCoderAssignment("backend_coder", "openai/gpt-6-luna"), false);
  assert.equal(approveCoderAssignment("reviewer", FRONTEND_CODER_MODEL_ID), false);
  assert.equal(approveCoderAssignment("architect", FRONTEND_CODER_MODEL_ID), false);

  /**
   * ⚠️ THE MIXED-BATCH GUARD IS SURFACE-BASED, NOT MODEL-BASED, so it survives
   * the move to one shared model unchanged: a frontend path and a backend path
   * in the same group still refuse, because their SURFACES differ even though
   * their model ids now match. `partitionCoderBatch` splits them into
   * sequential homogeneous groups before any provider call.
   */
  const mixed = resolveCoderBatchAssignment(
    [
      { path: "app/page.tsx", estimatedBytes: 400 },
      { path: "app/api/orders/route.ts", estimatedBytes: 400 },
    ],
    "website",
  );
  assert.equal(mixed.ok, false);
  assert.equal(mixed.ok === false ? mixed.reason : "", "mixed_assignment");
});

test("a mixed manifest batch is partitioned into sequential homogeneous groups", () => {
  const partitioned = partitionCoderBatch(
    [
      { path: "app/page.tsx", estimatedBytes: 400 },
      { path: "app/api/orders/route.ts", estimatedBytes: 400 },
      { path: "app/components/Hero.tsx", estimatedBytes: 400 },
    ],
    "website",
  );
  assert.equal(partitioned.ok, true);
  const groups = partitioned.groups;
  assert.deepEqual(
    groups.map((group) => group.map((entry) => entry.path)),
    [
      ["app/page.tsx"],
      ["app/api/orders/route.ts"],
      ["app/components/Hero.tsx"],
    ],
  );
  const all = groups.flat();
  assert.equal(new Set(all.map((entry) => entry.path)).size, all.length);
});

test("generateApp dispatches the canonical model for both frontend and backend files", async () => {
  const calls: Array<{ model: string; maxTokens: number | null }> = [];
  const batchAttempts: AgentProviderAttempt[] = [];
  let batchCount = 0;

  const outcome = await generateApp(
    {
      prompt: "Build the page and an orders endpoint",
      mode: "update",
      // Only the canonical value is accepted; even that validated value is
      // ignored for the per-surface Coder assignment below.
      requestedModel: ENGINEERING_MODEL_ID,
      onBatch: () => {
        batchCount += 1;
      },
    },
    {
      complete: async (
        selectedModel,
        messages,
        options: number | ChatCompletionOptions = {},
      ): Promise<ChatCompletionResult> => {
        const maxTokens =
          typeof options === "number" ? options : options.maxTokens ?? null;
        calls.push({ model: selectedModel.id, maxTokens });
        if (isPlanner(messages)) {
          return accepted(ENGINEERING_MODEL_ID, JSON.stringify({
            message: "Added the requested page and endpoint.",
            files: [
              { path: "app/page.tsx", estimatedBytes: 500 },
              { path: "app/api/orders/route.ts", estimatedBytes: 500 },
            ],
            deletedPaths: [],
          }));
        }
        const files = requestedPaths(messages).map((path): [string, string] => [
          path,
          "export default function Component() { return null; }",
        ]);
        return accepted(selectedModel.id, JSON.stringify({
          message: "Batch complete.",
          files,
        }));
      },
      onProviderAttempt: (event) => {
        if (event.type === "result" && event.attempt.phase === "batch") {
          batchAttempts.push(event.attempt);
        }
      },
      sleep: async () => {},
    },
  );

  assert.equal(isGenerationFailure(outcome), false);
  if (isGenerationFailure(outcome)) return;

  assert.equal(batchCount, 2);
  assert.equal(calls[0]?.model, ENGINEERING_MODEL_ID);
  assert.ok(calls.some((call) => call.model === FRONTEND_CODER_MODEL_ID));
  assert.ok(calls.some((call) => call.model === BACKEND_CODER_MODEL_ID));
  assert.equal(new Set(calls.map((call) => call.model)).has("openai/gpt-6-luna"), false);

  for (const call of calls.filter((candidate) => candidate.model === FRONTEND_CODER_MODEL_ID)) {
    assert.ok(call.maxTokens !== null);
    assert.ok(
      call.maxTokens! <= (agentAiModelById(FRONTEND_CODER_MODEL_ID)?.maxOutputTokens ?? Infinity),
    );
  }

  const frontend = batchAttempts.find((attempt) => attempt.model === FRONTEND_CODER_MODEL_ID);
  const backend = batchAttempts.find((attempt) => attempt.model === BACKEND_CODER_MODEL_ID);
  assert.ok(frontend);
  assert.ok(backend);
  assert.equal(frontend!.role, "frontend_coder");
  assert.equal(frontend!.taskKey, "generation:frontend:batch");
  assert.equal(frontend!.surface, "frontend");
  assert.equal(backend!.role, "backend_coder");
  assert.equal(backend!.taskKey, "generation:backend:batch");
  assert.equal(backend!.surface, "backend");

  /**
   * First-use order, duplicates removed. The planner and both coder surfaces now
   * all execute on the canonical model, so the run's durable attempts prove one
   * model — not three. The per-surface attribution is asserted above via the
   * batch attempts' role/taskKey/surface fields, which is what proves the split.
   */
  assert.deepEqual(outcome.result.modelsUsed, [ENGINEERING_MODEL_ID]);
});

test("a client-supplied non-engineering model is refused before any provider call", async () => {
  const calls: string[] = [];
  const outcome = await generateApp(
    {
      prompt: "Build the page and an orders endpoint",
      mode: "update",
      requestedModel: "openai/gpt-6-luna",
    },
    {
      complete: async (selectedModel) => {
        calls.push(selectedModel.id);
        return accepted(selectedModel.id, "{}");
      },
      sleep: async () => {},
    },
  );

  assert.equal(isGenerationFailure(outcome), true);
  if (!isGenerationFailure(outcome)) return;
  assert.equal(outcome.code, "GENERATION_MODEL_NOT_ALLOWED");
  assert.deepEqual(calls, []);
});

test("INR evidence uses the explicit rate and never turns unknown cost into zero", () => {
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    MAVLY_USD_INR_RATE: "88.50",
    MAVLY_USD_INR_RATE_SOURCE: "operator:unit-test",
    MAVLY_USD_INR_RATE_CAPTURED_AT: "2026-11-29T00:00:00.000Z",
  };

  // $0.0035 at ₹88.50 = ₹0.30975 → 31 paise → one ₹0.35 credit.
  const known = generationCostEvidence(0.0035, env);
  assert.equal(known.known, true);
  assert.equal(known.inrPaise, "31");
  assert.equal(known.credits, "1");
  assert.equal(known.fxRateMicros, "88500000");

  const unknownCost = generationCostEvidence(null, env);
  assert.equal(unknownCost.known, false);
  assert.equal(unknownCost.inrPaise, null);
  assert.equal(unknownCost.code, "unknown_cost");

  const noRate = generationCostEvidence(0.0035, { NODE_ENV: "test" });
  assert.equal(noRate.known, false);
  assert.equal(noRate.inrPaise, null);
  assert.equal(noRate.code, "missing_exchange_rate");

  const noSource = generationCostEvidence(0.0035, {
    NODE_ENV: "test",
    MAVLY_USD_INR_RATE: "88.50",
    MAVLY_USD_INR_RATE_CAPTURED_AT: "2026-11-29T00:00:00.000Z",
  });
  assert.equal(noSource.known, false);
  assert.equal(noSource.inrPaise, null);
  assert.equal(noSource.code, "missing_rate_source");
});
