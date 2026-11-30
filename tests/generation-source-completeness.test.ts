/**
 * ═══ STAGE B1 REGRESSION: STRUCTURAL COMPLETENESS ════════════════════════════
 *
 * RC-4: a response can end cleanly with valid JSON whose `content` is truncated.
 * Only `preview.html` was checked, so a cut-off `app/page.tsx` was persisted as a
 * completed file.
 *
 * These tests pin BOTH directions. Catching truncation is only half the job: a
 * false positive rejects a good file and burns a recovery attempt, so every
 * awkward-but-valid construct below must be accepted.
 *
 * Pure: no provider, no database, no file writes.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  extensionOf,
  isCompleteSource,
  sourceCompletenessProblem,
} from "../src/lib/generation/source-completeness";

// ── Incomplete output must be caught ────────────────────────────────────────

test("a TSX file cut off mid-component is incomplete", () => {
  const result = sourceCompletenessProblem(
    "app/page.tsx",
    "export default function Page() {\n  return <main>",
  );
  assert.equal(result.ok, false);
  assert.equal(result.problem, "unbalanced_brackets");
});

test("a TSX file cut off after a function signature is incomplete", () => {
  assert.equal(
    isCompleteSource("app/page.tsx", "export default function Page() {"),
    false,
  );
});

test("a JSX file cut off inside an element is incomplete", () => {
  assert.equal(
    isCompleteSource("components/Hero.jsx", "export const Hero = () => (<div><h1>Hi</h1>"),
    false,
  );
});

test("a JavaScript file cut off inside a string is incomplete", () => {
  const result = sourceCompletenessProblem(
    "lib/util.js",
    'export const label = "restaurant menu',
  );
  assert.equal(result.ok, false);
  assert.equal(result.problem, "unterminated_string");
});

test("a TypeScript file cut off inside a block comment is incomplete", () => {
  const result = sourceCompletenessProblem(
    "lib/data.ts",
    "export const x = 1;\n/* the model stopped here",
  );
  assert.equal(result.ok, false);
  assert.equal(result.problem, "unterminated_comment");
});

test("a file cut off inside a template literal is incomplete", () => {
  const result = sourceCompletenessProblem(
    "lib/query.ts",
    "export const q = `select * from notes",
  );
  assert.equal(result.ok, false);
  assert.equal(result.problem, "unterminated_template");
});

test("a CSS file cut off inside a rule is incomplete", () => {
  const result = sourceCompletenessProblem(
    "app/globals.css",
    ".hero {\n  display: flex;\n  color: red;",
  );
  assert.equal(result.ok, false);
  assert.equal(result.problem, "unbalanced_brackets");
});

test("a truncated JSON file is incomplete", () => {
  const result = sourceCompletenessProblem(
    "package.json",
    '{"name":"app","dependencies":{"react":"19"',
  );
  assert.equal(result.ok, false);
  assert.equal(result.problem, "invalid_json");
});

test("an empty file is incomplete", () => {
  const result = sourceCompletenessProblem("app/page.tsx", "   \n  ");
  assert.equal(result.ok, false);
  assert.equal(result.problem, "empty_content");
});

// ── Valid output must be accepted (no false positives) ──────────────────────

test("a complete complex TSX component is accepted", () => {
  const source = `"use client";

import { useState } from "react";

interface Props {
  title: string;
  items: Array<{ id: number; label: string }>;
}

export default function Menu({ title, items }: Props) {
  const [open, setOpen] = useState<boolean>(false);
  const total = items.reduce((sum, item) => sum + item.id, 0);

  return (
    <section className="menu">
      <h1>{title}</h1>
      {open && (
        <ul>
          {items.map((item) => (
            <li key={item.id}>{item.label}</li>
          ))}
        </ul>
      )}
      <button onClick={() => setOpen((value) => !value)}>
        {open ? "Hide" : "Show"} ({total})
      </button>
    </section>
  );
}
`;
  assert.equal(isCompleteSource("app/page.tsx", source), true);
});

test("nested components and generics are accepted", () => {
  const source = `export function Outer() {
  function Inner<T extends object>(value: T): T {
    return value;
  }
  const map = new Map<string, Array<number>>();
  return <div>{String(Inner({ a: 1 }).a)}{map.size}</div>;
}
`;
  assert.equal(isCompleteSource("components/Outer.tsx", source), true);
});

test("brackets inside strings and comments do not confuse the scan", () => {
  const source = `// a comment with { an unclosed brace
const a = "a string with } and { and )";
const b = 'another with ( and ]';
/* block comment with { [ ( */
export const c = a + b;
`;
  assert.equal(isCompleteSource("lib/brackets.ts", source), true);
});

test("a regex literal containing brackets and braces is accepted", () => {
  const source = `const pattern = /^[a-z{]+(?:\\/[a-z]+)*$/i;
const divided = 10 / 2;
export const both = [pattern, divided];
`;
  assert.equal(isCompleteSource("lib/regex.ts", source), true);
});

test("a template literal with interpolation is accepted", () => {
  const source = `const name = "x";
const message = \`hello \${name} and \${name.toUpperCase()} {not a brace}\`;
export default message;
`;
  assert.equal(isCompleteSource("lib/template.ts", source), true);
});

test("valid CSS is accepted", () => {
  const source = `@import "tailwindcss";

:root {
  --brand: #c2410c;
}

.hero {
  display: flex;
  gap: 1rem;
}

@media (max-width: 640px) {
  .hero { flex-direction: column; }
}
`;
  assert.equal(isCompleteSource("app/globals.css", source), true);
});

test("valid JSON is accepted", () => {
  const source = JSON.stringify(
    { name: "app", dependencies: { react: "19.0.0", next: "16.0.0" } },
    null,
    2,
  );
  assert.equal(isCompleteSource("package.json", source), true);
});

test("unicode source is accepted", () => {
  const source = `export const labels = {
  title: "कार्तिक रेस्टोरेंट",
  subtitle: "メニュー — 菜单",
  emoji: "🍜",
};
`;
  assert.equal(isCompleteSource("lib/labels.ts", source), true);
});

test("a file ending in a line comment is accepted", () => {
  assert.equal(
    isCompleteSource("lib/end.ts", "export const x = 1;\n// trailing note"),
    true,
  );
});

test("valid HTML is not rejected by the source scanner", () => {
  const source = `<!doctype html>
<html lang="en">
  <head><title>Menu</title></head>
  <body><main id="app"></main></body>
</html>
`;
  assert.equal(isCompleteSource("public/static.html", source), true);
});

test("an unknown extension is accepted rather than guessed at", () => {
  assert.equal(isCompleteSource("README.md", "# Restaurant\n\nRun `npm run dev`."), true);
  assert.equal(isCompleteSource("Dockerfile", "FROM node:22"), true);
});

test("extension parsing is case-insensitive and ignores query strings", () => {
  assert.equal(extensionOf("app/Page.TSX"), "tsx");
  assert.equal(extensionOf("app/page.tsx?v=2"), "tsx");
  assert.equal(extensionOf("Makefile"), "");
});
