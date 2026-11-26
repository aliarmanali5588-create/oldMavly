import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/**
 * ═══ PROJECT ATTACHMENTS — SQL AND AUTHORIZATION CONTRACTS ══════════════════
 *
 * Static contracts only. No SQL is applied and no Supabase client is called.
 * These tests pin the migration-73 defects that migration 74 fixes: cross-project
 * relationships, ambiguous ordering, direct owner INSERTs, and Storage paths
 * that were not tied to an authoritative metadata row.
 */

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const hardening = source("../supabase/migrations/74_project_attachments_hardening.sql");
const base = source("../supabase/migrations/73_project_attachments.sql");
const store = source("../src/lib/mavly/attachments.ts");

test("migration 74 requires migration 73 and adds same-project composite keys", () => {
  assert.match(hardening, /raise exception 'MIGRATION_73_REQUIRED'/);
  assert.match(hardening, /create unique index if not exists project_attachments_project_id_id_idx/);
  assert.match(hardening, /create unique index if not exists project_runs_project_id_id_idx/);
  assert.match(hardening, /create unique index if not exists project_run_attachments_run_ordinal_idx/);
  assert.match(hardening, /project_run_attachments_same_project_run_fk/);
  assert.match(hardening, /foreign key \(project_id, run_id\) references public\.project_runs \(project_id, id\)/);
  assert.match(hardening, /project_run_attachments_same_project_attachment_fk/);
  assert.match(hardening, /foreign key \(project_id, attachment_id\) references public\.project_attachments \(project_id, id\)/);
});

test("direct owner INSERT paths are removed in favor of owner-checked RPCs", () => {
  assert.match(base, /create policy "project_attachments_insert_own"/);
  assert.doesNotMatch(hardening, /create policy "project_attachments_insert_own"/);
  assert.doesNotMatch(hardening, /create policy "project_run_attachments_insert_own"/);
  assert.match(hardening, /drop policy if exists "project_attachments_insert_own"/);
  assert.match(hardening, /drop policy if exists "project_run_attachments_insert_own"/);
  assert.match(hardening, /revoke insert, update on public\.project_attachments from authenticated;/);
  assert.match(hardening, /revoke insert, update, delete on public\.project_run_attachments from authenticated;/);
  assert.match(hardening, /create or replace function public\.register_project_attachment\(/);
  assert.match(hardening, /create or replace function public\.bind_project_run_attachments\(/);
  assert.match(hardening, /revoke all on function public\.register_project_attachment[^;]+from public, anon;/);
  assert.match(hardening, /grant execute on function public\.bind_project_run_attachments[^;]+to authenticated, service_role;/);
});

test("trusted RPCs validate project, run and attachment relationships even for service_role", () => {
  assert.match(hardening, /if coalesce\(auth\.role\(\), ''\) = 'service_role' then\s+return true;/);
  assert.match(hardening, /raise exception 'PROJECT_RUN_FORBIDDEN' using errcode = '42501'/);
  assert.match(hardening, /raise exception 'ATTACHMENT_FORBIDDEN' using errcode = '42501'/);
  assert.match(hardening, /raise exception 'RUN_ATTACHMENT_BIND_CONFLICT' using errcode = '23505'/);
  assert.match(hardening, /r\.project_id = p_project_id/);
  assert.match(hardening, /a\.project_id = p_project_id/);
  assert.match(hardening, /cardinality\(p_attachment_ids\) > 20/);
  assert.match(hardening, /count\(distinct u\.id\)/);
});

test("metadata and Storage paths are bound to the owning project and exact row", () => {
  assert.match(hardening, /project_attachments_server_derived_path/);
  assert.match(hardening, /split_part\(storage_path, '\/', 1\) = project_id/);
  assert.match(hardening, /meta\.object_path = name/);
  assert.match(hardening, /meta\.owner_project_id = \(storage\.foldername\(name\)\)\[1\]/);
  assert.match(hardening, /\~ '\^\[0-9a-f\]\{8\}/);
  assert.match(hardening, /not exists \(\s+select 1 from public\.project_run_attachments b\s+where b\.attachment_id = (?:a|project_attachments)\.id/);
  assert.match(hardening, /b\.attachment_id = meta\.attachment_row_id/);
});

test("the server writes attachment metadata and run bindings only through RPCs", () => {
  assert.match(store, /client\.rpc\("register_project_attachment", \{/);
  assert.match(store, /client\.rpc\("bind_project_run_attachments", \{/);
  assert.doesNotMatch(store, /\.from\("project_attachments"\)\s*\.insert\(/);
  assert.doesNotMatch(store, /\.from\("project_run_attachments"\)\s*\.upsert\(/);

  // With exact-row Storage delete policies, metadata is written before bytes
  // and removed only after the object, so failures cannot orphan either side.
  assert.ok(
    store.indexOf('client.rpc("register_project_attachment"') <
      store.indexOf(".upload(storagePath"),
  );
  const signedFailure = store.slice(store.indexOf("const signed = await client.storage"));
  assert.ok(
    signedFailure.indexOf(".remove([storagePath])") <
      signedFailure.indexOf('.from("project_attachments").delete()'),
  );
});
