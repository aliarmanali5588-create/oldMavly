import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  new URL("../supabase/migrations/65_generation_worker_schema_permissions.sql", import.meta.url),
  "utf8",
);
const workerClient = readFileSync(
  new URL("../src/lib/supabase/worker.ts", import.meta.url),
  "utf8",
);
const store = readFileSync(
  new URL("../src/lib/mavly/store.ts", import.meta.url),
  "utf8",
);
const workerMarkerMigration = readFileSync(
  new URL("../supabase/migrations/32_credit_reliability_hardening.sql", import.meta.url),
  "utf8",
);

test("schema marker execute is restricted to the service role", () => {
  assert.match(migration, /^begin;/i);
  assert.match(migration, /revoke all on function public\.generation_worker_schema_version\(\)\s+from public, anon, authenticated;/i);
  assert.match(migration, /grant execute on function public\.generation_worker_schema_version\(\)\s+to service_role;/i);
  assert.match(migration, /commit;\s*$/i);
  assert.doesNotMatch(migration, /grant\s+(all|execute)[^;]*\bto\s+(public|anon|authenticated)\b/i);
  assert.doesNotMatch(migration, /create or replace function|security definer/i);
});

test("worker schema preflight uses the service-role client and the public marker RPC", () => {
  assert.match(workerClient, /const SERVICE_ROLE_ENV = "SUPABASE_SERVICE_ROLE_KEY"/);
  assert.match(workerClient, /createSupabaseWorkerClient\(\): SupabaseClient \| null \{\s*return createServiceRoleClient\("generation-worker"\)/);
  assert.match(store, /supabase\.rpc\("generation_worker_schema_version"\)/);
  assert.match(
    workerMarkerMigration,
    /create or replace function public\.generation_worker_schema_version\(\)[\s\S]*?select 32;/,
  );
});
