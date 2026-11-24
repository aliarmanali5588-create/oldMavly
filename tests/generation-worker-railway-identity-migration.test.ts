import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  new URL(
    "../supabase/migrations/71_railway_worker_identity_and_aws_retirement.sql",
    import.meta.url,
  ),
  "utf8",
);
const store = readFileSync(new URL("../src/lib/mavly/store.ts", import.meta.url), "utf8");
const deploymentService = readFileSync(
  new URL("../src/lib/deployments/service.ts", import.meta.url),
  "utf8",
);
const supervisor = readFileSync(new URL("../workers/supervisor.mjs", import.meta.url), "utf8");
const workerConfig = readFileSync(
  new URL("../src/lib/generation/worker-config.ts", import.meta.url),
  "utf8",
);
const worker = readFileSync(new URL("../src/lib/generation/worker.ts", import.meta.url), "utf8");

test("the Railway claim RPC requires the private proof and fixed worker id", () => {
  assert.match(migration, /select 71;/);
  assert.match(migration, /create table if not exists mavly_private\.generation_worker_claim_authorization/);
  assert.match(migration, /encode\(sha256\(convert_to\(p_claim_secret, 'UTF8'\)\), 'hex'\)/);
  assert.match(migration, /p_worker_id is distinct from 'railway-generation-worker'/);
  assert.match(migration, /set_config\('mavly\.railway_generation_claim', 'authorized', true\)/);
  assert.match(
    migration,
    /revoke all on function public\.claim_generation_job\(text, integer, text\[\]\)\s+from public, anon, authenticated, service_role/,
  );
  assert.match(
    migration,
    /grant execute on function public\.claim_generation_job_railway\(text, text, integer, text\[\]\)\s+to service_role/,
  );
  assert.match(
    migration,
    /grant execute on function public\.verify_generation_worker_claim\(text, text\)\s+to service_role/,
  );
  assert.match(store, /rpc\("claim_generation_job_railway"/);
  assert.match(store, /p_claim_secret: claimSecret/);
  assert.doesNotMatch(store, /rpc\("claim_generation_job"/);
  assert.ok(
    worker.indexOf("verifyWorkerClaimAuthorization(client") <
      worker.indexOf("const recovered = await recoverExpired"),
  );
  for (const railwayId of [
    "RAILWAY_PROJECT_ID",
    "RAILWAY_ENVIRONMENT_ID",
    "RAILWAY_SERVICE_ID",
    "RAILWAY_DEPLOYMENT_ID",
  ]) {
    assert.ok(workerConfig.includes(railwayId));
    assert.ok(supervisor.includes(railwayId));
  }
  assert.match(supervisor, /worker_execution_marker_missing/);
  assert.match(supervisor, /worker_claim_secret_missing/);
});

test("unproved claims are refused and all pre-migration worker leases are returned to the queue", () => {
  assert.match(migration, /worker_id is distinct from 'railway-generation-worker'/);
  assert.match(migration, /current_setting\('mavly\.railway_generation_claim', true\)/);
  assert.match(
    migration,
    /stage in \('validating', 'generating', 'retrying'\)[\s\S]*?worker_id is distinct from 'railway-generation-worker'/,
  );
  assert.match(migration, /stage = 'retry_wait'/);
  assert.match(migration, /dispatch_mode = 'worker'\s+and stage in \('validating', 'generating', 'retrying'\)/);
  assert.match(migration, /lease_token = null/);
  assert.match(migration, /lease_expires_at = null/);
  assert.match(migration, /project_runs_enqueue_generation_dispatch/);
  assert.match(migration, /claim_generation_run_for_workflow/);
  assert.match(migration, /claim_generation_dispatch/);
});

test("AWS execution procedures are retired without deleting retained publication data", () => {
  for (const routine of [
    "claim_aws_frontend_publication",
    "claim_aws_frontend_unpublish",
    "complete_aws_frontend_publication",
    "complete_aws_frontend_unpublish",
  ]) {
    assert.match(migration, new RegExp(`drop function if exists public\\.${routine}`));
  }
  assert.match(migration, /status = 'failed'/);
  assert.match(migration, /AWS_FRONTEND_HOSTING_RETIRED/);
  assert.match(migration, /reject_new_aws_deployment_provider/);
  assert.doesNotMatch(migration, /drop table|delete from|truncate/i);
});

test("historical AWS deployments cannot report a successful Mavly takedown", () => {
  const unpublishStart = deploymentService.indexOf("export async function unpublishProject");
  const statusStart = deploymentService.indexOf("export async function getProjectDeploymentStatus");
  assert.notEqual(unpublishStart, -1);
  assert.notEqual(statusStart, -1);

  const unpublish = deploymentService.slice(unpublishStart, statusStart);
  const awsRefusal = unpublish.indexOf('if (row.provider === "aws")');
  const providerMutation = unpublish.indexOf("const claimed = await claimUnpublish");
  assert.ok(awsRefusal >= 0 && awsRefusal < providerMutation);
  assert.match(unpublish.slice(awsRefusal, providerMutation), /return fail\(\s*410/);
  assert.doesNotMatch(unpublish.slice(awsRefusal, providerMutation), /finishUnpublish/);

  const status = deploymentService.slice(statusStart);
  const awsStatus = status.indexOf('if (row.data.provider === "aws")');
  const storedUnpublish = status.indexOf('if (row.data.status === "unpublished")');
  assert.ok(awsStatus >= 0 && awsStatus < storedUnpublish);
  assert.match(status.slice(awsStatus, storedUnpublish), /url: null/);
  assert.match(status.slice(awsStatus, storedUnpublish), /cannot verify or remove the external site/);
});
