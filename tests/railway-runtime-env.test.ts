import { test } from "node:test";
import assert from "node:assert/strict";

import {
  RAILWAY_RUNTIME_ENV_ENABLED_ENV,
  isAcceptableDatabaseUrl,
  isRuntimeEnvPlanFailure,
  missingInjectedNames,
  planRuntimeEnvironment,
  railwayRuntimeEnvEnabled,
  runtimeEnvKeyRejectionReason,
} from "../src/lib/hosting/customer-hosting/runtime-env";

test("the runtime environment gate is off unless explicitly enabled", () => {
  assert.equal(RAILWAY_RUNTIME_ENV_ENABLED_ENV, "MAVLY_RAILWAY_RUNTIME_ENV_ENABLED");
  for (const value of [undefined, "", "0", "false", "no", "off"]) {
    assert.equal(railwayRuntimeEnvEnabled({ NODE_ENV: "production", [RAILWAY_RUNTIME_ENV_ENABLED_ENV]: value }), false);
  }
  assert.equal(railwayRuntimeEnvEnabled({ NODE_ENV: "production", [RAILWAY_RUNTIME_ENV_ENABLED_ENV]: "true" }), true);
  assert.equal(railwayRuntimeEnvEnabled({ NODE_ENV: "production", [RAILWAY_RUNTIME_ENV_ENABLED_ENV]: "1" }), true);
});

test("a plan contains only the three non-secret runtime values by default", () => {
  const plan = planRuntimeEnvironment({ appOrigin: "https://abc.mavly.xyz" });
  assert.equal(plan.ok, true);
  if (isRuntimeEnvPlanFailure(plan)) return;
  assert.deepEqual(plan.data.variables, {
    NODE_ENV: "production",
    PORT: "3000",
    MAVLY_APP_ORIGIN: "https://abc.mavly.xyz",
  });
  assert.deepEqual(plan.data.names, ["MAVLY_APP_ORIGIN", "NODE_ENV", "PORT"]);
  // No fabricated database credential and no platform secret.
  assert.equal("DATABASE_URL" in plan.data.variables, false);
});

test("a database URL is included only when a server-only caller supplies one", () => {
  const withDatabase = planRuntimeEnvironment({
    appOrigin: "https://abc.mavly.xyz",
    databaseUrl: "postgresql://user:pass@db.internal:5432/app?sslmode=require",
  });
  assert.equal(withDatabase.ok, true);
  if (isRuntimeEnvPlanFailure(withDatabase)) return;
  assert.equal(withDatabase.data.variables.DATABASE_URL?.startsWith("postgresql://"), true);

  assert.equal(planRuntimeEnvironment({
    appOrigin: "https://abc.mavly.xyz",
    databaseUrl: null,
  }).ok, true);
});

test("an origin that is not an absolute https origin is refused", () => {
  for (const appOrigin of [
    "",
    "http://abc.mavly.xyz",
    "https://abc.mavly.xyz/path",
    "https://abc.mavly.xyz?x=1",
    "https://user:pass@abc.mavly.xyz",
    "not a url",
  ]) {
    const plan = planRuntimeEnvironment({ appOrigin });
    assert.equal(plan.ok, false, appOrigin);
    if (isRuntimeEnvPlanFailure(plan)) assert.equal(plan.problem, "invalid_app_origin");
  }
});

test("a customer service is always production and never a non-integer port", () => {
  const development = planRuntimeEnvironment({
    appOrigin: "https://abc.mavly.xyz",
    nodeEnv: "development",
  });
  assert.equal(development.ok, false);
  if (isRuntimeEnvPlanFailure(development)) {
    assert.equal(development.problem, "invalid_node_env");
  }

  for (const port of [0, -1, 70_000, 3.5]) {
    const plan = planRuntimeEnvironment({ appOrigin: "https://abc.mavly.xyz", port });
    assert.equal(plan.ok, false, String(port));
    if (isRuntimeEnvPlanFailure(plan)) assert.equal(plan.problem, "invalid_port");
  }
});

test("a malformed database URL is refused rather than injected", () => {
  for (const databaseUrl of [
    "",
    "mysql://user:pass@db:3306/app",
    "postgresql://db.internal/app",
    "postgresql://user@db.internal:5432/app",
    "postgresql://user:pass@db.internal",
    "postgresql://user:pass@db.internal:5432/app\nINJECTED=1",
  ]) {
    const plan = planRuntimeEnvironment({ appOrigin: "https://abc.mavly.xyz", databaseUrl });
    assert.equal(plan.ok, false, databaseUrl);
    if (isRuntimeEnvPlanFailure(plan)) assert.equal(plan.problem, "invalid_database_url");
  }
  assert.equal(isAcceptableDatabaseUrl("postgresql://user:pass@db.internal:5432/app"), true);
});

test("platform credentials can never be injected as customer variables", () => {
  for (const key of [
    "RAILWAY_API_TOKEN",
    "SUPABASE_SERVICE_ROLE_KEY",
    "OPENROUTER_API_KEY",
    "CLOUDFLARE_API_TOKEN",
    "CRON_SECRET",
    "MAVLY_MANAGED_BACKENDS_RPC_SECRET",
    "MAVLY_ANY_FLAG",
    "RAILWAY_WORKSPACE_ID",
    "NEXT_PUBLIC_SUPABASE_ANON_KEY",
    "NEON_API_KEY",
  ]) {
    assert.notEqual(runtimeEnvKeyRejectionReason(key), null, key);
  }
  assert.equal(runtimeEnvKeyRejectionReason("CUSTOMER_FEATURE_FLAG"), null);
  assert.notEqual(runtimeEnvKeyRejectionReason("lower-case"), null);
  // Only the planner may set its own MAVLY_-prefixed origin; a customer value
  // carrying the same name would still be refused by the key rule itself.
  assert.notEqual(runtimeEnvKeyRejectionReason("MAVLY_APP_ORIGIN"), null);
});

test("presence verification reports every planned name the provider omitted", () => {
  assert.deepEqual(missingInjectedNames(["A", "B"], ["A", "B"]), []);
  assert.deepEqual(missingInjectedNames(["A", "B"], ["A"]), ["B"]);
  assert.deepEqual(missingInjectedNames(["A", "B"], []), ["A", "B"]);
});
