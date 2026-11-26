import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  isSelfHostedWorkerExecution,
  parseWorkerConfig,
  WORKER_CLAIM_SECRET_ENV,
} from "../src/lib/generation/worker-config";
import { readHostingConfiguration } from "../workers/hosting-poller.mjs";

/**
 * ═══ RAILWAY-ONLY HOSTING WORKER PROOF ═══════════════════════════════════════
 *
 * Static and pure contracts only. Nothing here applies SQL, claims a queue row,
 * calls Supabase, Railway, Cloudflare or a loopback route, or logs a secret. The
 * tests pin the proof/identity/lease boundary that keeps hosting claims on the
 * same Railway-only execution host as generation claims.
 */

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

const migration = source("../supabase/migrations/72_customer_hosting_lifecycle.sql");
const generationMigration = source(
  "../supabase/migrations/71_railway_worker_identity_and_aws_retirement.sql",
);
const claimHardening = source("../supabase/migrations/75_worker_claim_constant_time.sql");
const store = source("../src/lib/hosting/customer-hosting/store.ts");
const service = source("../src/lib/hosting/customer-hosting/service.ts");
const deploymentStore = source("../src/lib/deployments/store.ts");
const route = source("../src/app/api/internal/hosting-reconciler/tick/route.ts");
const reconciler = source("../src/lib/hosting/customer-hosting/reconciler.ts");
const cleanup = source("../src/lib/hosting/customer-hosting/cleanup.ts");
const poller = source("../workers/hosting-poller.mjs");
const supervisor = source("../workers/supervisor.mjs");
const dockerfile = source("../workers/Dockerfile");

function railwayEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: "production",
    SUPABASE_SERVICE_ROLE_KEY: "service-role",
    NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
    MAVLY_GENERATION_WORKER_EXECUTION: "runtime",
    RAILWAY_PROJECT_ID: "project",
    RAILWAY_ENVIRONMENT_ID: "environment",
    RAILWAY_SERVICE_ID: "service",
    RAILWAY_DEPLOYMENT_ID: "deployment",
    [WORKER_CLAIM_SECRET_ENV]: "r".repeat(40),
    ...overrides,
  };
}

test("both hosting claim RPCs require the private Railway proof and fixed identity", () => {
  for (const rpc of ["claim_hosting_attempts", "claim_hosting_cleanup_jobs"]) {
    assert.ok(migration.includes(`create or replace function public.${rpc}(`));
    assert.ok(migration.includes("p_claim_secret text"));
    assert.ok(migration.includes("perform public.verify_generation_worker_claim(p_claim_secret, v_worker);"));
    assert.ok(migration.includes("v_worker is distinct from 'railway-generation-worker'"));
  }
  assert.ok(migration.includes("drop function if exists public.claim_hosting_attempts(text, integer, integer);"));
  assert.ok(migration.includes("drop function if exists public.claim_hosting_cleanup_jobs(text, integer, integer);"));
  assert.match(
    migration,
    /grant execute on function public\.claim_hosting_attempts\(text, text, integer, integer\)\s+to service_role;/,
  );
  assert.match(
    migration,
    /grant execute on function public\.claim_hosting_cleanup_jobs\(text, text, integer, integer\)\s+to service_role;/,
  );
  assert.match(generationMigration, /grant execute on function public\.verify_generation_worker_claim\(text, text\)\s+to service_role;/);
});

test("apply-time capability checks are valid top-level SQL", () => {
  assert.match(migration, /do \$\$\s*begin\s*if to_regprocedure\(/);
  assert.match(migration, /end\s*\$\$;/);
  assert.equal(/^if /m.test(migration), false);
});

test("the Railway proof hash comparison does not short-circuit on content", () => {
  assert.match(
    claimHardening,
    /create or replace function mavly_private\.assert_generation_worker_claim\(\s*p_claim_secret text,\s*p_worker_id text\s*\)/,
  );
  assert.match(claimHardening, /length\(v_expected_hash\) <> 64/);
  assert.match(claimHardening, /for v_index in 1\.\.64 loop/);
  assert.match(claimHardening, /v_diff := v_diff # \(/);
  assert.match(
    claimHardening,
    /raise exception 'WORKER_CLAIM_UNAUTHORIZED' using errcode = '42501'/,
  );
  assert.doesNotMatch(
    claimHardening,
    /encode\(sha256\(convert_to\(p_claim_secret, 'UTF8'\)\), 'hex'\) <> v_expected_hash/,
  );
  assert.match(claimHardening, /raise exception 'MIGRATION_71_REQUIRED'/);
  assert.match(claimHardening, /select 75;/);
  assert.match(
    claimHardening,
    /revoke all on function public\.generation_worker_schema_version\(\)\s+from public, anon, authenticated;/,
  );
  assert.match(
    claimHardening,
    /grant execute on function public\.generation_worker_schema_version\(\) to service_role;/,
  );
});

test("missing or invalid proof and non-Railway hosts fail closed before a claim", () => {
  assert.ok(route.includes("if (!generationWorkerConfig().claimReady) return false;"));
  assert.ok(route.includes("if (process.env.VERCEL_ENV) return false;"));
  assert.ok(route.includes("if (secret.length < 32) return false;"));
  assert.ok(store.includes("WORKER_CLAIM_UNAVAILABLE"));
  assert.ok(store.includes("WORKER_CLAIM_UNAUTHORIZED"));
  assert.ok(store.includes("MIGRATION_REQUIRED"));
  assert.ok(poller.includes("missing_or_weak_worker_claim_secret"));
  assert.ok(supervisor.includes("worker_claim_secret_missing"));

  assert.equal(parseWorkerConfig(railwayEnv({ [WORKER_CLAIM_SECRET_ENV]: undefined })).claimReady, false);
  assert.equal(parseWorkerConfig(railwayEnv({ [WORKER_CLAIM_SECRET_ENV]: "short" })).claimReady, false);
  assert.equal(isSelfHostedWorkerExecution(railwayEnv({ VERCEL_ENV: "production" })), false);
  assert.equal(isSelfHostedWorkerExecution(railwayEnv({ RAILWAY_DEPLOYMENT_ID: undefined })), false);
  assert.equal(isSelfHostedWorkerExecution(railwayEnv({ MAVLY_GENERATION_WORKER_EXECUTION: "aws" })), false);
  assert.throws(
    () => readHostingConfiguration({
      NODE_ENV: "test",
      CRON_SECRET: "c".repeat(40),
      MAVLY_GENERATION_WORKER_CLAIM_SECRET: "",
    }),
    /missing_or_weak_worker_claim_secret/,
  );
});

test("retired AWS identities and non-loopback dispatch targets cannot host-claim", () => {
  assert.ok(migration.includes("v_worker is distinct from 'railway-generation-worker'"));
  assert.ok(generationMigration.includes("drop function if exists public.claim_aws_frontend_publication"));
  assert.ok(!/claim_aws|aws-generation-worker|MAVLY_AWS/.test(`${store}${route}${reconciler}${cleanup}${poller}${supervisor}`));
  assert.ok(poller.includes("invalid_hosting_origin"));
  assert.ok(poller.includes('origin.protocol !== "http:"'));
  assert.ok(poller.includes("origin.username"));
  assert.ok(poller.includes("origin.search"));
  assert.ok(poller.includes("origin.hash"));
  assert.ok(supervisor.includes("legacy_remote_dispatch_disabled"));

  // The supervisor imports both helper scripts; the Railway image must carry
  // them or the independent loops cannot start at all.
  assert.ok(dockerfile.includes("workers/hosting-poller.mjs"));
  assert.ok(dockerfile.includes("workers/schema-check-proxy.mjs"));
});

test("every hosting retry and terminal write is lease-fenced", () => {
  const claimWindow = "and (a.lease_expires_at is null or a.lease_expires_at < now())";
  const finishWindow = "and j.lease_expires_at > now()";
  assert.ok(migration.includes(claimWindow));
  assert.ok(migration.includes(finishWindow));
  assert.ok(migration.includes("for update skip locked"));
  assert.ok(migration.includes("and a.lease_owner = v_worker"));
  assert.ok(migration.includes("and a.lease_expires_at > now()"));
  assert.ok(migration.includes("and j.lease_owner = v_worker"));
  assert.ok(migration.includes("v_advanced := public.advance_hosting_attempt"));
  assert.ok(migration.includes("lease_owner = null,\n         lease_expires_at = null,"));
});

test("a configured Railway worker passes the proof through to successful claims", () => {
  const config = parseWorkerConfig(railwayEnv());
  assert.equal(config.claimReady, true);
  assert.equal(config.workerId, "railway-generation-worker");
  assert.equal(isSelfHostedWorkerExecution(railwayEnv()), true);

  assert.ok(store.includes('await client.rpc("claim_hosting_attempts", {'));
  assert.ok(store.includes("p_claim_secret: claimSecret"));
  assert.ok(store.includes("p_worker_id: workerId"));
  assert.ok(store.includes('await client.rpc("claim_hosting_cleanup_jobs", {'));
  assert.ok(reconciler.includes('HOSTING_WORKER_ID = "railway-generation-worker"'));
  assert.ok(cleanup.includes('HOSTING_CLEANUP_WORKER_ID = "railway-generation-worker"'));
  assert.ok(route.includes("hostingSchemaVersion()"));
  assert.ok(route.includes("schemaVersion < 72"));
});

test("owner status reads are projections and owner claims preserve live Railway state", () => {
  const start = service.indexOf("export async function getRailwayDeploymentStatus(");
  const end = service.indexOf("export async function unpublishRailwayProject(");
  assert.ok(start > -1 && end > start);
  const statusRead = service.slice(start, end);

  assert.ok(statusRead.includes("A STATUS READ IS A PROJECTION"));
  assert.ok(!statusRead.includes("recordFailure("));
  assert.ok(!statusRead.includes("updateDeploymentRow("));
  assert.ok(!statusRead.includes("upsertTenantWorkerRoute("));
  assert.ok(!statusRead.includes("syncCustomerHostRoute("));

  assert.ok(deploymentStore.includes("preserveLiveUrl?: boolean"));
  assert.ok(deploymentStore.includes("clearSourceCommitSha?: boolean"));
  assert.ok(service.includes("preserveLiveUrl: true"));
  assert.ok(service.includes("clearSourceCommitSha: true"));
});
