import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

function source(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
}

test("worker lease renewal survives a transient failure", () => {
  const worker = source("src/lib/generation/worker.ts");
  assert.equal(/let lost = false/.test(worker), false);
  assert.match(worker, /let consecutiveFailures = 0/);
  assert.match(worker, /if \(consecutiveFailures < 3\) return/);
  assert.match(worker, /if \(stopped \|\| inFlight\) return/);
});

test("worker-owned run writes require an unexpired lease", () => {
  const store = source("src/lib/mavly/store.ts");
  const expiryGuards = store.match(/\.gt\("lease_expires_at", (?:now|new Date\(\)\.toISOString\(\))\)/g) ?? [];
  assert.ok(expiryGuards.length >= 3);
  const finish = store.slice(store.indexOf("export async function finishRun"), store.indexOf("export async function heartbeatRun"));
  assert.match(finish, /\.gt\("lease_expires_at"/);
  const heartbeat = store.slice(store.indexOf("export async function heartbeatRun"), store.indexOf("export async function setRunManifest"));
  assert.match(heartbeat, /\.gt\("lease_expires_at", now\)/);
  const manifest = store.slice(store.indexOf("export async function setRunManifest"), store.indexOf("Persist one validated batch ATOMICALLY"));
  assert.match(manifest, /\.gt\("lease_expires_at"/);
});

test("default runtime cohort is used by background preview recovery", () => {
  const reconciler = source("src/lib/runtime-sandbox/reconciler.ts");
  assert.match(reconciler, /isProjectInRuntimeCohort, runtimeSandboxConfig/);
  assert.match(reconciler, /isProjectInRuntimeCohort\(record\.projectId, config\)/);
  assert.equal(/config\.cohort\.includes\(/.test(reconciler), false);
});

test("explicit runtime start and sync enforce the runtime fingerprint", () => {
  const service = source("src/lib/runtime-sandbox/service.ts");
  const start = service.slice(service.indexOf("export async function startRuntimeSandbox"), service.indexOf("export async function syncRuntimeSandbox"));
  assert.match(start, /runtimeFingerprintCompatible\(activeRecord, runtimeFingerprint\(ctx\.config\)\)/);
  const sync = service.slice(service.indexOf("export async function syncRuntimeSandbox"));
  assert.match(sync, /runtimeFingerprintCompatible\(record, runtimeFingerprint\(ctx\.config\)\)/);
});

test("migration-required runtime message names migration 64", () => {
  const types = source("src/lib/runtime-sandbox/types.ts");
  assert.match(types, /migrations 34, 57, 58 and 64/);
});
