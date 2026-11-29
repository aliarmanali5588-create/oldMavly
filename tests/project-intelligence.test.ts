/**
 * Project intelligence integration: aggregation, per-agent retrieval, isolation.
 *
 * ⚠️ THE ISOLATION AND REUSE TESTS ARE THE POINT. Project A's memory must never
 * reach project B, and an unchanged project must not be re-derived.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { buildProjectIntelligence } from "../src/lib/intelligence/project-intelligence-builder";
import {
  buildProjectIntelligenceEntries,
  entriesForPaths,
  entriesForRole,
  ENTRY_PREFIXES,
  provenanceOf,
} from "../src/lib/intelligence/project-intelligence";
import { buildProjectContext, projectContextSummary } from "../src/lib/intelligence/project-intelligence-context";
import { initialSnapshot } from "../src/lib/intelligence/memory-lifecycle";
import { selectContextEntries } from "../src/lib/intelligence/context-manifest";

const NOW = "2026-11-30T00:00:00.000Z";

const PROJECT = [
  { path: "package.json", content: JSON.stringify({ dependencies: { next: "16", react: "19" } }) },
  { path: "src/app/globals.css", content: ":root { --primary: #2563eb; --space-4: 16px; --space-8: 32px; --space-12: 48px; }" },
  { path: "src/app/api/users/route.ts", content: "export async function GET() { const u = await getUser(); }" },
  { path: "src/app/api/users/[id]/route.ts", content: "export async function DELETE() {}" },
  { path: "src/components/Button.tsx", content: 'import { cn } from "@/lib/cn";' },
  { path: "src/lib/cn.ts", content: "export const cn = 1;" },
  { path: "supabase/migrations/01_users.sql", content: "create table public.users (id uuid primary key, email text not null);" },
  { path: ".env.local", content: "SECRET_KEY=do-not-leak-this-value" },
];

function build(projectId = "p1", analysedAt = NOW) {
  return buildProjectIntelligence({ projectId, files: PROJECT, analysedAt });
}

test("the builder composes every artefact", () => {
  const { intelligence } = build();
  assert.ok(intelligence.inventory.files.length > 0);
  assert.ok(intelligence.graph.edges.length > 0);
  assert.ok(intelligence.schema.tables.length > 0);
  assert.ok(intelligence.api.length > 0);
  assert.ok(intelligence.design.colors.length > 0);
  assert.equal(intelligence.schemaVersion, 1);
});

test("a secret value never reaches any context entry", () => {
  // ⚠️ The decisive leak test: the env value must appear in no entry at all.
  const { intelligence } = build();
  const entries = buildProjectIntelligenceEntries(intelligence, NOW);
  const serialized = JSON.stringify(entries);
  assert.ok(!serialized.includes("do-not-leak-this-value"));
  assert.ok(!serialized.includes("SECRET_KEY"));
});

test("entries are produced with stable, greppable keys", () => {
  const { intelligence } = build();
  const entries = buildProjectIntelligenceEntries(intelligence, NOW);
  const keys = entries.map((entry) => entry.key);
  assert.ok(keys.includes(ENTRY_PREFIXES.overview));
  assert.ok(keys.includes(ENTRY_PREFIXES.structure));
  assert.ok(keys.includes(ENTRY_PREFIXES.schema));
  assert.ok(keys.includes(ENTRY_PREFIXES.api));
  assert.ok(keys.includes(ENTRY_PREFIXES.design));
  assert.ok(keys.includes(ENTRY_PREFIXES.freshness));
});

test("every entry is scoped to its project", () => {
  const { intelligence } = build();
  for (const entry of buildProjectIntelligenceEntries(intelligence, NOW)) {
    assert.equal(entry.projectId, "p1");
  }
});

test("the schema entry states that deployment is not verified", () => {
  // ⚠️ A reader must not mistake a declared table for a deployed one.
  const { intelligence } = build();
  const schemaEntry = buildProjectIntelligenceEntries(intelligence, NOW).find(
    (entry) => entry.key === ENTRY_PREFIXES.schema,
  );
  assert.ok(schemaEntry?.summary.includes("NOT verified"));
});

test("the API entry states it is implementation-derived", () => {
  const { intelligence } = build();
  const apiEntry = buildProjectIntelligenceEntries(intelligence, NOW).find(
    (entry) => entry.key === ENTRY_PREFIXES.api,
  );
  assert.ok(apiEntry?.summary.includes("implementation"));
});

test("each role receives a different, relevant subset", () => {
  const { intelligence } = build();
  const entries = buildProjectIntelligenceEntries(intelligence, NOW);

  const planner = entriesForRole(entries, "planner").map((entry) => entry.key);
  const architect = entriesForRole(entries, "architect").map((entry) => entry.key);
  const coder = entriesForRole(entries, "coder").map((entry) => entry.key);
  const tester = entriesForRole(entries, "tester").map((entry) => entry.key);

  // The Architect needs the schema; the Planner does not.
  assert.ok(architect.includes(ENTRY_PREFIXES.schema));
  assert.ok(!planner.includes(ENTRY_PREFIXES.schema));

  // The Coder needs the design system; the Tester does not.
  assert.ok(coder.includes(ENTRY_PREFIXES.design));
  assert.ok(!tester.includes(ENTRY_PREFIXES.design));

  // Not every role gets everything.
  assert.ok(planner.length < entries.length);
});

test("a stale entry is never handed to a role", () => {
  const { intelligence } = build();
  const entries = buildProjectIntelligenceEntries(intelligence, NOW).map((entry) =>
    entry.key === ENTRY_PREFIXES.api ? { ...entry, verification: "stale" as const } : entry,
  );
  for (const role of ["planner", "architect", "coder", "reviewer", "tester"] as const) {
    const roleEntries = entriesForRole(entries, role);
    assert.ok(!roleEntries.some((entry) => entry.verification === "stale"), `${role} received a stale entry`);
  }
});

test("targeted retrieval names the affected files and their importers", () => {
  const { intelligence } = build();
  const entries = entriesForPaths(intelligence, ["src/lib/cn.ts"], NOW);
  assert.ok(entries.length > 0);
  assert.ok(entries[0]?.key.startsWith(ENTRY_PREFIXES.dependency));
  assert.ok(entries[0]?.summary.includes("src/lib/cn.ts"));
  assert.ok(entries[0]?.summary.includes("src/components/Button.tsx"), "the importer must be named");
});

test("provenance answers where a fact came from", () => {
  const { intelligence } = build();
  const provenance = provenanceOf(intelligence, ENTRY_PREFIXES.schema);
  assert.ok(provenance);
  assert.equal(provenance?.freshness, "CURRENT");
  assert.equal(provenance?.sourceRevision, intelligence.inventory.inventoryVersion);
});

test("an unchanged project reuses the previous snapshot", () => {
  // ⚠️ The cost control: no re-derivation when the source is identical.
  const first = build();
  const second = buildProjectIntelligence({
    projectId: "p1",
    files: PROJECT,
    previous: first.intelligence.memory,
    previousInventory: first.intelligence.inventory,
    analysedAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(second.reused, true);
  assert.ok(second.notes.includes("previous_snapshot_reused"));
  // The reused snapshot keeps its original timestamp: unchanged memory must not
  // look freshly verified.
  assert.equal(second.intelligence.memory.artefacts[0]?.analysedAt, NOW);
});

test("a changed project does not reuse the previous snapshot", () => {
  const first = build();
  const changed = [...PROJECT, { path: "src/lib/new.ts", content: "export const n = 1;" }];
  const second = buildProjectIntelligence({
    projectId: "p1",
    files: changed,
    previous: first.intelligence.memory,
    previousInventory: first.intelligence.inventory,
    analysedAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(second.reused, false);
  assert.notEqual(
    second.intelligence.inventory.inventoryVersion,
    first.intelligence.inventory.inventoryVersion,
  );
});

test("a previous snapshot with a mismatched version is ignored", () => {
  // ⚠️ A caller's stale snapshot must not survive a real change.
  const first = build();
  const changed = [...PROJECT, { path: "src/lib/new.ts", content: "export const n = 1;" }];
  const stale = initialSnapshot({ inventory: first.intelligence.inventory, analysedAt: NOW });
  const second = buildProjectIntelligence({
    projectId: "p1",
    files: changed,
    previous: stale,
    previousInventory: first.intelligence.inventory,
    analysedAt: "2026-12-01T00:00:00.000Z",
  });
  assert.equal(second.reused, false);
});

test("project A context never appears in project B", () => {
  // ⚠️ The tenant isolation test.
  const a = build("project-a");
  const b = build("project-b");

  const aEntries = buildProjectIntelligenceEntries(a.intelligence, NOW);
  const bEntries = buildProjectIntelligenceEntries(b.intelligence, NOW);

  assert.ok(aEntries.every((entry) => entry.projectId === "project-a"));
  assert.ok(bEntries.every((entry) => entry.projectId === "project-b"));

  // The existing selector rejects a cross-project entry.
  const selection = selectContextEntries([...aEntries, ...bEntries], {
    projectId: "project-a",
    terms: [],
  });
  assert.ok(selection.selected.every((entry) => entry.projectId === "project-a"));
  assert.ok(selection.crossProjectRejected > 0);
});

test("the context builder merges existing entries instead of replacing them", () => {
  const existing = [
    {
      version: 1 as const,
      layer: "history" as const,
      key: "decision/accepted/1",
      summary: "We chose server components for the dashboard.",
      refs: [],
      projectId: "p1",
      sourceRevision: null,
      updatedAt: NOW,
      verification: "derived" as const,
    },
  ];

  const result = buildProjectContext({
    projectId: "p1",
    files: PROJECT,
    role: "architect",
    terms: ["dashboard"],
    existing,
    analysedAt: NOW,
  });

  assert.ok(result.block.length > 0);
  // The durable decision must survive into the selection.
  assert.ok(result.block.includes("server components"));
});

test("the context builder produces a subordinate, non-empty block", () => {
  const result = buildProjectContext({
    projectId: "p1",
    files: PROJECT,
    role: "coder",
    terms: ["button"],
    analysedAt: NOW,
  });
  assert.ok(result.block.includes("NOT the source of truth"));
  assert.ok(result.block.includes("the file wins"));
});

test("the context summary contains no file content", () => {
  const result = buildProjectContext({
    projectId: "p1",
    files: PROJECT,
    role: "planner",
    terms: [],
    analysedAt: NOW,
  });
  const summary = projectContextSummary(result);
  assert.ok(summary.includes("inventory="));
  assert.ok(summary.includes("freshness="));
  assert.ok(!summary.includes("do-not-leak-this-value"));
  assert.ok(!summary.includes("--primary"));
});

test("an empty project yields no schema or API entries rather than empty ones", () => {
  const { intelligence } = buildProjectIntelligence({
    projectId: "empty",
    files: [{ path: "src/a.ts", content: "export const a = 1;" }],
    analysedAt: NOW,
  });
  const keys = buildProjectIntelligenceEntries(intelligence, NOW).map((entry) => entry.key);
  assert.ok(!keys.includes(ENTRY_PREFIXES.schema));
  assert.ok(!keys.includes(ENTRY_PREFIXES.api));
  assert.ok(keys.includes(ENTRY_PREFIXES.overview));
});
