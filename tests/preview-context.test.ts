/**
 * ═══ ISSUE B — PREVIEW CONTEXT COMPLETENESS ══════════════════════════════════
 *
 * `preview.html` is a SELF-CONTAINED prototype: inline CSS/JS, no imports, no
 * external assets. Nothing in a generated project imports it and it imports
 * nothing, so no other file's *compilation* depends on its body.
 *
 * What the batching work could still get wrong, and what these tests pin:
 *
 *   1. the batch that WRITES the shell must receive its body plus the entry
 *      points it must match (and must never lose either to a char budget);
 *   2. every other batch must be told, explicitly and compactly, that the shell
 *      exists, is standalone and was not sent — never silently missing;
 *   3. the compact contract must reflect the CURRENT source (including files
 *      generated earlier in the same run), so it cannot go stale;
 *   4. anchor detection must work in `src/app/` and `pages/` too, not only in the
 *      generated root layout.
 *
 * Pure: no sandbox, no provider, no database.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  SMALL_PROJECT_FILE_LIMIT,
  isContextAnchor,
  isPreviewShellPath,
  previewShellContract,
  selectBatchContext,
} from "../src/lib/ai/project-context";

interface FixtureOptions {
  preview?: boolean;
  srcDir?: boolean;
}

/** A realistic App Router project with `count` files, optional preview shell. */
function project(count: number, options: FixtureOptions = {}) {
  const root = options.srcDir ? "src/app" : "app";
  const base = [
    { path: "package.json", content: '{"name":"x","dependencies":{"next":"16.0.0"}}' },
    {
      path: `${root}/layout.tsx`,
      content: 'import "./globals.css";\nexport default function Root({ children }: { children: React.ReactNode }) { return <html><body>{children}</body></html>; }',
    },
    {
      path: `${root}/page.tsx`,
      content: 'import { Hero } from "../components/Hero";\nexport default function Page() { return <Hero />; }',
    },
    { path: `${root}/globals.css`, content: ":root { --brand: #123456; }" },
    {
      path: "components/Hero.tsx",
      content: 'import "./hero.css";\nexport function Hero() { return <section className="hero">Hi</section>; }',
    },
    { path: "components/hero.css", content: ".hero { padding: 40px; }" },
    { path: "tsconfig.json", content: '{"compilerOptions":{"strict":true}}' },
  ];
  const extras = Array.from({ length: Math.max(0, count - base.length - (options.preview ? 1 : 0)) }, (_, index) => ({
    path: `components/Section${index + 1}.tsx`,
    content: `export function Section${index + 1}() { return <div>Section ${index + 1}</div>; }`,
  }));
  return [
    ...base,
    ...extras,
    ...(options.preview
      ? [
          {
            path: "preview.html",
            content: '<!doctype html><html><head><style>body{color:#123}</style></head><body><h1>Hero</h1></body></html>',
          },
        ]
      : []),
  ];
}

const MAX_CHARS = 60_000;

// ── Small projects keep the shell ───────────────────────────────────────────

test("a small project with a preview shell still sends every file", () => {
  const files = project(SMALL_PROJECT_FILE_LIMIT, { preview: true });
  const context = selectBatchContext({
    files,
    requestedPaths: ["components/Hero.tsx"],
    maxChars: MAX_CHARS,
  });
  assert.equal(context.files.length, files.length);
  assert.ok(context.files.some((file) => file.path === "preview.html"));
  assert.deepEqual(context.omittedPaths, []);
  assert.equal(context.previewShell?.path, "preview.html");
  assert.equal(context.previewShell?.included, false);
});

// ── The batch that writes the shell receives it ─────────────────────────────

test("a batch that writes the preview shell receives its body and the entry points", () => {
  const files = project(20, { preview: true });
  const context = selectBatchContext({
    files,
    requestedPaths: ["preview.html"],
    maxChars: MAX_CHARS,
  });
  const sent = context.files.map((file) => file.path);

  assert.ok(sent.includes("preview.html"));
  assert.equal(context.previewShell?.included, true);
  /** The shell must be able to mirror the real UI contract. */
  assert.ok(sent.includes("app/layout.tsx"));
  assert.ok(sent.includes("app/page.tsx"));
  assert.ok(sent.includes("app/globals.css"));
  assert.ok(!context.omittedPaths.includes("preview.html"));
});

test("the shell's supporting components arrive through the dependency closure", () => {
  const files = project(20, { preview: true });
  const context = selectBatchContext({
    files,
    requestedPaths: ["preview.html"],
    maxChars: MAX_CHARS,
  });
  const sent = context.files.map((file) => file.path);
  /** `app/page.tsx` is an anchor and imports Hero, which imports hero.css. */
  assert.ok(sent.includes("components/Hero.tsx"));
  assert.ok(sent.includes("components/hero.css"));
});

// ── Every other batch is told, explicitly and compactly ─────────────────────

test("a batch that does not write the shell gets a compact contract, not a silent gap", () => {
  const files = project(20, { preview: true });
  const context = selectBatchContext({
    files,
    requestedPaths: ["components/Hero.tsx"],
    maxChars: MAX_CHARS,
  });
  const sent = context.files.map((file) => file.path);

  assert.ok(!sent.includes("preview.html"));
  assert.ok(context.omittedPaths.includes("preview.html"));
  assert.ok(context.previewShell);
  assert.equal(context.previewShell?.included, false);
  /** Path, size and a short hash — enough to state the fact, not the body. */
  assert.equal(context.previewShell?.path, "preview.html");
  assert.ok((context.previewShell?.bytes ?? 0) > 0);
  assert.match(context.previewShell?.hash ?? "", /^[a-f0-9]{12}$/);
});

test("no preview shell means no contract and no note", () => {
  const files = project(20);
  const context = selectBatchContext({
    files,
    requestedPaths: ["components/Hero.tsx"],
    maxChars: MAX_CHARS,
  });
  assert.equal(context.previewShell, null);
  assert.ok(!context.omittedPaths.includes("preview.html"));
  assert.equal(previewShellContract(files, ["components/Hero.tsx"]), null);
});

// ── Freshness ───────────────────────────────────────────────────────────────

test("a changed preview shell changes its contract hash", () => {
  const files = project(20, { preview: true });
  const before = previewShellContract(files, []);
  const edited = files.map((file) =>
    file.path === "preview.html"
      ? { ...file, content: `${file.content}\n<!-- updated -->` }
      : file,
  );
  const after = previewShellContract(edited, []);
  assert.ok(before && after);
  assert.notEqual(before?.hash, after?.hash);
});

test("the contract reflects a shell generated earlier in the same run", () => {
  /**
   * Multi-batch: batch 1 rewrites preview.html, so batch 2 must not be handed the
   * pre-run hash. `generated` is the run's own in-memory output and outranks the
   * saved file.
   */
  const files = project(20, { preview: true });
  const savedHash = previewShellContract(files, [])?.hash;
  const nextShell = '<!doctype html><html><body><h1>New hero</h1></body></html>';
  const expected = previewShellContract(
    [...files.filter((file) => file.path !== "preview.html"), { path: "preview.html", content: nextShell }],
    [],
  )?.hash;

  const context = selectBatchContext({
    files,
    requestedPaths: ["components/Section1.tsx"],
    generated: new Map([["preview.html", nextShell]]),
    maxChars: MAX_CHARS,
  });

  assert.ok(context.previewShell);
  assert.equal(context.previewShell?.hash, expected);
  assert.notEqual(context.previewShell?.hash, savedHash);
  assert.ok(!context.files.map((file) => file.path).includes("preview.html"));
});

// ── The budget never drops required context ─────────────────────────────────

test("a tight budget drops surrounding files but never a requested file or an anchor", () => {
  const files = project(60, { preview: true });
  const context = selectBatchContext({
    files,
    requestedPaths: ["components/Section7.tsx"],
    maxChars: 200,
  });
  const sent = context.files.map((file) => file.path);

  assert.ok(sent.includes("components/Section7.tsx"));
  assert.ok(sent.includes("package.json"));
  assert.ok(sent.includes("app/layout.tsx"));
  assert.ok(sent.includes("app/page.tsx"));
  assert.ok(sent.includes("app/globals.css"));
  /** The shell is not required by this batch, so it is named instead. */
  assert.ok(!sent.includes("preview.html"));
  assert.ok(context.omittedPaths.includes("preview.html"));
  assert.ok(context.omittedPaths.length > 0);
});

test("context stays bounded for a large project", () => {
  const files = project(60, { preview: true });
  const context = selectBatchContext({
    files,
    requestedPaths: ["components/Section2.tsx"],
    maxChars: MAX_CHARS,
  });
  assert.ok(context.files.length < files.length);
  assert.ok(context.omittedPaths.length > 0);
  /** Anchors + requested + closure, not the whole project. */
  assert.ok(context.files.length <= files.length);
});

// ── Anchor coverage in other layouts ────────────────────────────────────────

test("entry points are recognised under src/ and in the pages router", () => {
  for (const path of [
    "app/layout.tsx",
    "app/page.tsx",
    "src/app/layout.tsx",
    "src/app/page.tsx",
    "src/app/globals.css",
    "pages/_app.tsx",
    "src/pages/index.tsx",
    "app/_layout.tsx",
    "package.json",
    "tsconfig.json",
    "index.html",
    "public/index.html",
  ]) {
    assert.equal(isContextAnchor(path), true, path);
  }
  for (const path of ["components/Section1.tsx", "app/api/hello/route.ts", "preview.html"]) {
    assert.equal(isContextAnchor(path), false, path);
  }
});

test("a src/app project keeps its entry points in a large batch", () => {
  const files = project(20, { preview: true, srcDir: true });
  const context = selectBatchContext({
    files,
    requestedPaths: ["components/Section2.tsx"],
    maxChars: MAX_CHARS,
  });
  const sent = context.files.map((file) => file.path);
  assert.ok(sent.includes("src/app/layout.tsx"));
  assert.ok(sent.includes("src/app/page.tsx"));
  assert.ok(sent.includes("src/app/globals.css"));
});

test("the shell path family is exactly the static entry documents", () => {
  assert.equal(isPreviewShellPath("preview.html"), true);
  assert.equal(isPreviewShellPath("index.html"), true);
  assert.equal(isPreviewShellPath("public/index.html"), true);
  assert.equal(isPreviewShellPath("app/page.tsx"), false);
  assert.equal(isPreviewShellPath("preview.tsx"), false);
});
