import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  buildPrivateConnectionUrl,
  buildPublicConnectionUrl,
  buildRailwayDatabaseName,
  buildRailwayDatabaseRole,
  buildRailwayDatabaseServiceName,
  planRailwayPostgres,
  railwayPostgresPrimitiveState,
} from "../src/lib/hosting/railway/postgres";
import {
  isCutoverReady,
  nextStage,
  planNeonToRailwayMigration,
  REQUIRED_CUTOVER_STAGES,
  validateMigrationStatement,
} from "../src/lib/hosting/customer-database/migration";
import {
  detectInfrastructureRequirement,
  workerEntryExists,
  WORKER_DESCRIPTOR_PATH,
} from "../src/lib/hosting/customer-infra/requirements";
import {
  approveCustomerWorkerHealthCheck,
  buildCustomerWorkerDefinition,
  isValidWorkerTransition,
} from "../src/lib/hosting/customer-worker/lifecycle";
import {
  isValidResourceTransition,
  migrationState,
  resourceState,
  workerState,
} from "../src/lib/customer-infra/types";

const KEY = Buffer.alloc(32, 9).toString("base64");

function postgresEnv(overrides: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "test",
    MAVLY_RAILWAY_HOSTING_ENABLED: "true",
    RAILWAY_API_TOKEN: "token-not-used",
    RAILWAY_WORKSPACE_ID: "workspace-not-used",
    MAVLY_RAILWAY_PROJECTS: "demo-project",
    MAVLY_RAILWAY_POSTGRES_ENABLED: "true",
    MAVLY_RAILWAY_POSTGRES_REGION: "us-east4",
    MAVLY_RAILWAY_POSTGRES_IMAGE: "postgres:16.4-alpine",
    MAVLY_RAILWAY_POSTGRES_VOLUME_PATH: "/var/lib/postgresql/data",
    MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY: KEY,
    MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION: "1",
    ...overrides,
  };
}

test("Railway database names, roles and service names are deterministic and project-scoped", () => {
  const name = buildRailwayDatabaseName("project-abc");
  const role = buildRailwayDatabaseRole("project-abc");
  const service = buildRailwayDatabaseServiceName("project-abc");

  assert.match(name, /^mavly_[a-z0-9_]+$/);
  assert.match(role, /^mavly_[a-z0-9_]+$/);
  assert.match(service, /^db-[a-f0-9]{10}$/);
  assert.notEqual(name, buildRailwayDatabaseName("project-def"));
  assert.equal(service, buildRailwayDatabaseServiceName("project-abc"));
});

test("connection URLs use only provider-shaped hosts and never an invented one", () => {
  const privateUrl = buildPrivateConnectionUrl({
    serviceName: "db-0123456789",
    databaseName: "mavly_app",
    roleName: "mavly_app",
    password: "p@ss:word",
  });
  const parsedPrivate = new URL(privateUrl);
  assert.equal(parsedPrivate.hostname, "db-0123456789.railway.internal");
  assert.equal(parsedPrivate.port, "5432");
  assert.equal(parsedPrivate.searchParams.get("sslmode"), "disable");
  assert.equal(decodeURIComponent(parsedPrivate.password), "p@ss:word");

  const publicUrl = buildPublicConnectionUrl({
    host: "containers-us-west-1.railway.app",
    port: 6543,
    databaseName: "mavly_app",
    roleName: "mavly_app",
    password: "secret",
  });
  const parsedPublic = new URL(publicUrl);
  assert.equal(parsedPublic.hostname, "containers-us-west-1.railway.app");
  assert.equal(parsedPublic.searchParams.get("sslmode"), "require");

  assert.throws(() =>
    buildPublicConnectionUrl({
      host: "not a host",
      port: 6543,
      databaseName: "db",
      roleName: "role",
      password: "x",
    }),
  );
});

test("the provisioning planner fails closed without complete configuration", () => {
  const disabled = planRailwayPostgres(
    { projectId: "demo-project", userId: "user-1" },
    postgresEnv({ MAVLY_RAILWAY_POSTGRES_ENABLED: "false" }),
  );
  assert.equal(disabled.ok, false);
  if (!disabled.ok) assert.equal(disabled.code, "not_configured");

  const missingKey = planRailwayPostgres(
    { projectId: "demo-project", userId: "user-1" },
    postgresEnv({ MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY: "" }),
  );
  assert.equal(missingKey.ok, false);
  if (!missingKey.ok) assert.equal(missingKey.code, "missing_encryption_key");

  const regionOverride = planRailwayPostgres(
    { projectId: "demo-project", userId: "user-1", region: "eu-west-1" },
    postgresEnv(),
  );
  assert.equal(regionOverride.ok, false);
  if (!regionOverride.ok) assert.equal(regionOverride.code, "invalid_region");

  const badImage = planRailwayPostgres(
    { projectId: "demo-project", userId: "user-1" },
    postgresEnv({ MAVLY_RAILWAY_POSTGRES_IMAGE: "postgres:latest" }),
  );
  assert.equal(badImage.ok, false);
  if (!badImage.ok) assert.equal(badImage.code, "invalid_image");

  const planned = planRailwayPostgres(
    { projectId: "demo-project", userId: "user-1" },
    postgresEnv(),
  );
  assert.equal(planned.ok, true);
  if (planned.ok) {
    assert.equal(planned.data.region, "us-east4");
    assert.match(planned.data.password, /^[A-Za-z0-9_-]{40,}$/);
    assert.equal(new URL(planned.data.privateConnectionUrl).hostname.endsWith(".railway.internal"), true);
  }
});

test("the volume primitive stays blocked until an operator verifies it", () => {
  const blocked = railwayPostgresPrimitiveState({ NODE_ENV: "test" });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.code, "provider_unverified");
    assert.match(blocked.message, /MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED/);
  }
  assert.equal(
    railwayPostgresPrimitiveState({
      NODE_ENV: "test",
      MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED: "1",
    }).ok,
    true,
  );
});

test("no provisioning code invents a Railway database hostname", async () => {
  const source = await readFile("src/lib/hosting/railway/postgres.ts", "utf8");
  assert.equal(/db\.\$\{[^}]*\}\.railway\.app/.test(source), false);
  assert.equal(/railway\.app:5432/.test(source), false);
  assert.match(source, /railway\.internal/);
});

test("migration readiness requires every verified stage", () => {
  const partial = planNeonToRailwayMigration({
    projectId: "demo-project",
    completedStages: ["source_verified", "inventoried", "compatible", "target_provisioned", "backup_verified", "restored"],
  });
  assert.equal(partial.ok, true);
  if (partial.ok) assert.equal(partial.data.currentStage, "restored");

  assert.equal(isCutoverReady(["source_verified", "restored"]), false);
  assert.equal(isCutoverReady([...REQUIRED_CUTOVER_STAGES]), true);
  assert.equal(isCutoverReady([...REQUIRED_CUTOVER_STAGES, "failed"]), false);
  assert.equal(nextStage(["source_verified"]), "inventoried");

  const failed = planNeonToRailwayMigration({
    projectId: "demo-project",
    completedStages: ["failed"],
  });
  assert.equal(failed.ok, false);

  assert.equal(validateMigrationStatement("DROP TABLE users;"), false);
  assert.equal(validateMigrationStatement("CREATE TABLE IF NOT EXISTS users (id bigint primary key);"), true);
});

test("worker definitions stay within a safe lifecycle and health gate", () => {
  const definition = buildCustomerWorkerDefinition({
    projectId: "demo-project",
    workerName: "demo-worker",
    image: "ghcr.io/example/worker:latest",
    command: ["node", "server.js"],
    region: "us-east4",
    replicas: 2,
  });

  assert.deepEqual(definition.command, ["node", "server.js"]);
  assert.equal(isValidWorkerTransition("created", "healthy"), true);
  assert.equal(isValidWorkerTransition("deleted", "healthy"), false);
  assert.equal(approveCustomerWorkerHealthCheck({ state: "healthy", ready: true, lastExitCode: 0 }), true);
  assert.equal(approveCustomerWorkerHealthCheck({ state: "failed", ready: true, lastExitCode: 0 }), false);
});

test("infrastructure requirements are detected from saved source, not guessed", () => {
  const none = detectInfrastructureRequirement([
    { path: "app/page.tsx", content: "export default function Page() { return null; }" },
  ]);
  assert.equal(none.database, false);
  assert.equal(none.worker, false);

  const database = detectInfrastructureRequirement([
    { path: "app/api/items/route.ts", content: "const url = process.env.DATABASE_URL;" },
  ]);
  assert.equal(database.database, true);

  const descriptor = JSON.stringify({
    entry: "worker/index.mjs",
    healthCheckPath: "/healthz",
    jobTypes: ["report.generate"],
  });
  const worker = detectInfrastructureRequirement([
    { path: WORKER_DESCRIPTOR_PATH, content: descriptor },
    { path: "worker/index.mjs", content: "setInterval(() => {}, 1000);" },
  ]);
  assert.equal(worker.worker, true);
  assert.equal(worker.workerDeclaration?.startCommand, "node worker/index.mjs");
  assert.equal(workerEntryExists(worker, [
    { path: WORKER_DESCRIPTOR_PATH, content: descriptor },
    { path: "worker/index.mjs", content: "" },
  ]), true);

  const rejected = detectInfrastructureRequirement([
    { path: WORKER_DESCRIPTOR_PATH, content: JSON.stringify({ entry: "../escape.mjs" }) },
  ]);
  assert.equal(rejected.worker, false);
});

test("resource and worker states use one shared vocabulary", () => {
  assert.equal(resourceState("ready"), "READY");
  assert.equal(resourceState("provider_unverified"), "PROVIDER_UNVERIFIED");
  assert.equal(resourceState("failed"), "FAILED");
  assert.equal(workerState({ status: "healthy", healthStatus: "healthy" }), "READY");
  assert.equal(workerState({ status: "degraded", healthStatus: "unreachable" }), "DEGRADED");
  assert.equal(
    migrationState({ status: "cutover_ready", stage: "cutover_ready" }),
    "DEGRADED",
  );
  assert.equal(isValidResourceTransition("ready", "deleting"), true);
  assert.equal(isValidResourceTransition("deleted", "ready"), false);
});
