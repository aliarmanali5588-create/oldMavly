import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  DEPLOYMENT_SURFACE_SCHEMA_VERSION,
  summarizeUsage,
  type DeploymentUsageRow,
} from "../src/lib/deployment/deployment-store";

const ROOT = join(import.meta.dirname, "..");
const MIGRATION = readFileSync(
  join(ROOT, "supabase/migrations/77_deployment_surface.sql"),
  "utf8",
);

/** Strip `--` line comments so structural assertions cannot match prose. */
const CODE = MIGRATION.split("\n")
  .map((line) => {
    const index = line.indexOf("--");
    return index === -1 ? line : line.slice(0, index);
  })
  .join("\n");

// ── The migration must not disturb the live publish path ────────────────────

test("migration 77 never redefines the live publish RPCs", () => {
  /**
   * ⚠️ THE CENTRAL SAFETY PROPERTY OF THIS MIGRATION.
   *
   * `begin_hosting_attempt` relies on `on conflict (project_id, source_commit_sha)`
   * matching the exact unique index from migration 72. Redefining it, or replacing
   * that index, without changing both together would break every publish. This
   * migration is additive, so it must touch neither.
   */
  for (const fn of [
    "begin_hosting_attempt",
    "advance_hosting_attempt",
    "apply_hosting_attempt_result",
    "reopen_hosting_attempt",
    "record_hosting_attempt_resources",
    "claim_hosting_attempts",
    "release_hosting_attempt",
  ]) {
    assert.equal(
      CODE.includes(`create or replace function public.${fn}`),
      false,
      `migration 77 must not redefine ${fn}`,
    );
  }
});

test("migration 77 never drops or replaces the attempt unique index", () => {
  assert.equal(CODE.includes("drop index"), false);
  assert.equal(
    CODE.includes("hosting_deployment_attempts_commit_idx"),
    false,
    "the commit unique index belongs to migration 72 and must not be touched",
  );
});

test("migration 77 never deletes data", () => {
  assert.equal(/\bdelete\s+from\b/i.test(CODE), false);
  assert.equal(/\btruncate\b/i.test(CODE), false);
  assert.equal(/\bdrop\s+table\b/i.test(CODE), false);
  assert.equal(/\bdrop\s+column\b/i.test(CODE), false);
});

// ── Additive shape ──────────────────────────────────────────────────────────

test("every new column is nullable or defaulted, so existing rows survive", () => {
  const added = [...CODE.matchAll(/add column if not exists (\w+) ([^;]+);/g)];
  assert.ok(added.length >= 3, "expected the three attempt columns");
  for (const [, name, definition] of added) {
    const safe =
      /not null default/i.test(definition) || /^\s*(text|jsonb|integer|bigint)\s*;?$/i.test(definition);
    assert.equal(safe, true, `column ${name} must be nullable or defaulted: ${definition.trim()}`);
  }
});

test("the trigger column is named deploy_trigger, not the reserved word", () => {
  // `trigger` is reserved in SQL and would be a syntax error.
  assert.equal(CODE.includes("add column if not exists deploy_trigger"), true);
  assert.equal(/add column if not exists trigger\b/.test(CODE), false);
});

test("existing rows are labelled production, which is what they were", () => {
  assert.match(CODE, /add column if not exists environment text not null default 'production'/);
  assert.match(CODE, /add column if not exists deploy_trigger text not null default 'publish'/);
});

test("the trigger constraint admits exactly the four real triggers", () => {
  const match = CODE.match(
    /hosting_deployment_attempts_trigger_check\s+check \(deploy_trigger in \(([^)]+)\)\)/,
  );
  assert.notEqual(match, null);
  const values = (match?.[1] ?? "").split(",").map((value) => value.trim().replace(/'/g, ""));
  assert.deepEqual(values.sort(), ["publish", "redeploy", "restart", "rollback"]);
});

test("the environment constraint matches the application's closed list", () => {
  const match = CODE.match(
    /hosting_deployment_attempts_environment_check\s+check \(environment in \(([^)]+)\)\)/,
  );
  assert.notEqual(match, null);
  const values = (match?.[1] ?? "").split(",").map((value) => value.trim().replace(/'/g, ""));
  assert.deepEqual(values.sort(), ["preview", "production", "staging"]);
});

// ── Security posture ────────────────────────────────────────────────────────

test("every new table has row level security enabled", () => {
  const tables = [...CODE.matchAll(/create table if not exists public\.(\w+)/g)].map(
    (match) => match[1],
  );
  assert.ok(tables.length >= 3);
  for (const table of tables) {
    assert.equal(
      CODE.includes(`alter table public.${table} enable row level security`),
      true,
      `${table} must have RLS enabled`,
    );
  }
});

test("the authenticated role gets SELECT and nothing else on every new table", () => {
  const tables = [...CODE.matchAll(/create table if not exists public\.(\w+)/g)].map(
    (match) => match[1],
  );
  for (const table of tables) {
    assert.equal(
      CODE.includes(`grant select on public.${table} to authenticated`),
      true,
      `${table} must grant select to authenticated`,
    );
    // No write grant to a browser-reachable role, anywhere.
    assert.equal(
      new RegExp(`grant (insert|update|delete|all)[^;]*on public\\.${table}[^;]*to (authenticated|anon)`).test(
        CODE,
      ),
      false,
      `${table} must not grant writes to authenticated or anon`,
    );
  }
});

test("every write RPC is revoked from public, anon and authenticated", () => {
  const functions = [...CODE.matchAll(/create or replace function public\.(\w+)\(/g)].map(
    (match) => match[1],
  );
  assert.ok(functions.length >= 4);
  for (const fn of functions) {
    const revoke = CODE.match(
      new RegExp(`revoke all on function public\\.${fn}\\([^)]*\\)\\s*\\n?\\s*from public, anon, authenticated`),
    );
    assert.notEqual(revoke, null, `${fn} must be revoked from public, anon and authenticated`);
    const grant = CODE.match(
      new RegExp(`grant execute on function public\\.${fn}\\([^)]*\\)\\s*\\n?\\s*to service_role`),
    );
    assert.notEqual(grant, null, `${fn} must be granted to service_role only`);
  }
});

test("every owner policy is scoped to the caller's own project", () => {
  const policies = [...CODE.matchAll(/create policy (\w+)[\s\S]*?using \(([\s\S]*?)\)\);/g)];
  assert.ok(policies.length >= 3);
  for (const [, name, using] of policies) {
    assert.match(using, /auth\.uid\(\)/, `${name} must check the caller's identity`);
    assert.match(using, /p\.user_id/, `${name} must compare against the project owner`);
  }
});

// ── The honest gaps are documented, not hidden ──────────────────────────────

test("the migration states the same-commit-two-environments limitation", () => {
  /**
   * The unique key is (project_id, source_commit_sha), so one commit cannot be
   * deployed to two environments at once. That is a real limitation of this
   * additive migration, and it is documented in the file rather than discovered
   * later by a user whose preview was refused.
   */
  assert.match(MIGRATION, /SAME commit cannot be deployed to two environments/);
  assert.match(MIGRATION, /forward-only change/);
});

test("the migration states that provider logs are not stored", () => {
  assert.match(MIGRATION, /NOT A LOG DUMP/);
});

test("the usage table has no cost column, because the provider reports none", () => {
  const usageTable = CODE.match(
    /create table if not exists public\.hosting_deployment_usage \(([\s\S]*?)\n\);/,
  );
  assert.notEqual(usageTable, null);
  assert.equal(
    /cost/i.test(usageTable?.[1] ?? ""),
    false,
    "a cost column would imply a number the provider never reports",
  );
});

// ── Marker ──────────────────────────────────────────────────────────────────

test("the schema marker advances to 77 without lowering an existing version", () => {
  assert.match(CODE, /values \(true, 77\)/);
  assert.match(CODE, /greatest\(public\.hosting_schema_state\.version, excluded\.version\)/);
  assert.equal(DEPLOYMENT_SURFACE_SCHEMA_VERSION, 77);
});

test("the marker cannot break the live publish path, which gates on 76", () => {
  // Every existing gate tests `>= 76`, so 77 satisfies them.
  assert.ok(DEPLOYMENT_SURFACE_SCHEMA_VERSION >= 76);
});

// ── Structure ───────────────────────────────────────────────────────────────

test("dollar quotes are balanced", () => {
  const count = (CODE.match(/\$\$/g) ?? []).length;
  assert.equal(count % 2, 0, "an unbalanced $$ would swallow the rest of the file");
});

test("every function body is terminated", () => {
  const opens = (CODE.match(/as \$\$/g) ?? []).length;
  const closes = (CODE.match(/^\$\$;/gm) ?? []).length;
  assert.equal(opens, closes, "each `as $$` needs a matching `$$;`");
});

// ── Usage summary ───────────────────────────────────────────────────────────

const USAGE_ROWS: DeploymentUsageRow[] = [
  {
    usageDate: "2026-11-30",
    environment: "production",
    deploymentsStarted: 3,
    deploymentsSucceeded: 2,
    deploymentsFailed: 1,
    rollbacks: 1,
    redeploys: 0,
    totalBuildMs: 120_000,
  },
  {
    usageDate: "2026-11-29",
    environment: "production",
    deploymentsStarted: 2,
    deploymentsSucceeded: 2,
    deploymentsFailed: 0,
    rollbacks: 0,
    redeploys: 1,
    totalBuildMs: 90_000,
  },
];

test("usage totals are summed across the window", () => {
  const summary = summarizeUsage(USAGE_ROWS);
  assert.equal(summary.deploymentsStarted, 5);
  assert.equal(summary.deploymentsSucceeded, 4);
  assert.equal(summary.deploymentsFailed, 1);
  assert.equal(summary.rollbacks, 1);
  assert.equal(summary.redeploys, 1);
  assert.equal(summary.totalBuildMs, 210_000);
});

test("usage never reports a cost the provider does not supply", () => {
  const summary = summarizeUsage(USAGE_ROWS);
  assert.equal(summary.costUsd, null);
  assert.notEqual(summary.costUsd, 0);
  assert.match(summary.costNote, /does not report per-deployment cost/i);
});

test("an empty window sums to zero counts and still no cost", () => {
  const summary = summarizeUsage([]);
  assert.equal(summary.deploymentsStarted, 0);
  assert.equal(summary.costUsd, null);
});
