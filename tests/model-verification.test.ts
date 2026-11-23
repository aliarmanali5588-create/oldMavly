import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  modelVerificationIsFresh,
  railwayGenerationRuntimeId,
  type EngineeringModelVerificationStatus,
} from "../src/lib/ai/model-verification";

const migration = readFileSync(
  new URL("../supabase/migrations/69_deepseek_engineering_model.sql", import.meta.url),
  "utf8",
);
const api = readFileSync(new URL("../src/lib/mavly/api.ts", import.meta.url), "utf8");

function status(
  now: number,
  overrides: Partial<EngineeringModelVerificationStatus> = {},
): EngineeringModelVerificationStatus {
  return {
    modelId: "deepseek/deepseek-v4.1-flash-1017",
    status: "available",
    verified: true,
    runtime: "railway",
    checkedAt: new Date(now - 30_000).toISOString(),
    expiresAt: new Date(now + 60_000).toISOString(),
    ...overrides,
  };
}

test("only fresh successful Railway evidence enables the verification status", () => {
  const now = Date.now();
  assert.equal(modelVerificationIsFresh(status(now), now), true);
  assert.equal(
    modelVerificationIsFresh(
      status(now, { checkedAt: new Date(now - 91_000).toISOString() }),
      now,
    ),
    false,
  );
  assert.equal(
    modelVerificationIsFresh(
      status(now, { expiresAt: new Date(now).toISOString() }),
      now,
    ),
    false,
  );
  assert.equal(
    modelVerificationIsFresh(status(now, { status: "unavailable" }), now),
    false,
  );
  assert.equal(
    modelVerificationIsFresh(status(now, { verified: false }), now),
    false,
  );
  assert.equal(
    modelVerificationIsFresh(status(now, { runtime: null }), now),
    false,
  );
  assert.equal(
    modelVerificationIsFresh(status(now, { checkedAt: new Date(now + 1).toISOString() }), now),
    false,
  );
});

test("Railway runtime identity is required and contains all production deployment dimensions", () => {
  const runtime = railwayGenerationRuntimeId({
    NODE_ENV: "production",
    MAVLY_GENERATION_WORKER_EXECUTION: "runtime",
    RAILWAY_PROJECT_ID: "project",
    RAILWAY_ENVIRONMENT_ID: "environment",
    RAILWAY_SERVICE_ID: "service",
    RAILWAY_DEPLOYMENT_ID: "deployment",
  });

  assert.equal(runtime, "railway:project:environment:service:deployment");
  assert.equal(
    railwayGenerationRuntimeId({
      NODE_ENV: "production",
      MAVLY_GENERATION_WORKER_EXECUTION: "runtime",
      RAILWAY_PROJECT_ID: "project",
    }),
    null,
  );
  assert.equal(
    railwayGenerationRuntimeId({
      NODE_ENV: "production",
      MAVLY_GENERATION_WORKER_EXECUTION: "remote",
      RAILWAY_PROJECT_ID: "project",
      RAILWAY_ENVIRONMENT_ID: "environment",
      RAILWAY_SERVICE_ID: "service",
      RAILWAY_DEPLOYMENT_ID: "deployment",
    }),
    null,
  );
});

test("the migration keeps lifecycle writes service-role-only and status time-bounded", () => {
  assert.match(migration, /model_id = 'deepseek\/deepseek-v4\.1-flash-1017'/);
  assert.match(migration, /auth\.role\(\) is distinct from 'service_role'/);
  assert.match(
    migration,
    /revoke all on function public\.record_engineering_model_verification[\s\S]*from public, anon, authenticated/,
  );
  assert.match(
    migration,
    /grant execute on function public\.engineering_model_verification_status\(\)[\s\S]*to authenticated, service_role/,
  );
  assert.match(migration, /v_checked_at \+ interval '90 seconds'/);
  assert.match(migration, /v\.expires_at > now\(\)/);
});

test("launch, start and resume all consult fresh Railway evidence before admission", () => {
  const functions = [
    ["launchProjectResponse", "createOwnedProject"],
    ["startAgentResponse", "createGenerationJob"],
    ["resumeAgentResponse", "resumeRun"],
  ] as const;
  for (const [name, admission] of functions) {
    const start = api.indexOf(`async function ${name}`);
    const end = api.indexOf("\nasync function ", start + 1);
    assert.notEqual(start, -1, `${name} exists`);
    assert.notEqual(end, -1, `${name} has a bounded source section`);
    const body = api.slice(start, end);
    assert.ok(
      body.indexOf("engineeringModelVerificationBlock()") >= 0,
      `${name} checks model verification`,
    );
    assert.ok(
      body.indexOf("engineeringModelVerificationBlock()") < body.indexOf(admission),
      `${name} checks before ${admission}`,
    );
  }
});
