import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isRunOver } from "../src/lib/run-progress";
import {
  buildFileStream,
  countSettled,
  fileTypeLabel,
} from "../src/components/workspace/generation/file-stream";

const panel = readFileSync(
  new URL("../src/components/workspace/PreviewPanel.tsx", import.meta.url),
  "utf8",
);
const canvas = readFileSync(
  new URL("../src/components/workspace/generation/GenerationCanvas.tsx", import.meta.url),
  "utf8",
);
const page = readFileSync(
  new URL("../src/app/project/[projectId]/page.tsx", import.meta.url),
  "utf8",
);
const css = readFileSync(
  new URL("../src/app/globals.css", import.meta.url),
  "utf8",
);

test("the generation canvas is limited to an initial generation with no preview URL", () => {
  assert.match(panel, /showCanvas \? \(/);
  assert.match(panel, /motionActive=\{canvasMotionActive\}/);
  assert.match(panel, /: \(\s*<div className="flex flex-col items-center justify-center text-center px-8">/);
  assert.match(page, /const showInitialGenerationLoader = isBuilding && !hasSuccessfulWebsite;/);
  assert.match(page, /const hasSuccessfulWebsite =\s*Boolean\(previewUrl\) \|\|/);
});

test("a usable real preview replaces the canvas without waiting for its animation", () => {
  assert.match(panel, /<iframe[\s\S]*?src=\{fullIframeUrl \|\| undefined\}/);
  assert.match(panel, /onLoad=\{\(\) => \{[\s\S]*?setIframeLoading\(false\);[\s\S]*?setCanvasRevealing\(true\)/);
  assert.match(panel, /className=\{`preview-canvas-reveal[\s\S]*?canvasRevealing \? "preview-canvas-revealing"/);
  assert.match(panel, /setCanvasSessionActive\(false\)/);
  assert.match(page, /const shownPreviewUrl = previewUrl \?\? verifiedInitialPreviewUrl;/);
  assert.match(page, /const verifiedInitialPreviewUrl = showInitialGenerationLoader && isV2 && previewReady/);
});

test("an existing website remains usable during a follow-up generation", () => {
  assert.match(page, /Boolean\(previewUrl\) \|\|/);
  assert.match(page, /const showInitialGenerationLoader = isBuilding && !hasSuccessfulWebsite;/);
  assert.match(
    page,
    /options\.preservePreviewOnUnsuccessfulRun &&\s*\(res\.data\.currentRun\?\.status !== "done" \|\| !nextPreviewUrl\)\s*\?\s*current/,
  );
});

test("terminal generation states leave the loader gate and preserve actionable labels", () => {
  assert.match(page, /const isBuilding = project\?\.agentProcessStatus === "init";/);
  assert.match(panel, /showCanvas \? \(/);
  assert.match(panel, /"No preview yet"/);
  assert.equal(isRunOver("failed"), true);
  assert.equal(isRunOver("cancelled"), true);
  assert.equal(isRunOver("done"), true);
  assert.equal(isRunOver("writing-files"), false);
});

test("the ambient canvas replaced the wireframe and is reduced-motion aware", () => {
  // The wireframe and its step timeline are gone, not merely hidden.
  assert.doesNotMatch(canvas, /living-canvas|living-browser|preview-loader/);
  assert.doesNotMatch(css, /living-canvas|living-browser|preview-loader-step/);
  assert.doesNotMatch(css, /\.preview-loader\b/);

  // The ambient field: a dot matrix and three blurred pastel blobs.
  assert.match(canvas, /generation-dot-grid/);
  assert.match(css, /\.generation-dot-grid \{/);
  assert.match(css, /#c084fc/);
  assert.match(css, /#fb7185/);
  assert.match(css, /#38bdf8/);
  assert.match(css, /filter: blur\(80px\)/);

  // The frosted card and its rotating micro-copy.
  assert.match(canvas, /generation-glass/);
  assert.match(canvas, /backdrop-blur-xl/);
  assert.match(css, /\.generation-glass \{/);
  assert.match(canvas, /MICRO_COPY_MS = 3_000/);
  assert.match(canvas, /Designing coffee shop aesthetic/);

  // The code rain is real source at very low opacity, and it is optional.
  assert.match(canvas, /opacity-\[0\.05\]/);
  assert.match(canvas, /useCodeRainLines/);

  // Every infinite animation sits inside a no-preference block: find the block that
  // precedes each keyframe and prove no reduce block intervenes.
  const insideNoPreference = (needle: string) => {
    const at = css.indexOf(needle);
    if (at < 0) return false;
    const block = css.lastIndexOf("@media (prefers-reduced-motion: no-preference)", at);
    const reduce = css.indexOf("@media (prefers-reduced-motion: reduce)", block);
    return block >= 0 && at > block && (reduce === -1 || at < reduce);
  };
  assert.equal(insideNoPreference("@keyframes generation-drift-a"), true);
  assert.equal(insideNoPreference("@keyframes code-rain-fall"), true);
  assert.equal(insideNoPreference("@keyframes stream-shimmer-sweep"), true);
  assert.equal(insideNoPreference("@keyframes stream-dot-ping"), true);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*?\.code-rain-a/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*?\.preview-frame-content/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*?\.preview-canvas-reveal/);
});

test("the canvas dissolves into the preview with a blur, not a hard cut", () => {
  assert.match(css, /\.preview-canvas-revealing \{[^}]*filter: blur\(12px\)/);
  assert.match(css, /\.preview-canvas-reveal \{[^}]*filter 400ms/);
});

test("the file feed is folded from real backend steps, one row per path", () => {
  const steps = [
    { at: 1, kind: "create" as const, file: "src/App.tsx", ok: true, added: 40 },
    { at: 2, kind: "create" as const, file: "src/styles.css", ok: true, added: 12 },
    { at: 3, kind: "edit" as const, file: "src/App.tsx", ok: true, added: 6, removed: 1 },
    { at: 4, kind: "command" as const, task: "build" as const, ok: true },
  ];
  const feed = buildFileStream(steps);

  // Two files, not four steps — and the edited file keeps its original position.
  assert.deepEqual(feed.map((entry) => entry.path), ["src/App.tsx", "src/styles.css"]);
  // The step's own numbers win over the cumulative list, so nothing double-counts.
  assert.equal(feed[0].added, 6);
  assert.equal(feed[0].removed, 1);
  assert.equal(countSettled(feed), 2);
});

test("the cumulative file list fills in paths whose steps scrolled away", () => {
  // `files` is cumulative for the whole run; `steps` is only a recent window.
  const feed = buildFileStream(
    [{ at: 9, kind: "edit", file: "src/App.tsx", ok: true, added: 6, removed: 1 }],
    [
      { path: "src/App.tsx", change: "create", added: 40, removed: 0 },
      { path: "src/legacy/Old.tsx", change: "create", added: 18, removed: 0 },
    ],
  );

  assert.deepEqual(feed.map((entry) => entry.path), ["src/App.tsx", "src/legacy/Old.tsx"]);
  // The step reported lines, so its numbers win — not 40 + 6.
  assert.equal(feed[0].added, 6);
  // The scrolled-away path keeps the cumulative totals it was seeded with.
  assert.equal(feed[1].added, 18);
  assert.equal(countSettled(feed), 2);
});

test("a step that reports no line counts never erases known totals", () => {
  const feed = buildFileStream(
    [{ at: 9, kind: "edit", file: "src/App.tsx", ok: true }],
    [{ path: "src/App.tsx", change: "create", added: 40, removed: 2 }],
  );
  assert.equal(feed[0].added, 40);
  assert.equal(feed[0].removed, 2);
});

test("a file is only confirmed when the backend reported an outcome", () => {
  const pending = buildFileStream([{ at: 1, kind: "create", file: "src/Hero.tsx" }]);
  assert.equal(pending[0].state, "writing");

  const failed = buildFileStream([{ at: 1, kind: "create", file: "src/Hero.tsx", ok: false }]);
  assert.equal(failed[0].state, "failed");

  const done = buildFileStream([{ at: 1, kind: "create", file: "src/Hero.tsx", ok: true }]);
  assert.equal(done[0].state, "done");
});

test("file pills label their type from the path", () => {
  assert.equal(fileTypeLabel("src/App.tsx"), "TSX");
  assert.equal(fileTypeLabel("src/styles.css"), "CSS");
  assert.equal(fileTypeLabel("package.json"), "JSON");
  assert.equal(fileTypeLabel("src/lib/agent.ts"), "TS");
  assert.equal(fileTypeLabel("README.md"), "MD");
  assert.equal(fileTypeLabel("no-extension"), "FILE");
});
