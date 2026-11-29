/**
 * Contract intelligence: schema provenance, API derivation, conflict detection.
 *
 * ⚠️ THE DECISIVE TESTS HERE ARE THE PROVENANCE ONES. A migration file existing in
 * the repository must never be reported as a deployed table. `AGENTS.md` records
 * exactly this mistake for migration 86.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { buildProjectInventory } from "../src/lib/intelligence/project-inventory";
import {
  buildApiContracts,
  buildSchemaSnapshot,
  conflictingContracts,
  routePathFromFile,
  tableByName,
} from "../src/lib/intelligence/contract-intelligence";

function schemaOf(files: { path: string; content: string }[]) {
  const inventory = buildProjectInventory({ projectId: "p", files });
  return buildSchemaSnapshot({ inventory, files });
}

function apiOf(files: { path: string; content: string }[]) {
  const inventory = buildProjectInventory({ projectId: "p", files });
  return buildApiContracts({ inventory, files });
}

const MIGRATION = `
create table if not exists public.projects (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 200),
  created_at timestamptz not null default now()
);

create policy "projects_owner_select" on public.projects for select using (auth.uid() = user_id);

create or replace function public.claim_project(p_id uuid)
returns boolean
language plpgsql
security definer
as $$ begin return true; end $$;
`;

test("a declared table is parsed with its columns", () => {
  const snapshot = schemaOf([{ path: "supabase/migrations/01_projects.sql", content: MIGRATION }]);
  const table = tableByName(snapshot, "projects");
  assert.ok(table);
  assert.deepEqual(
    table.columns.map((column) => column.name),
    ["id", "user_id", "name", "created_at"],
  );
  assert.equal(table.columns.find((column) => column.name === "id")?.primaryKey, true);
  assert.equal(table.columns.find((column) => column.name === "name")?.nullable, false);
});

test("a migration file never yields a verified deployment status", () => {
  // ⚠️ THE CENTRAL ASSERTION OF THIS MODULE.
  const snapshot = schemaOf([{ path: "supabase/migrations/01_projects.sql", content: MIGRATION }]);
  assert.equal(snapshot.deploymentStatus, "not_verified");
  for (const table of snapshot.tables) {
    assert.equal(table.deploymentStatus, "not_verified");
    assert.equal(table.provenance, "repository_file");
  }
  assert.ok(snapshot.notes.includes("schema_deployment_status=not_verified"));
});

test("a column check constraint does not truncate the column list", () => {
  // ⚠️ A naive "read until the first close paren" breaks on `check (x in (...))`.
  const snapshot = schemaOf([
    {
      path: "supabase/migrations/02_x.sql",
      content: `create table public.t (
        id uuid primary key,
        status text not null check (status in ('a','b','c')),
        tail text
      );`,
    },
  ]);
  const table = tableByName(snapshot, "t");
  assert.deepEqual(table?.columns.map((column) => column.name), ["id", "status", "tail"]);
});

test("inline and table-level foreign keys are both captured", () => {
  const snapshot = schemaOf([
    {
      path: "supabase/migrations/03_x.sql",
      content: `create table public.child (
        id uuid primary key,
        parent_id uuid references public.parent (id),
        other_id uuid,
        constraint fk_other foreign key (other_id) references public.other (id)
      );`,
    },
  ]);
  const table = tableByName(snapshot, "child");
  assert.ok(table?.foreignKeys.some((fk) => fk.startsWith("parent_id")));
  assert.ok(table?.foreignKeys.some((fk) => fk.startsWith("other_id")));
});

test("policies and security-definer functions are recorded", () => {
  const snapshot = schemaOf([{ path: "supabase/migrations/01_projects.sql", content: MIGRATION }]);
  assert.ok(snapshot.policies.some((policy) => policy.table === "projects" && policy.command === "select"));
  const fn = snapshot.functions.find((entry) => entry.name === "claim_project");
  assert.equal(fn?.securityDefiner, true);
});

test("a table with no policy is reported as a risk note", () => {
  const snapshot = schemaOf([
    {
      path: "supabase/migrations/04_x.sql",
      content: "create table public.unprotected (id uuid primary key);",
    },
  ]);
  assert.ok(snapshot.notes.includes("table_without_policy=unprotected"));
});

test("a later migration replaces an earlier definition of the same table", () => {
  // ⚠️ Mirrors what applying them in filename order would do.
  const snapshot = schemaOf([
    { path: "supabase/migrations/01_a.sql", content: "create table public.t (old_col text);" },
    { path: "supabase/migrations/02_b.sql", content: "create table public.t (new_col text);" },
  ]);
  const table = tableByName(snapshot, "t");
  assert.deepEqual(table?.columns.map((column) => column.name), ["new_col"]);
});

test("a project with no migrations says so", () => {
  const snapshot = schemaOf([{ path: "src/a.ts", content: "x" }]);
  assert.deepEqual(snapshot.tables, []);
  assert.ok(snapshot.notes.includes("no_migration_files"));
});

test("a route file yields its URL path", () => {
  assert.equal(routePathFromFile("src/app/api/projects/route.ts"), "/api/projects");
  assert.equal(routePathFromFile("src/app/settings/page.tsx"), null, "a page is not an API route");
  assert.equal(routePathFromFile("src/app/api/users/[id]/route.ts"), "/api/users/[id]");
});

test("route groups and private folders are dropped from the URL", () => {
  // ⚠️ `(app)` is organisational; `_lib` is excluded by Next itself.
  assert.equal(routePathFromFile("src/app/(app)/api/x/route.ts"), "/api/x");
  assert.equal(routePathFromFile("src/app/_lib/api/x/route.ts"), "/api/x");
});

test("exported HTTP methods are detected", () => {
  const contracts = apiOf([
    {
      path: "src/app/api/things/route.ts",
      content: "export async function GET() { return new Response(); }\nexport async function POST() { return new Response(); }",
    },
  ]);
  const contract = contracts[0];
  assert.deepEqual(contract?.methods, ["GET", "POST"]);
});

test("an auth reference marks the contract as requiring auth", () => {
  const withAuth = apiOf([
    {
      path: "src/app/api/a/route.ts",
      content: "export async function GET() { const user = await getUser(); }",
    },
  ]);
  assert.equal(withAuth[0]?.requiresAuth, true);

  const without = apiOf([
    { path: "src/app/api/b/route.ts", content: "export async function GET() { return 1; }" },
  ]);
  assert.equal(without[0]?.requiresAuth, false);
});

test("an API contract is implementation-derived, never documented", () => {
  const contracts = apiOf([
    { path: "src/app/api/x/route.ts", content: "export async function GET() {}" },
  ]);
  assert.equal(contracts[0]?.contractKind, "implementation_derived");
  assert.equal(contracts[0]?.provenance, "repository_file");
});

test("two files claiming the same method and path are a conflict", () => {
  // ⚠️ Only one handler can serve the request; the other is dead code.
  const contracts = apiOf([
    { path: "src/app/api/x/route.ts", content: "export async function GET() {}" },
    { path: "src/pages/api/x.ts", content: "export async function GET() {}" },
  ]);
  const conflicts = conflictingContracts(contracts);
  assert.ok(conflicts.length > 0, "a duplicate GET /api/x must be reported");
  assert.equal(conflicts[0]?.path, "/api/x");
  assert.equal(conflicts[0]?.sources.length, 2);
});

test("distinct paths are not a conflict", () => {
  const contracts = apiOf([
    { path: "src/app/api/x/route.ts", content: "export async function GET() {}" },
    { path: "src/app/api/y/route.ts", content: "export async function GET() {}" },
  ]);
  assert.deepEqual(conflictingContracts(contracts), []);
});

test("a route with no exported method is noted rather than assumed", () => {
  const contracts = apiOf([
    { path: "src/app/api/x/route.ts", content: "const helper = 1;" },
  ]);
  assert.deepEqual(contracts[0]?.methods, []);
  assert.ok(contracts[0]?.notes.includes("no_exported_method_detected"));
});
