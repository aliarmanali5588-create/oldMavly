/**
 * ═══ STAGE C REGRESSION: NO DUPLICATE PAID CALLS, NO FICTIONAL CEILINGS ══════
 *
 * Two cost defects, both of which spend money without producing anything new:
 *
 *   C1 — a resume of an unfinished plan re-sent the ORIGINAL oversized planning
 *        request instead of the compact retry the planning checkpoint recorded.
 *        Every resume paid for the same guaranteed output-limit failure.
 *   C2 — the preview floor (16,000) is above the frontend Coder's configured cap
 *        (6,000), so the floor described a ceiling no approved model could return.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PREVIEW_OUTPUT_TOKENS,
  batchOutputTokensFor,
  generateApp,
  isGenerationFailure,
} from "../src/lib/ai/agent";
import { AGENT_MODEL_CATALOG } from "../src/lib/ai/agent-models";
import { usableOutputTokens } from "../src/lib/generation/file-output-budget";

const FRONTEND_MAX = 6_000;
const BACKEND_MAX = 24_000;

/* ── C2: the preview floor is clamped to what the model can spend ───────── */

test("the preview floor never exceeds the model's usable output", () => {
  const ceiling = batchOutputTokensFor(20_000, true, FRONTEND_MAX);
  assert.ok(
    ceiling <= usableOutputTokens(FRONTEND_MAX),
    `preview ceiling ${ceiling} must not exceed usable output ${usableOutputTokens(FRONTEND_MAX)}`,
  );
});

test("the preview floor is still applied for a model that can spend it", () => {
  const ceiling = batchOutputTokensFor(1_000, true, BACKEND_MAX);
  assert.ok(
    ceiling >= PREVIEW_OUTPUT_TOKENS,
    "a small preview still gets its deliberate floor on a model that can hold it",
  );
});

test("a batch ceiling never exceeds the model's usable output for any catalog model", () => {
  for (const model of AGENT_MODEL_CATALOG) {
    const usable = usableOutputTokens(model.maxOutputTokens);
    for (const bytes of [1_000, 20_000, 48_000, 200_000]) {
      const ceiling = batchOutputTokensFor(bytes, false, model.maxOutputTokens);
      assert.ok(
        ceiling <= usable,
        `${model.id}: ceiling ${ceiling} for ${bytes} bytes exceeds usable ${usable}`,
      );
    }
  }
});

/* ── C1: a resume retries the plan compactly, it does not re-plan ───────── */

test("a resumed run with a persisted plan does not call the planner again", async () => {
  const calls: string[] = [];
  const manifest = {
    files: [
      { path: "app/page.tsx", estimatedBytes: 500 },
      { path: "preview.html", estimatedBytes: 500 },
    ],
  };

  const outcome = await generateApp(
    {
      prompt: "Build a landing page.",
      mode: "update",
      existingFiles: [{ path: "app/page.tsx", content: "old" }],
      resume: {
        manifest,
        completedPaths: ["app/page.tsx"],
        nextBatchIndex: 1,
      },
    } as never,
    {
      complete: async (_model, messages) => {
        const text = messages
          .map((message) => (typeof message.content === "string" ? message.content : ""))
          .join("\n");
        calls.push(text.includes("project planner") ? "planner" : "batch");
        return {
          ok: true,
          content: JSON.stringify({
            message: "b",
            files: [
              {
                path: "preview.html",
                content: "<!doctype html><html><head><title>S</title></head><body>S</body></html>",
              },
            ],
          }),
          metadata: {
            status: 200,
            requestedModel: "x",
            model: "x",
            finishReason: "stop",
            usage: {},
          },
        } as never;
      },
      sleep: async () => {},
    } as never,
  );

  assert.equal(
    calls.includes("planner"),
    false,
    "a persisted plan must be reused, never re-planned",
  );
  assert.equal(isGenerationFailure(outcome), false, JSON.stringify(outcome).slice(0, 300));
});

test("a resume with a compact planning checkpoint sends the compact planning request", async () => {
  const plannerPrompts: string[] = [];

  await generateApp(
    {
      prompt: "Build a landing page.",
      mode: "create",
      resume: {
        planningCheckpoint: { type: "mavly_planning_checkpoint", version: 1, nextAttempt: "compact" },
      },
    } as never,
    {
      complete: async (_model, messages) => {
        const text = messages
          .map((message) => (typeof message.content === "string" ? message.content : ""))
          .join("\n");
        if (text.includes("project planner")) {
          plannerPrompts.push(text);
          return {
            ok: true,
            content: JSON.stringify({
              message: "p",
              files: [{ path: "app/page.tsx", estimatedBytes: 500 }],
            }),
            metadata: {
              status: 200,
              requestedModel: "x",
              model: "x",
              finishReason: "stop",
              usage: {},
            },
          } as never;
        }
        return {
          ok: true,
          content: JSON.stringify({
            message: "b",
            files: [{ path: "app/page.tsx", content: "export default function Page(){return null;}" }],
          }),
          metadata: {
            status: 200,
            requestedModel: "x",
            model: "x",
            finishReason: "stop",
            usage: {},
          },
        } as never;
      },
      sleep: async () => {},
    } as never,
  );

  assert.equal(plannerPrompts.length, 1, "the planner must be called exactly once");
  assert.match(
    plannerPrompts[0],
    /compact|fewer|smaller|shortest/i,
    "the resumed planning request must be the compact one, not a repeat of the oversized request",
  );
});
