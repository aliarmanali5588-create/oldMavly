import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const migration = readFileSync(
  join(process.cwd(), "supabase/migrations/60_railway_secret_sync.sql"),
  "utf8",
);
const service = readFileSync(
  join(process.cwd(), "src/lib/hosting/customer-hosting/secret-sync.ts"),
  "utf8",
);

test("Railway secret sync stores metadata only and binds status to a service", () => {
  assert.match(migration, /create table if not exists public\.project_railway_secret_sync/);
  assert.match(migration, /railway_service_id text/);
  assert.match(migration, /value_fingerprint text/);
  assert.doesNotMatch(migration, /^\s*(?:secret_value|value_ciphertext|secret_ciphertext)\s+/m);
  assert.match(migration, /p_sync_status = 'synced'[\s\S]*p_railway_service_id is null/);
});

test("only project owners may write Railway secret metadata", () => {
  assert.match(migration, /alter table public\.project_railway_secret_sync enable row level security/);
  assert.match(migration, /p\.user_id = v_user_id/);
  assert.match(migration, /revoke all on public\.project_railway_secret_sync from public, anon, authenticated/);
  assert.match(migration, /grant select \([\s\S]*\) on public\.project_railway_secret_sync to authenticated/);
  assert.match(migration, /grant execute on function public\.record_railway_secret_sync[\s\S]*to authenticated/);
  assert.match(migration, /p_error_code not in \([\s\S]*'provider_removal_unverified'/);
});

test("secret fingerprints are keyed and metadata contains only a bounded error code", () => {
  assert.match(service, /createHmac\("sha256", config\.config\.encryptionKey\)/);
  assert.doesNotMatch(service, /createHash\("sha256"\)/);
  assert.match(service, /mavly:railway-project-secret-sync:v1/);
});
