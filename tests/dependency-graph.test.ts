/**
 * Dependency graph: extraction, resolution, confidence, blast radius.
 *
 * ⚠️ THE CONFIDENCE TESTS ARE THE POINT. A graph that reports an unresolved
 * specifier as `external` hides a broken reference; one that reports an incomplete
 * analysis as complete lets an agent believe it saw every consumer.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { buildProjectInventory } from "../src/lib/intelligence/project-inventory";
import {
  affectedBy,
  buildDependencyGraph,
  dependenciesOf,
  dependentsOf,
  extractSpecifiers,
  findCycles,
  hasUnresolvableDynamicImport,
  isDependencyIncomplete,
  isExternalSpecifier,
  isRoot,
} from "../src/lib/intelligence/dependency-graph";

function graphOf(files: { path: string; content: string }[]) {
  const inventory = buildProjectInventory({ projectId: "p", files });
  return buildDependencyGraph({ inventory, files });
}

test("a literal relative import resolves to a real file", () => {
  const graph = graphOf([
    { path: "src/lib/a.ts", content: 'import { b } from "./b";\n' },
    { path: "src/lib/b.ts", content: "export const b = 1;\n" },
  ]);

  const edges = dependenciesOf(graph, "src/lib/a.ts");
  const internal = edges.find((edge) => edge.confidence !== "external");
  assert.ok(internal);
  assert.equal(internal.to, "src/lib/b.ts");
  assert.equal(internal.confidence, "high");
  assert.equal(internal.method, "static_import");
});

test("an extensionless import resolves through the suffix list", () => {
  const graph = graphOf([
    { path: "src/app/page.tsx", content: 'import { Button } from "../components/Button";\n' },
    { path: "src/components/Button.tsx", content: "export const Button = 1;\n" },
  ]);
  const internal = dependenciesOf(graph, "src/app/page.tsx").find((edge) => edge.confidence !== "external");
  assert.equal(internal?.to, "src/components/Button.tsx");
});

test("a bare package specifier is external, not a project file", () => {
  const graph = graphOf([
    { path: "src/lib/a.ts", content: 'import { z } from "zod";\n' },
  ]);
  const edge = dependenciesOf(graph, "src/lib/a.ts")[0];
  assert.equal(edge?.confidence, "external");
  assert.equal(edge?.to, "zod");
  assert.ok(isExternalSpecifier("zod"));
  assert.ok(!isExternalSpecifier("./local"));
  assert.ok(!isExternalSpecifier("@/lib/local"));
});

test("an unresolved internal specifier is low confidence, not external", () => {
  // ⚠️ This is a deleted or mis-aliased file. Calling it external would hide it.
  const graph = graphOf([
    { path: "src/lib/a.ts", content: 'import { gone } from "./does-not-exist";\n' },
  ]);
  const edge = dependenciesOf(graph, "src/lib/a.ts")[0];
  assert.equal(edge?.confidence, "low");
  assert.ok(isDependencyIncomplete(graph, "src/lib/a.ts"));
});

test("the @/ alias resolves against src/", () => {
  const graph = graphOf([
    { path: "src/app/page.tsx", content: 'import { store } from "@/lib/mavly/store";\n' },
    { path: "src/lib/mavly/store.ts", content: "export const store = 1;\n" },
  ]);
  const internal = dependenciesOf(graph, "src/app/page.tsx").find((edge) => edge.confidence !== "external");
  assert.equal(internal?.to, "src/lib/mavly/store.ts");
});

test("a dynamic import with a literal is medium confidence", () => {
  // ⚠️ It resolves, but it loads conditionally, so a change does not always propagate.
  const graph = graphOf([
    { path: "src/lib/a.ts", content: 'const m = await import("./b");\n' },
    { path: "src/lib/b.ts", content: "export const b = 1;\n" },
  ]);
  const edge = dependenciesOf(graph, "src/lib/a.ts").find((e) => e.confidence !== "external");
  assert.equal(edge?.confidence, "medium");
  assert.equal(edge?.method, "dynamic_import");
});

test("a dynamic import with a variable marks the file incomplete", () => {
  assert.ok(hasUnresolvableDynamicImport('const m = await import(somePath);'));
  assert.ok(!hasUnresolvableDynamicImport('const m = await import("./literal");'));

  const graph = graphOf([
    { path: "src/lib/a.ts", content: 'const m = await import(somePath);\n' },
  ]);
  assert.ok(isDependencyIncomplete(graph, "src/lib/a.ts"));
});

test("re-exports and require are extracted", () => {
  const specifiers = extractSpecifiers(
    ['export * from "./a";', 'export { b } from "./b";', 'const c = require("./c");'].join("\n"),
  );
  const targets = specifiers.map((entry) => entry.specifier);
  assert.ok(targets.includes("./a"));
  assert.ok(targets.includes("./b"));
  assert.ok(targets.includes("./c"));
});

test("an import mentioned inside a string is not an edge", () => {
  // ⚠️ The patterns are anchored to a line start so prose cannot invent an edge.
  const specifiers = extractSpecifiers('const doc = "import x from \\"./fake\\"";');
  assert.deepEqual(specifiers, []);
});

test("dependents are the reverse index", () => {
  const graph = graphOf([
    { path: "src/a.ts", content: 'import "./b";\n' },
    { path: "src/c.ts", content: 'import "./b";\n' },
    { path: "src/b.ts", content: "export const b = 1;\n" },
  ]);
  assert.deepEqual(dependentsOf(graph, "src/b.ts"), ["src/a.ts", "src/c.ts"]);
});

test("a file nothing imports is a root", () => {
  const graph = graphOf([
    { path: "src/a.ts", content: 'import "./b";\n' },
    { path: "src/b.ts", content: "export const b = 1;\n" },
  ]);
  assert.ok(isRoot(graph, "src/a.ts"));
  assert.ok(!isRoot(graph, "src/b.ts"));
});

test("blast radius follows dependents transitively", () => {
  const graph = graphOf([
    { path: "src/c.ts", content: 'import "./b";\n' },
    { path: "src/b.ts", content: 'import "./a";\n' },
    { path: "src/a.ts", content: "export const a = 1;\n" },
  ]);
  const blast = affectedBy(graph, ["src/a.ts"], 3, 20);
  assert.ok(blast.affected.includes("src/b.ts"));
  assert.ok(blast.affected.includes("src/c.ts"));
  assert.ok(!blast.affected.includes("src/a.ts"), "the changed file is not its own dependent");
});

test("blast radius is bounded and admits truncation", () => {
  const files = [{ path: "src/a.ts", content: "export const a = 1;\n" }];
  for (let index = 0; index < 30; index += 1) {
    files.push({ path: `src/d${index}.ts`, content: 'import "./a";\n' });
  }
  const graph = graphOf(files);
  const blast = affectedBy(graph, ["src/a.ts"], 2, 5);
  assert.equal(blast.affected.length, 5);
  assert.equal(blast.truncated, true);
});

test("a cycle is reported rather than judged", () => {
  const graph = graphOf([
    { path: "src/a.ts", content: 'import "./b";\n' },
    { path: "src/b.ts", content: 'import "./a";\n' },
  ]);
  const cycles = findCycles(graph);
  assert.ok(cycles.length > 0, "a two-file cycle must be found");
});

test("a file in the inventory with no content is recorded as incomplete", () => {
  const inventory = buildProjectInventory({
    projectId: "p",
    files: [{ path: "src/a.ts", content: "x" }, { path: "src/b.ts", content: "y" }],
  });
  // Only a.ts content supplied.
  const graph = buildDependencyGraph({
    inventory,
    files: [{ path: "src/a.ts", content: "x" }],
  });
  assert.ok(isDependencyIncomplete(graph, "src/b.ts"));
});

test("the graph carries the inventory version it came from", () => {
  const graph = graphOf([{ path: "src/a.ts", content: "export const a = 1;\n" }]);
  assert.equal(graph.schemaVersion, 1);
  assert.ok(graph.inventoryVersion.length > 0);
  assert.equal(graph.projectId, "p");
});
