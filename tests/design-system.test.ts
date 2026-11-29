/**
 * Design system: extraction, inference labelling, honest absence.
 *
 * ⚠️ THE ABSENCE TEST MATTERS MOST. A project with no theme must produce NO facts,
 * not a plausible default palette. A default would look authoritative and be wrong.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { buildProjectInventory } from "../src/lib/intelligence/project-inventory";
import {
  buildDesignSystemSnapshot,
  extractedFacts,
  renderDesignSystem,
} from "../src/lib/intelligence/design-system";

function designOf(files: { path: string; content: string }[]) {
  const inventory = buildProjectInventory({ projectId: "p", files });
  return buildDesignSystemSnapshot({ inventory, files });
}

const GLOBALS = `
:root {
  --background: #ffffff;
  --foreground: #0a0a0a;
  --primary: #2563eb;
  --radius-lg: 0.5rem;
  --font-sans: Inter, sans-serif;
  --space-4: 16px;
  --space-8: 32px;
  --space-12: 48px;
}
`;

test("CSS custom properties are extracted and classified", () => {
  const snapshot = designOf([{ path: "src/app/globals.css", content: GLOBALS }]);

  assert.ok(snapshot.colors.some((fact) => fact.key === "primary" && fact.value === "#2563eb"));
  assert.ok(snapshot.colors.some((fact) => fact.key === "background"));
  assert.ok(snapshot.radii.some((fact) => fact.key === "radius-lg"));
  assert.ok(snapshot.fonts.some((fact) => fact.key === "font-sans"));
  assert.ok(snapshot.spacing.some((fact) => fact.key === "space-4"));
});

test("every extracted fact names its source file", () => {
  const snapshot = designOf([{ path: "src/app/globals.css", content: GLOBALS }]);
  for (const fact of extractedFacts(snapshot)) {
    assert.equal(fact.sourceFile, "src/app/globals.css");
    assert.equal(fact.kind, "extracted");
    assert.equal(fact.inferenceBasis, null);
  }
});

test("a tailwind theme is read without executing the config", () => {
  // ⚠️ The config is never eval'd or required; it is pattern-read as text.
  const snapshot = designOf([
    {
      path: "tailwind.config.ts",
      content: `export default {
        theme: {
          extend: {
            colors: { brand: "#ff0000", accent: "#00ff00" },
            fontFamily: { display: "Satoshi, sans-serif" },
            borderRadius: { xl: "1rem" },
            screens: { tablet: "768px" },
          },
        },
      };`,
    },
  ]);

  assert.ok(snapshot.colors.some((fact) => fact.key === "color.brand" && fact.value === "#ff0000"));
  assert.ok(snapshot.fonts.some((fact) => fact.key === "font.display"));
  assert.ok(snapshot.radii.some((fact) => fact.key === "radius.xl"));
  assert.ok(snapshot.breakpoints.some((fact) => fact.key === "breakpoint.tablet"));
});

test("an inferred spacing scale is labelled as inferred with its basis", () => {
  const snapshot = designOf([{ path: "src/app/globals.css", content: GLOBALS }]);
  const inferred = snapshot.spacing.find((fact) => fact.kind === "inferred");
  assert.ok(inferred, "three agreeing spacing values should yield an inferred scale");
  assert.equal(inferred?.key, "spacing.scale");
  assert.ok(inferred?.inferenceBasis && inferred.inferenceBasis.length > 0);
  assert.ok(snapshot.notes.includes("spacing_scale_inferred"));
});

test("an inferred fact is excluded from the extracted set", () => {
  const snapshot = designOf([{ path: "src/app/globals.css", content: GLOBALS }]);
  const extracted = extractedFacts(snapshot);
  assert.ok(!extracted.some((fact) => fact.kind === "inferred"));
});

test("a project with no theme produces no facts and says so", () => {
  // ⚠️ The decisive assertion: no invented palette.
  const snapshot = designOf([{ path: "src/lib/a.ts", content: "export const a = 1;" }]);
  assert.equal(snapshot.hasThemeSource, false);
  assert.deepEqual(snapshot.colors, []);
  assert.deepEqual(snapshot.fonts, []);
  assert.deepEqual(snapshot.spacing, []);
  assert.ok(snapshot.notes.includes("no_theme_source_found"));
  assert.equal(renderDesignSystem(snapshot), "");
});

test("the rendered block marks inferred values in the text itself", () => {
  // ⚠️ A model reading a bare list cannot tell read values from guessed ones.
  const snapshot = designOf([{ path: "src/app/globals.css", content: GLOBALS }]);
  const rendered = renderDesignSystem(snapshot);
  assert.ok(rendered.includes("PROJECT DESIGN SYSTEM"));
  assert.ok(rendered.includes("INFERRED"));
  assert.ok(rendered.includes("Do not introduce a new palette"));
});

test("the rendered block respects its fact budget", () => {
  const many = Array.from({ length: 60 }, (_, index) => `  --color-${index}: #00000${index % 10};`).join("\n");
  const snapshot = designOf([{ path: "src/app/globals.css", content: `:root {\n${many}\n}` }]);
  const rendered = renderDesignSystem(snapshot, 10);
  const factLines = rendered.split("\n").filter((line) => line.trim().startsWith("color-"));
  assert.ok(factLines.length <= 10, `expected at most 10 fact lines, got ${factLines.length}`);
});

test("the snapshot carries the inventory version it came from", () => {
  const snapshot = designOf([{ path: "src/app/globals.css", content: GLOBALS }]);
  assert.equal(snapshot.schemaVersion, 1);
  assert.ok(snapshot.inventoryVersion.length > 0);
});
