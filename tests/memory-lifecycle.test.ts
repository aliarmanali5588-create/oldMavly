/**
 * Memory lifecycle: freshness, incremental update, last-known-good preservation.
 *
 * ⚠️ THE STALENESS AND FAILURE-PRESERVATION TESTS ARE THE POINT. Memory that
 * cannot tell it is out of date is worse than no memory, and an update that
 * overwrites good memory with a partial refresh is a self-inflicted outage.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { buildProjectInventory } from "../src/lib/intelligence/project-inventory";
import { buildDependencyGraph } from "../src/lib/intelligence/dependency-graph";
import {
  applyUpdate,
  evaluateFreshness,
  initialSnapshot,
  isUsable,
  planIncrementalUpdate,
  unusableArtefacts,
  type ArtefactVersion,
  type ProjectMemorySnapshot,
} from "../src/lib/intelligence/memory-lifecycle";

const NOW = "2026-11-30T00:00:00.000Z";

function inventoryOf(files: { path: string; content: string }[]) {
  return buildProjectInventory({ projectId: "p", files });
}

function artefact(overrides: Partial<ArtefactVersion> = {}): ArtefactVersion {
  return {
    artefact: "inventory",
    sourceVersion: "v1",
    freshness: "CURRENT",
    sourcePaths: [],
    analysedAt: NOW,
    reason: null,
    ...overrides,
  };
}

test("an unchanged source with a matching version is CURRENT", () => {
  const inventory = inventoryOf([{ path: "a.ts", content: "x" }]);
  const result = evaluateFreshness({
    artefact: artefact({ sourceVersion: inventory.inventoryVersion }),
    currentInventory: inventory,
    currentHashes: new Map([["a.ts", "h1"]]),
    recordedHashes: new Map([["a.ts", "h1"]]),
  });
  assert.equal(result.freshness, "CURRENT");
  assert.equal(result.reason, null);
});

test("a changed inventory version is STALE", () => {
  const inventory = inventoryOf([{ path: "a.ts", content: "x" }]);
  const result = evaluateFreshness({
    artefact: artefact({ sourceVersion: "different" }),
    currentInventory: inventory,
    currentHashes: new Map(),
    recordedHashes: new Map(),
  });
  assert.equal(result.freshness, "STALE");
  assert.equal(result.reason, "inventory_version_changed");
});

test("a changed file hash is STALE even when the version matches", () => {
  // ⚠️ Belt and braces: the version is derived from hashes, but a caller could
  // supply a stale version. The hash check is the independent second opinion.
  const inventory = inventoryOf([{ path: "a.ts", content: "x" }]);
  const result = evaluateFreshness({
    artefact: artefact({ sourceVersion: inventory.inventoryVersion }),
    currentInventory: inventory,
    currentHashes: new Map([["a.ts", "h2"]]),
    recordedHashes: new Map([["a.ts", "h1"]]),
  });
  assert.equal(result.freshness, "STALE");
  assert.ok(result.reason?.startsWith("source_changed"));
});

test("a removed source file is STALE", () => {
  const inventory = inventoryOf([{ path: "a.ts", content: "x" }]);
  const result = evaluateFreshness({
    artefact: artefact({ sourceVersion: inventory.inventoryVersion }),
    currentInventory: inventory,
    currentHashes: new Map(),
    recordedHashes: new Map([["gone.ts", "h1"]]),
  });
  assert.equal(result.freshness, "STALE");
  assert.ok(result.reason?.startsWith("source_removed"));
});

test("no recorded version is UNKNOWN, not CURRENT", () => {
  // ⚠️ Absence of evidence is not evidence of freshness.
  const inventory = inventoryOf([{ path: "a.ts", content: "x" }]);
  const result = evaluateFreshness({
    artefact: artefact({ sourceVersion: "" }),
    currentInventory: inventory,
    currentHashes: new Map(),
    recordedHashes: new Map(),
  });
  assert.equal(result.freshness, "UNKNOWN");
  assert.equal(result.reason, "no_source_version_recorded");
});

test("an incomplete analysis is PARTIAL even when nothing changed", () => {
  // ⚠️ The source is current but the answer is not whole.
  const inventory = inventoryOf([{ path: "a.ts", content: "x" }]);
  const result = evaluateFreshness({
    artefact: artefact({ sourceVersion: inventory.inventoryVersion }),
    currentInventory: inventory,
    currentHashes: new Map(),
    recordedHashes: new Map(),
    incompletePaths: ["a.ts"],
  });
  assert.equal(result.freshness, "PARTIAL");
  assert.ok(result.reason?.startsWith("analysis_incomplete"));
});

test("CURRENT and PARTIAL are usable; STALE and SUPERSEDED are not", () => {
  assert.equal(isUsable("CURRENT"), true);
  assert.equal(isUsable("PARTIAL"), true);
  assert.equal(isUsable("STALE"), false);
  assert.equal(isUsable("SUPERSEDED"), false);
});

test("no source change means no work and everything is reused", () => {
  const files = [{ path: "a.ts", content: "x" }];
  const inventory = inventoryOf(files);
  const graph = buildDependencyGraph({ inventory, files });
  const previous = initialSnapshot({ inventory, analysedAt: NOW });

  const plan = planIncrementalUpdate({
    previous,
    previousInventory: inventory,
    nextInventory: inventory,
    graph,
  });

  assert.equal(plan.noWork, true);
  assert.deepEqual(plan.recompute, []);
  assert.ok(plan.reuse.length > 0);
});

test("a CSS change invalidates the design system but not the schema", () => {
  // ⚠️ This is the cost control: not everything is recomputed on any change.
  const before = [{ path: "src/app/globals.css", content: ":root{--a:#fff;}" }, { path: "src/a.ts", content: "x" }];
  const after = [{ path: "src/app/globals.css", content: ":root{--a:#000;}" }, { path: "src/a.ts", content: "x" }];

  const previousInventory = inventoryOf(before);
  const nextInventory = inventoryOf(after);
  const graph = buildDependencyGraph({ inventory: nextInventory, files: after });
  const previous = initialSnapshot({ inventory: previousInventory, analysedAt: NOW });

  const plan = planIncrementalUpdate({ previous, previousInventory, nextInventory, graph });

  assert.equal(plan.noWork, false);
  assert.ok(plan.recompute.includes("design_system"));
  assert.ok(plan.recompute.includes("inventory"));
  assert.ok(!plan.recompute.includes("schema_snapshot"), "a CSS change cannot invalidate the schema");
  assert.ok(plan.reuse.includes("schema_snapshot"));
});

test("a migration change invalidates the schema but not the design system", () => {
  const before = [
    { path: "supabase/migrations/01_a.sql", content: "create table public.a (id uuid);" },
    { path: "src/a.ts", content: "x" },
  ];
  const after = [
    { path: "supabase/migrations/01_a.sql", content: "create table public.a (id uuid, b text);" },
    { path: "src/a.ts", content: "x" },
  ];

  const previousInventory = inventoryOf(before);
  const nextInventory = inventoryOf(after);
  const graph = buildDependencyGraph({ inventory: nextInventory, files: after });
  const previous = initialSnapshot({ inventory: previousInventory, analysedAt: NOW });

  const plan = planIncrementalUpdate({ previous, previousInventory, nextInventory, graph });

  assert.ok(plan.recompute.includes("schema_snapshot"));
  assert.ok(!plan.recompute.includes("design_system"));
});

test("a changed file invalidates its dependents too", () => {
  const before = [
    { path: "src/a.ts", content: "export const a = 1;" },
    { path: "src/b.ts", content: 'import "./a";' },
  ];
  const after = [
    { path: "src/a.ts", content: "export const a = 2;" },
    { path: "src/b.ts", content: 'import "./a";' },
  ];

  const previousInventory = inventoryOf(before);
  const nextInventory = inventoryOf(after);
  const graph = buildDependencyGraph({ inventory: nextInventory, files: after });
  const previous = initialSnapshot({ inventory: previousInventory, analysedAt: NOW });

  const plan = planIncrementalUpdate({ previous, previousInventory, nextInventory, graph });

  assert.ok(plan.invalidated.includes("src/a.ts"));
  assert.ok(plan.invalidated.includes("src/b.ts"), "an importer of a changed file is invalidated");
});

test("a removed file is recorded in the plan", () => {
  const before = [{ path: "src/a.ts", content: "x" }, { path: "src/gone.ts", content: "y" }];
  const after = [{ path: "src/a.ts", content: "x" }];

  const previousInventory = inventoryOf(before);
  const nextInventory = inventoryOf(after);
  const graph = buildDependencyGraph({ inventory: nextInventory, files: after });
  const previous = initialSnapshot({ inventory: previousInventory, analysedAt: NOW });

  const plan = planIncrementalUpdate({ previous, previousInventory, nextInventory, graph });
  assert.deepEqual(plan.removed, ["src/gone.ts"]);
  assert.ok(plan.notes.some((note) => note.startsWith("removed_files")));
});

test("a failed update preserves the last known good snapshot", () => {
  // ⚠️ The decisive failure-path test.
  const inventory = inventoryOf([{ path: "a.ts", content: "x" }]);
  const previous = initialSnapshot({ inventory, analysedAt: NOW });
  const plan = planIncrementalUpdate({
    previous,
    previousInventory: inventory,
    nextInventory: inventoryOf([{ path: "a.ts", content: "y" }]),
    graph: buildDependencyGraph({ inventory, files: [{ path: "a.ts", content: "y" }] }),
  });

  const result = applyUpdate({
    previous,
    plan,
    nextInventory: inventory,
    recomputed: [],
    failed: true,
    analysedAt: NOW,
  });

  assert.equal(result.applied, false);
  assert.equal(result.snapshot.inventoryVersion, previous.inventoryVersion);
  assert.ok(result.notes.includes("update_failed_last_known_good_preserved"));
});

test("a partial recompute is recorded as PARTIAL, not as success", () => {
  const before = [{ path: "src/app/globals.css", content: ":root{--a:#fff;}" }];
  const after = [{ path: "src/app/globals.css", content: ":root{--a:#000;}" }];
  const previousInventory = inventoryOf(before);
  const nextInventory = inventoryOf(after);
  const previous = initialSnapshot({ inventory: previousInventory, analysedAt: NOW });

  const plan = planIncrementalUpdate({
    previous,
    previousInventory,
    nextInventory,
    graph: buildDependencyGraph({ inventory: nextInventory, files: after }),
  });

  // Recompute only the inventory, not the design system.
  const result = applyUpdate({
    previous,
    plan,
    nextInventory,
    recomputed: ["inventory"],
    analysedAt: NOW,
  });

  assert.equal(result.applied, true);
  assert.equal(result.snapshot.complete, false);
  const design = result.snapshot.artefacts.find((entry) => entry.artefact === "design_system");
  assert.equal(design?.freshness, "PARTIAL");
  assert.ok(result.notes.some((note) => note.startsWith("partial_recompute")));
});

test("a complete recompute marks artefacts CURRENT at the new version", () => {
  const before = [{ path: "src/app/globals.css", content: ":root{--a:#fff;}" }];
  const after = [{ path: "src/app/globals.css", content: ":root{--a:#000;}" }];
  const previousInventory = inventoryOf(before);
  const nextInventory = inventoryOf(after);
  const previous = initialSnapshot({ inventory: previousInventory, analysedAt: NOW });

  const plan = planIncrementalUpdate({
    previous,
    previousInventory,
    nextInventory,
    graph: buildDependencyGraph({ inventory: nextInventory, files: after }),
  });

  const result = applyUpdate({
    previous,
    plan,
    nextInventory,
    recomputed: plan.recompute,
    analysedAt: NOW,
  });

  assert.equal(result.snapshot.complete, true);
  const inventoryArtefact = result.snapshot.artefacts.find((entry) => entry.artefact === "inventory");
  assert.equal(inventoryArtefact?.sourceVersion, nextInventory.inventoryVersion);
  assert.equal(inventoryArtefact?.freshness, "CURRENT");
});

test("unusableArtefacts lists exactly the ones that must not be used", () => {
  const inventory = inventoryOf([{ path: "a.ts", content: "x" }]);
  const snapshot: ProjectMemorySnapshot = initialSnapshot({
    inventory,
    analysedAt: NOW,
    incompleteArtefacts: ["dependency_graph"],
  });
  const unusable = unusableArtefacts(snapshot);
  assert.ok(unusable.every((entry) => entry.freshness !== "CURRENT"));
  assert.ok(!unusable.some((entry) => entry.artefact === "inventory"));
});

test("the snapshot is version stamped", () => {
  const inventory = inventoryOf([{ path: "a.ts", content: "x" }]);
  const snapshot = initialSnapshot({ inventory, analysedAt: NOW });
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.inventoryVersion, inventory.inventoryVersion);
});
