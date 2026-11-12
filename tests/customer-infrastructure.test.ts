import assert from "node:assert/strict";
import test from "node:test";

import {
  readCustomerInfraConfig,
  type CustomerInfraConfig,
} from "../src/lib/customer-infra/config";
import {
  decryptSecret,
  encryptSecret,
  proofHash,
  redactConnectionString,
  referenceKeyVersion,
  safeInfraError,
} from "../src/lib/customer-infra/crypto";
import { interpretSchemaRow, CUSTOMER_INFRA_SCHEMA_VERSION } from "../src/lib/customer-infra/schema";
import {
  isPrivateRailwayHost,
  platformCanReachHost,
} from "../src/lib/app-data/railway-context";
import {
  jobTypeRejectionReason,
  validateJobPayload,
} from "../src/lib/hosting/customer-queue/service";
import { parsePgConnection } from "../src/lib/hosting/customer-database/exec";

const KEY_V1 = Buffer.alloc(32, 1).toString("base64");
const KEY_V2 = Buffer.alloc(32, 2).toString("base64");
const CONNECTION =
  "postgresql://mavly_app:s3cret-pass@db-a1b2c3d4.railway.internal:5432/mavly_app?sslmode=disable";

function config(overrides: Record<string, string> = {}): CustomerInfraConfig {
  return readCustomerInfraConfig({
    NODE_ENV: "test",
    MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY: KEY_V1,
    MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION: "1",
    MAVLY_CUSTOMER_BACKUP_BUCKET: "customer-db-backups",
    ...overrides,
  });
}

test("connection references round-trip and are bound to their project and purpose", () => {
  const settings = config();
  const sealed = encryptSecret(
    { projectId: "demo-project", purpose: "database_connection", secret: CONNECTION },
    settings,
  );
  assert.equal(sealed.ok, true);
  if (!sealed.ok) return;

  assert.match(sealed.reference, /^mci\.1\.1\./);
  assert.equal(referenceKeyVersion(sealed.reference), 1);
  assert.equal(
    decryptSecret(
      { projectId: "demo-project", purpose: "database_connection", reference: sealed.reference },
      settings,
    ),
    CONNECTION,
  );

  /** A reference sealed for one project cannot be opened for another. */
  assert.equal(
    decryptSecret(
      { projectId: "other-project", purpose: "database_connection", reference: sealed.reference },
      settings,
    ),
    null,
  );

  /** Nor can a database reference be replayed as a migration reference. */
  assert.equal(
    decryptSecret(
      { projectId: "demo-project", purpose: "database_migration_source", reference: sealed.reference },
      settings,
    ),
    null,
  );
});

test("a tampered reference and a missing key both fail closed", () => {
  const settings = config();
  const sealed = encryptSecret(
    { projectId: "demo-project", purpose: "database_connection", secret: CONNECTION },
    settings,
  );
  assert.equal(sealed.ok, true);
  if (!sealed.ok) return;

  const parts = sealed.reference.split(".");
  parts[5] = `${parts[5].slice(0, -2)}zz`;
  assert.equal(
    decryptSecret(
      { projectId: "demo-project", purpose: "database_connection", reference: parts.join(".") },
      settings,
    ),
    null,
  );

  const unconfigured = config({ MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY: "" });
  const refused = encryptSecret(
    { projectId: "demo-project", purpose: "database_connection", secret: CONNECTION },
    unconfigured,
  );
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "not_configured");
});

test("key rotation reads an older version and writes the current one", () => {
  const oldSettings = config();
  const sealedOld = encryptSecret(
    { projectId: "demo-project", purpose: "database_connection", secret: CONNECTION },
    oldSettings,
  );
  assert.equal(sealedOld.ok, true);
  if (!sealedOld.ok) return;

  const rotated = config({
    MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY: KEY_V2,
    MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION: "2",
    MAVLY_CUSTOMER_INFRA_ENCRYPTION_PREVIOUS_KEYS: `1:${KEY_V1}`,
  });

  assert.equal(
    decryptSecret(
      { projectId: "demo-project", purpose: "database_connection", reference: sealedOld.reference },
      rotated,
    ),
    CONNECTION,
  );

  const sealedNew = encryptSecret(
    { projectId: "demo-project", purpose: "database_connection", secret: CONNECTION },
    rotated,
  );
  assert.equal(sealedNew.ok, true);
  if (sealedNew.ok) assert.equal(referenceKeyVersion(sealedNew.reference), 2);

  const withoutPrevious = config({
    MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY: KEY_V2,
    MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION: "2",
  });
  assert.equal(
    decryptSecret(
      { projectId: "demo-project", purpose: "database_connection", reference: sealedOld.reference },
      withoutPrevious,
    ),
    null,
  );
});

test("a connection value is never echoed by a log helper or an error string", () => {
  const redacted = redactConnectionString(CONNECTION);
  assert.equal(redacted.includes("s3cret-pass"), false);
  assert.equal(redacted.includes("***@db-a1b2c3d4.railway.internal:5432/mavly_app"), true);

  const error = safeInfraError(
    new Error(`pg_dump failed for ${CONNECTION} with Bearer abc.def`),
    "fallback",
  );
  assert.equal(error.includes("s3cret-pass"), false);
  assert.equal(error.includes("abc.def"), false);
});

test("the worker proof hash requires a real secret", () => {
  assert.equal(proofHash("short"), null);
  assert.equal(proofHash(""), null);
  const hash = proofHash("a".repeat(40));
  assert.match(String(hash), /^[a-f0-9]{64}$/);
});

test("schema readiness never reads a failed check as ready", () => {
  const required = CUSTOMER_INFRA_SCHEMA_VERSION;

  assert.equal(interpretSchemaRow({ version: required, state: "ready" }, required).state, "SCHEMA_READY");
  assert.equal(
    interpretSchemaRow({ version: required - 1, state: "migration_required" }, required).state,
    "MIGRATION_REQUIRED",
  );
  assert.equal(
    interpretSchemaRow({ version: required + 1, state: "incompatible" }, required).state,
    "SCHEMA_INCOMPATIBLE",
  );
  /** A "ready" row from a different version is not this build's schema. */
  assert.equal(
    interpretSchemaRow({ version: required + 1, state: "ready" }, required).state,
    "SCHEMA_CHECK_FAILED",
  );
  assert.equal(interpretSchemaRow(null, required).state, "SCHEMA_CHECK_FAILED");
  assert.equal(interpretSchemaRow({ state: "ready" }, required).state, "SCHEMA_CHECK_FAILED");
});

test("the platform refuses a private Railway host instead of hanging", () => {
  assert.equal(isPrivateRailwayHost("db-a1b2c3d4.railway.internal"), true);
  assert.equal(isPrivateRailwayHost("containers-us-west-1.railway.app"), false);

  const privateOnly = config();
  assert.equal(platformCanReachHost("db-a1b2c3d4.railway.internal", privateOnly), false);
  assert.equal(platformCanReachHost("containers-us-west-1.railway.app", privateOnly), true);

  const publicProxy = config({ MAVLY_CUSTOMER_DATA_PLANE_INGRESS: "public_proxy" });
  assert.equal(platformCanReachHost("db-a1b2c3d4.railway.internal", publicProxy), true);
});

test("customer job input is bounded and typed", () => {
  assert.equal(jobTypeRejectionReason("report.generate"), null);
  assert.equal(typeof jobTypeRejectionReason("Report Generate"), "string");
  assert.equal(typeof jobTypeRejectionReason(undefined), "string");

  assert.deepEqual(validateJobPayload({ a: 1 }), { ok: true, value: { a: 1 } });
  assert.deepEqual(validateJobPayload(undefined), { ok: true, value: {} });
  assert.equal(validateJobPayload([]).ok, false);
  assert.equal(validateJobPayload("text").ok, false);
  assert.equal(validateJobPayload({ big: "x".repeat(20_000) }).ok, false);
});

test("the migration executor parses a connection without a shell-visible password", () => {
  const parts = parsePgConnection(CONNECTION);
  assert.ok(parts);
  if (!parts) return;
  assert.equal(parts.host, "db-a1b2c3d4.railway.internal");
  assert.equal(parts.port, 5432);
  assert.equal(parts.database, "mavly_app");
  assert.equal(parts.username, "mavly_app");
  assert.equal(parts.password, "s3cret-pass");
  assert.equal(parts.sslMode, "disable");

  assert.equal(parsePgConnection("mysql://user:pass@host/db"), null);
  assert.equal(parsePgConnection("postgresql://host/db"), null);
  assert.equal(parsePgConnection("not a url"), null);
});

test("customer infrastructure configuration reports an exact problem", () => {
  const disabled = readCustomerInfraConfig({ NODE_ENV: "test" });
  assert.equal(disabled.postgres.enabled, false);
  assert.equal(disabled.postgres.problem, "disabled");
  assert.equal(disabled.encryption.ok, false);
  assert.equal(disabled.encryption.problem, "missing_encryption_key");
  assert.equal(disabled.backups.ok, false);

  const invalidImage = config({
    MAVLY_RAILWAY_POSTGRES_ENABLED: "1",
    MAVLY_RAILWAY_POSTGRES_REGION: "us-east4",
    MAVLY_RAILWAY_POSTGRES_IMAGE: "postgres:latest",
  });
  assert.equal(invalidImage.postgres.problem, "invalid_image");

  const ready = config({
    MAVLY_RAILWAY_POSTGRES_ENABLED: "1",
    MAVLY_RAILWAY_POSTGRES_REGION: "us-east4",
    MAVLY_RAILWAY_POSTGRES_IMAGE: "postgres:16.4-alpine",
  });
  assert.equal(ready.postgres.problem, null);
  assert.equal(ready.postgres.volumePath, "/var/lib/postgresql/data");
  assert.equal(ready.postgres.ingressMode, "private");
  assert.equal(ready.encryption.ok, true);
  assert.equal(ready.backups.ok, true);
});
