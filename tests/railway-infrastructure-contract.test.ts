import assert from "node:assert/strict";
import test from "node:test";

import {
  buildRailwayDatabaseName,
  buildRailwayDatabaseRole,
  createCustomerPostgresService,
  planRailwayDatabaseProvisioning,
  readRailwayPostgresConfig,
} from "../src/lib/hosting/railway/postgres";
import { planNeonToRailwayMigration, validateMigrationStatement } from "../src/lib/hosting/customer-database/migration";
import { runCustomerNeonMigration, verifyCustomerMigrationIntegrity } from "../src/lib/hosting/customer-database/engine";
import { approveCustomerWorkerHealthCheck, buildCustomerWorkerDefinition, isValidWorkerTransition } from "../src/lib/hosting/customer-worker/lifecycle";
import { deployCustomerWorker } from "../src/lib/hosting/customer-worker/service";

test("Railway database names and roles are deterministic and project-scoped", () => {
  const name = buildRailwayDatabaseName("project-abc");
  const role = buildRailwayDatabaseRole("project-abc");
  assert.match(name, /^mavly_[a-z0-9-]+_[a-f0-9]{8}$/);
  assert.match(role, /^mavly_[a-z0-9_]+$/);
  assert.notEqual(name, buildRailwayDatabaseName("project-def"));
  assert.notEqual(role, buildRailwayDatabaseRole("project-def"));
});

test("Railway Postgres provisioning is fail-closed unless explicitly enabled", () => {
  const config = readRailwayPostgresConfig({
    NODE_ENV: "test",
    MAVLY_RAILWAY_POSTGRES_ENABLED: "false",
    RAILWAY_API_TOKEN: "token-123",
    RAILWAY_WORKSPACE_ID: "workspace-123",
    MAVLY_RAILWAY_PROJECTS: "demo",
    MAVLY_RAILWAY_POSTGRES_REGION: "us-east-1",
  });

  assert.equal(config.enabled, false);
  assert.equal(config.problem, "disabled");

  const plan = planRailwayDatabaseProvisioning({
    projectId: "demo-project",
    userId: "owner-1",
    region: "us-east-1",
  });
  assert.equal(plan.ok, false);
  if (!plan.ok) {
    assert.equal(plan.code, "not_configured");
  }
});

test("Migration plans refuse destructive SQL and require a verified backup", () => {
  const migration = planNeonToRailwayMigration({
    projectId: "demo-project",
    sourceProvider: "neon",
    targetProvider: "railway",
    backupVerified: true,
    targetProvisioned: true,
    restored: true,
    validated: true,
    cutoverReady: true,
    cutoverDone: false,
  });

  assert.equal(migration.ok, true);
  if (migration.ok) {
    assert.equal(migration.data.currentPhase, "validated");
    assert.equal(migration.data.steps.some((step) => step.id === "cutover"), true);
  }

  assert.equal(validateMigrationStatement("DROP TABLE users;"), false);
  assert.equal(validateMigrationStatement("CREATE TABLE IF NOT EXISTS users (id bigint primary key);"), true);
});

test("Worker definitions stay within a safe lifecycle and health gate", () => {
  const definition = buildCustomerWorkerDefinition({
    projectId: "demo-project",
    workerName: "demo-worker",
    image: "ghcr.io/example/worker:latest",
    command: ["node", "server.js"],
    region: "us-east-1",
    replicas: 2,
  });

  assert.deepEqual(definition.command, ["node", "server.js"]);
  assert.equal(isValidWorkerTransition("created", "healthy"), true);
  assert.equal(isValidWorkerTransition("healthy", "failed"), true);
  assert.equal(isValidWorkerTransition("deleted", "healthy"), false);
  assert.equal(approveCustomerWorkerHealthCheck({ state: "healthy", ready: true, lastExitCode: 0 }), true);
  assert.equal(approveCustomerWorkerHealthCheck({ state: "failed", ready: true, lastExitCode: 0 }), false);
});

test("Provider-backed operations fail closed when the Railway or migration capability is missing", async () => {
  const provisioning = await createCustomerPostgresService({
    projectId: "project-demo",
    projectName: "project-demo",
    serviceName: "demo-db",
    region: "us-east-1",
    env: {
      NODE_ENV: "test",
      MAVLY_RAILWAY_POSTGRES_ENABLED: "true",
      RAILWAY_API_TOKEN: "token",
      RAILWAY_WORKSPACE_ID: "workspace",
      MAVLY_RAILWAY_PROJECTS: "project-demo",
      MAVLY_RAILWAY_POSTGRES_REGION: "us-east-1",
      MAVLY_RAILWAY_POSTGRES_TEMPLATE_ID: "",
      MAVLY_RAILWAY_POSTGRES_SERVICE_IMAGE: "",
    },
  });
  assert.equal(provisioning.ok, false);
  if (!provisioning.ok) {
    assert.equal(provisioning.code, "unverified_provider");
  }

  const migration = await runCustomerNeonMigration({
    projectId: "project-demo",
    sourceUrl: "postgresql://user:pass@localhost:5432/source",
    targetUrl: "postgresql://user:pass@localhost:5432/target",
    validateOnly: true,
  });
  assert.equal(migration.ok, false);
  if (!migration.ok) {
    assert.equal(migration.code, "missing_pg_tools");
  }

  const worker = await deployCustomerWorker({
    projectId: "project-demo",
    projectName: "project-demo",
    workerName: "demo-worker",
    repository: "owner/repo",
    branch: "main",
    commitSha: "abc123",
    startCommand: "node worker.js",
    env: {
      NODE_ENV: "test",
      MAVLY_RAILWAY_HOSTING_ENABLED: "true",
      RAILWAY_API_TOKEN: "token",
      RAILWAY_WORKSPACE_ID: "workspace",
      MAVLY_RAILWAY_PROJECTS: "project-demo",
    },
  });
  assert.equal(worker.ok, false);
  if (!worker.ok) {
    assert.equal(worker.code, "provider_unavailable");
  }

  const verification = await verifyCustomerMigrationIntegrity({
    sourceUrl: "postgresql://user:pass@localhost:5432/source",
    targetUrl: "postgresql://user:pass@localhost:5432/target",
  });
  assert.equal(verification.ok, false);
  if (!verification.ok) {
    assert.equal(verification.code, "missing_pg_tools");
  }
});
