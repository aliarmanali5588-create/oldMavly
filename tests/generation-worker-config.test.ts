import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  CRON_SECRET_ENV,
  GENERATION_WORKER_ID,
  WORKER_CLAIM_SECRET_ENV,
  WORKER_EXECUTION_ENV,
  dispatchModeForProject,
  isSelfHostedWorkerExecution,
  parseWorkerConfig,
  type WorkerEnvironment,
} from "../src/lib/generation/worker-config";
import { runGenerationWorkerOnce } from "../src/lib/generation/worker";

const WORKER_SOURCE = readFileSync(
  new URL("../src/lib/generation/worker.ts", import.meta.url),
  "utf8",
);
const WORKER_CONFIG_SOURCE = readFileSync(
  new URL("../src/lib/generation/worker-config.ts", import.meta.url),
  "utf8",
);

function env(overrides: WorkerEnvironment = {}): WorkerEnvironment {
  return {
    NODE_ENV: "production",
    VERCEL_ENV: "production",
    SUPABASE_SERVICE_ROLE_KEY: "service-role-value",
    NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
    ...overrides,
  };
}

function railwayEnv(overrides: WorkerEnvironment = {}): WorkerEnvironment {
  return env({
    VERCEL_ENV: undefined,
    [WORKER_EXECUTION_ENV]: "runtime",
    RAILWAY_PROJECT_ID: "project",
    RAILWAY_ENVIRONMENT_ID: "environment",
    RAILWAY_SERVICE_ID: "service",
    RAILWAY_DEPLOYMENT_ID: "deployment",
    [WORKER_CLAIM_SECRET_ENV]: "a".repeat(32),
    ...overrides,
  });
}

test("the platform worker is ready with existing Supabase server credentials", () => {
  const config = parseWorkerConfig(env());
  assert.equal(config.requested, true);
  assert.equal(config.ready, true);
  assert.equal(config.claimReady, false);
  assert.equal(config.railwayRuntime, false);
  assert.deepEqual(config.problems, []);
  assert.equal(GENERATION_WORKER_ID, "railway-generation-worker");
  assert.equal(config.workerId, "railway-generation-worker");
  assert.equal(config.production, true);
});

test("the worker identity is explicitly Railway with no legacy alias", () => {
  assert.equal(GENERATION_WORKER_ID, "railway-generation-worker");
  assert.doesNotMatch(
    WORKER_CONFIG_SOURCE,
    /aws-generation-worker|platform-generation-worker|render-generation-worker/,
  );
  assert.match(WORKER_CONFIG_SOURCE, /"railway-generation-worker"/);
});

test("project identifiers do not affect production dispatch", () => {
  const config = parseWorkerConfig(env());
  assert.equal(dispatchModeForProject("first-project", config), "worker");
  assert.equal(dispatchModeForProject("another-project", config), "worker");
});

test("local development and Vercel previews retain inline execution", () => {
  const local = parseWorkerConfig(env({ NODE_ENV: "development" }));
  assert.equal(dispatchModeForProject("local-project", local), "inline");

  const localStart = parseWorkerConfig(env({ VERCEL_ENV: undefined }));
  assert.equal(dispatchModeForProject("local-start-project", localStart), "inline");

  const preview = parseWorkerConfig(env({ VERCEL_ENV: "preview" }));
  assert.equal(dispatchModeForProject("preview-project", preview), "inline");
});

test("the platform worker fails closed without existing service-role credentials", () => {
  const noService = parseWorkerConfig(env({ SUPABASE_SERVICE_ROLE_KEY: "" }));
  assert.equal(noService.ready, false);
  assert.deepEqual(noService.problems, ["missing_service_role"]);

  const noUrl = parseWorkerConfig(env({ NEXT_PUBLIC_SUPABASE_URL: " " }));
  assert.equal(noUrl.ready, false);
  assert.deepEqual(noUrl.problems, ["missing_supabase_url"]);
});

test("legacy worker-specific variables do not gate production dispatch", () => {
  const config = parseWorkerConfig(
    env({
      MAVLY_GENERATION_WORKER_ENABLED: "",
      MAVLY_GENERATION_WORKER_SECRET: "",
      MAVLY_GENERATION_WORKER_PROJECTS: "",
    }),
  );
  assert.equal(config.ready, true);
  assert.equal(dispatchModeForProject("any-project", config), "worker");
});

test("no removed host switch can activate or disable a worker", () => {
  for (const overrides of [
    { MAVLY_AWS_WORKER: "true" },
    { MAVLY_RENDER_WORKER: "true" },
    { MAVLY_RENDER_WORKER_DISABLED: "true" },
    { MAVLY_CLOUDFLARE_WORKER_DISABLED: "true" },
    { MAVLY_AWS_WORKER: "true", MAVLY_RENDER_WORKER: "true" },
  ]) {
    const config = parseWorkerConfig(env({ VERCEL_ENV: undefined, ...overrides }));
    assert.equal(config.production, false);
    assert.equal(dispatchModeForProject("any-project", config), "inline");
  }
});

test("production dispatch never depends on a host-specific flag", () => {
  const config = parseWorkerConfig(
    env({ MAVLY_RENDER_WORKER: "", MAVLY_AWS_WORKER: "" }),
  );
  assert.equal(config.production, true);
  assert.equal(dispatchModeForProject("any-project", config), "worker");
});

test("the dispatcher bearer secret stays a server-only variable name", () => {
  assert.equal(CRON_SECRET_ENV, "CRON_SECRET");
  assert.equal(CRON_SECRET_ENV.startsWith("NEXT_PUBLIC_"), false);
  assert.equal(WORKER_EXECUTION_ENV, "MAVLY_GENERATION_WORKER_EXECUTION");
  assert.equal(WORKER_EXECUTION_ENV.startsWith("NEXT_PUBLIC_"), false);
  assert.equal(WORKER_CLAIM_SECRET_ENV, "MAVLY_GENERATION_WORKER_CLAIM_SECRET");
  assert.equal(WORKER_CLAIM_SECRET_ENV.startsWith("NEXT_PUBLIC_"), false);
});

test("a self-hosted worker requires the production marker and complete Railway identity", () => {
  assert.equal(
    isSelfHostedWorkerExecution(railwayEnv()),
    true,
  );
  assert.equal(parseWorkerConfig(railwayEnv()).railwayRuntime, true);
  // A missing marker, identity field, Vercel identity, or production mode is refused.
  assert.equal(isSelfHostedWorkerExecution({ NODE_ENV: "production" }), false);
  assert.equal(
    isSelfHostedWorkerExecution({
      NODE_ENV: "production",
      [WORKER_EXECUTION_ENV]: "remote",
      RAILWAY_PROJECT_ID: "project",
      RAILWAY_ENVIRONMENT_ID: "environment",
      RAILWAY_SERVICE_ID: "service",
      RAILWAY_DEPLOYMENT_ID: "deployment",
    }),
    false,
  );
  assert.equal(
    isSelfHostedWorkerExecution({
      NODE_ENV: "development",
      [WORKER_EXECUTION_ENV]: "runtime",
      RAILWAY_PROJECT_ID: "project",
      RAILWAY_ENVIRONMENT_ID: "environment",
      RAILWAY_SERVICE_ID: "service",
      RAILWAY_DEPLOYMENT_ID: "deployment",
    }),
    false,
  );
  assert.equal(
    isSelfHostedWorkerExecution({
      NODE_ENV: "production",
      VERCEL_ENV: "production",
      [WORKER_EXECUTION_ENV]: "runtime",
      RAILWAY_PROJECT_ID: "project",
      RAILWAY_ENVIRONMENT_ID: "environment",
      RAILWAY_SERVICE_ID: "service",
      RAILWAY_DEPLOYMENT_ID: "deployment",
    }),
    false,
  );
  assert.equal(
    isSelfHostedWorkerExecution({
      NODE_ENV: "production",
      [WORKER_EXECUTION_ENV]: "runtime",
      RAILWAY_PROJECT_ID: "project",
      RAILWAY_ENVIRONMENT_ID: "environment",
      RAILWAY_SERVICE_ID: "service",
    }),
    false,
  );
  // The marker never changes admission dispatch mode or bypasses credentials.
  const config = parseWorkerConfig({
    NODE_ENV: "production",
    [WORKER_EXECUTION_ENV]: "runtime",
    SUPABASE_SERVICE_ROLE_KEY: "",
    NEXT_PUBLIC_SUPABASE_URL: "",
  });
  assert.equal(config.ready, false);
  assert.deepEqual(config.problems, ["missing_service_role", "missing_supabase_url"]);
  assert.equal(dispatchModeForProject("any-project", config), "inline");
});

test("Railway runtime dispatches to the worker without a Vercel production marker", () => {
  const railway = parseWorkerConfig(railwayEnv());
  assert.equal(railway.production, false);
  assert.equal(railway.railwayRuntime, true);
  assert.equal(dispatchModeForProject("railway-project", railway), "worker");

  // A partial Railway identity is still a local/inline process.
  const partial = parseWorkerConfig(railwayEnv({ RAILWAY_SERVICE_ID: undefined }));
  assert.equal(partial.railwayRuntime, false);
  assert.equal(dispatchModeForProject("partial-project", partial), "inline");

  // Vercel production remains an admission source, never an execution host.
  const vercel = parseWorkerConfig(env());
  assert.equal(vercel.railwayRuntime, false);
  assert.equal(dispatchModeForProject("vercel-project", vercel), "worker");
});

test("the worker reports unavailable when Supabase credentials are missing", async () => {
  const config = parseWorkerConfig(
    env({
      SUPABASE_SERVICE_ROLE_KEY: "",
      NEXT_PUBLIC_SUPABASE_URL: " ",
    }),
  );
  assert.equal(config.requested, true);
  assert.equal(config.ready, false);
  assert.deepEqual(config.problems, ["missing_service_role", "missing_supabase_url"]);

  const result = await runGenerationWorkerOnce({ config });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "misconfigured");
});

test("the Railway worker refuses to start without its separate claim credential", async () => {
  const config = parseWorkerConfig(railwayEnv({ [WORKER_CLAIM_SECRET_ENV]: "" }));
  assert.equal(config.ready, true);
  assert.equal(config.railwayRuntime, true);
  assert.equal(config.claimReady, false);

  const result = await runGenerationWorkerOnce({ config, client: null });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "missing_worker_claim_secret");
});

test("the worker execution function refuses non-Railway hosts before creating a client", async () => {
  const config = parseWorkerConfig(env());
  const result = await runGenerationWorkerOnce({ config, client: null });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "not_railway_runtime");
});

test("fresh exact-model evidence is recorded before claims and preserves generation-first side queues", () => {
  const gateStart = WORKER_SOURCE.indexOf(
    "const modelAccess = await checkOpenRouterModelAccess(",
  );
  const claimStart = WORKER_SOURCE.indexOf("const claim = await claimWorkerJob", gateStart);
  const idleQueueStart = WORKER_SOURCE.indexOf(
    "runIdleSideQueues(client, config.workerId)",
    claimStart,
  );
  assert.notEqual(gateStart, -1);
  assert.notEqual(claimStart, -1);
  assert.notEqual(idleQueueStart, -1);
  assert.ok(claimStart < idleQueueStart);

  const gate = WORKER_SOURCE.slice(gateStart, claimStart);
  assert.match(gate, /reason: "engineering_model_unverified"/);
  assert.match(gate, /recordEngineeringModelVerification/);
  assert.match(gate, /!modelAccess\.verified/);
  /**
   * `unauthorized` covers both a 401 and a 403, which need opposite operator
   * actions. The provider's own HTTP status must travel with the event so the
   * next occurrence is classifiable from logs alone.
   */
  assert.match(gate, /providerHttpStatus: modelAccess\.httpStatus/);
  assert.doesNotMatch(gate, /claimWorkerJob|runIdleSideQueues/);
});

test("the verification record is a Railway duty, not a universal claim gate", () => {
  /**
   * `railwayGenerationRuntimeId()` is null on every non-Railway worker. If the
   * record were required unconditionally, `verificationRecorded` would be false
   * there and the worker would return `unavailable` before claiming anything —
   * stopping generation on local, Vercel and test workers. The record must sit
   * inside a `runtimeId !== null` branch, and the live `modelAccess` answer must
   * remain the gate that runs everywhere.
   */
  const gateStart = WORKER_SOURCE.indexOf(
    "const modelAccess = await checkOpenRouterModelAccess(",
  );
  const claimStart = WORKER_SOURCE.indexOf("const claim = await claimWorkerJob", gateStart);
  assert.notEqual(gateStart, -1);
  assert.notEqual(claimStart, -1);

  const gate = WORKER_SOURCE.slice(gateStart, claimStart);

  // The record write is guarded by the Railway runtime identity.
  assert.match(gate, /if \(runtimeId !== null\) \{/);
  assert.match(gate, /recordEngineeringModelVerification/);

  // The unconditional live check still gates every runtime.
  assert.match(gate, /if \(!modelAccess\.verified\) \{/);

  // The store-unavailable return must be inside the Railway branch, so it cannot
  // fire on a runtime that has no verification store to write to. Failures are
  // classified, and every classification stays fail-closed before any claim.
  const railwayBranchStart = gate.indexOf("if (runtimeId !== null) {");
  const storeUnavailable = gate.indexOf("if (!recorded.ok) {");
  const liveCheckStart = gate.indexOf("if (!modelAccess.verified) {");
  assert.ok(railwayBranchStart < storeUnavailable);
  assert.ok(storeUnavailable < liveCheckStart);
  for (const code of [
    "MIGRATION_REQUIRED",
    "DATABASE_PERMISSION_DENIED",
    "DATABASE_UNAVAILABLE",
    "VERIFICATION_STORE_ERROR",
  ]) {
    assert.ok(
      WORKER_SOURCE.includes(code),
      `verification failure code ${code} is distinguishable`,
    );
  }
});
