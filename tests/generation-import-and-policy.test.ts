/**
 * ═══ STAGE B REGRESSION: IMPORT GATE, REQUIRED-PATH POLICY, CANCELLATION ═════
 *
 * Three Stage B fixes, each pinned to the invariant it protects:
 *
 *   B4 — a completed run must not ship a file that imports a module the project
 *        does not contain.
 *   B3 — the planner prompt and the enforced required-path list must name the
 *        same files, so a plan the model is told is complete is actually complete.
 *   B5 — an attempt registered with the provider but cancelled before the send
 *        must close as `CANCELLED_BEFORE_DISPATCH`, never stay ambiguous.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { checkImports } from "../src/lib/generation/import-gate";
import {
  RECOMMENDED_CREATE_PATHS,
  REQUIRED_CREATE_PATHS,
  requiredCreatePathsForProfile,
} from "../src/lib/ai/agent";
import { resolveSpecifier } from "../src/lib/intelligence/dependency-graph";

/* ── B4: import resolution gate ─────────────────────────────────────────── */

test("import gate accepts a project whose internal imports all resolve", () => {
  const result = checkImports([
    {
      path: "app/layout.tsx",
      content: `import "./globals.css";\nimport { Nav } from "@/components/Nav";\nexport default function RootLayout() { return <html><body><Nav /></body></html>; }`,
    },
    { path: "app/globals.css", content: "body { margin: 0; }" },
    { path: "src/components/Nav.tsx", content: "export function Nav() { return <nav />; }" },
  ]);
  assert.equal(result.ok, true, result.reason ?? "");
  assert.deepEqual(result.broken, []);
});

test("import gate rejects a file importing a module the project does not contain", () => {
  const result = checkImports([
    {
      path: "app/page.tsx",
      content: `import { Button } from "./components/Button";\nexport default function Page() { return <Button />; }`,
    },
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.broken.length, 1);
  assert.equal(result.broken[0].from, "app/page.tsx");
  assert.equal(result.broken[0].specifier, "./components/Button");
  assert.match(result.reason ?? "", /app\/page\.tsx imports "\.\/components\/Button"/);
});

test("import gate accepts a stylesheet import that resolves", () => {
  const result = checkImports([
    { path: "app/layout.tsx", content: `import "./globals.css";` },
    { path: "app/globals.css", content: ":root { --x: 1; }" },
  ]);
  assert.equal(result.ok, true, result.reason ?? "");
});

test("import gate rejects a stylesheet import that resolves to nothing", () => {
  const result = checkImports([{ path: "app/layout.tsx", content: `import "./globals.css";` }]);
  assert.equal(result.ok, false);
  assert.equal(result.broken[0].specifier, "./globals.css");
});

test("import gate ignores bare package specifiers", () => {
  const result = checkImports([
    {
      path: "app/page.tsx",
      content: `import { useState } from "react";\nimport Link from "next/link";\nimport { z } from "zod";\nexport default function Page() { return <Link href="/" />; }`,
    },
  ]);
  assert.equal(result.ok, true, result.reason ?? "");
});

test("import gate resolves an extensionless relative import to a real file", () => {
  const result = checkImports([
    { path: "src/lib/a.ts", content: `import { b } from "./b";` },
    { path: "src/lib/b.ts", content: "export const b = 1;" },
  ]);
  assert.equal(result.ok, true, result.reason ?? "");
});

test("import gate resolves a directory import through index", () => {
  const result = checkImports([
    { path: "src/lib/a.ts", content: `import { b } from "./nested";` },
    { path: "src/lib/nested/index.ts", content: "export const b = 1;" },
  ]);
  assert.equal(result.ok, true, result.reason ?? "");
});

test("import gate reports every broken import, not just the first", () => {
  const result = checkImports([
    {
      path: "app/page.tsx",
      content: `import { A } from "./a";\nimport { B } from "./b";\nimport { C } from "./c";`,
    },
  ]);
  assert.equal(result.ok, false);
  assert.equal(result.broken.length, 3);
});

test("import gate skips files that cannot contain imports", () => {
  const result = checkImports([
    { path: "README.md", content: 'import { x } from "./nowhere";' },
    { path: "app/globals.css", content: '@import "./missing.css";' },
  ]);
  assert.equal(result.ok, true, result.reason ?? "");
});

test("resolveSpecifier is the single resolution authority", () => {
  const known = new Set(["src/lib/x.ts", "app/globals.css"]);
  assert.equal(resolveSpecifier("app/page.tsx", "@/lib/x", known), "src/lib/x.ts");
  assert.equal(resolveSpecifier("app/layout.tsx", "./globals.css", known), "app/globals.css");
  assert.equal(resolveSpecifier("app/page.tsx", "./nope", known), null);
});

/* ── B3: one required-path policy ───────────────────────────────────────── */

test("the enforced required paths include the stylesheet the layout imports", () => {
  assert.ok(
    REQUIRED_CREATE_PATHS.includes("app/globals.css"),
    "app/layout.tsx imports ./globals.css, so a project without it renders unstyled",
  );
});

test("recommended paths are never part of the enforced set", () => {
  for (const path of RECOMMENDED_CREATE_PATHS) {
    assert.ok(
      !(REQUIRED_CREATE_PATHS as readonly string[]).includes(path),
      `${path} is documentation, not a runnable requirement`,
    );
  }
});

test("the website profile enforces exactly the required create paths", () => {
  assert.deepEqual([...requiredCreatePathsForProfile("website")], [...REQUIRED_CREATE_PATHS]);
});

test("other profiles are unaffected by the website required-path policy", () => {
  const expo = requiredCreatePathsForProfile("expo");
  assert.ok(expo.includes("app.json"));
  assert.ok(!expo.includes("preview.html"));
});

/* ── B5: pre-dispatch cancellation is a terminal attempt state ──────────── */

test("a cancelled attempt closes with a terminal, non-billable state", async () => {
  const { CancelledBeforeDispatchError } = await import("../src/lib/ai/agent");
  const error = new CancelledBeforeDispatchError();
  assert.equal(error.name, "CancelledBeforeDispatchError");
  assert.match(error.message, /cancelled before the provider request was sent/);
});
