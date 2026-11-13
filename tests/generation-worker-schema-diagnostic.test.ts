import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  createWorkerSchemaDiagnosticHandler,
  isAuthorizedWorkerSchemaDiagnostic,
  safeWorkerSchemaError,
} from "../src/lib/generation/worker-schema-diagnostic";
import { apiSessionDecision } from "../src/lib/api-access";

const route = readFileSync(
  new URL(
    "../src/app/api/internal/generation-worker/schema-check/route.ts",
    import.meta.url,
  ),
  "utf8",
);

const baseDependencies = {
  isAuthorized: () => true,
  projectRef: () => "cazmezhpanwdjgsqugzr",
  serviceRoleCredentialConfigured: () => true,
  createClient: () => ({ client: "worker" }),
};

test("unauthorized diagnostic requests return no details and do not call Supabase", async () => {
  let clientCreated = false;
  const env = {
    NODE_ENV: "production",
    MAVLY_GENERATION_WORKER_EXECUTION: "runtime",
    CRON_SECRET: "expected-secret",
  };
  const handler = createWorkerSchemaDiagnosticHandler({
    ...baseDependencies,
    isAuthorized: (request) => isAuthorizedWorkerSchemaDiagnostic(request, env),
    createClient: () => {
      clientCreated = true;
      return { client: "worker" };
    },
    readSchemaVersion: async () => 32,
  });

  const response = await handler(
    new Request("http://localhost/api/internal/generation-worker/schema-check", {
      headers: { authorization: "Bearer wrong-secret" },
    }),
  );
  assert.equal(response.status, 401);
  assert.equal(await response.text(), "");
  assert.equal(clientCreated, false);
});

test("successful schema RPC returns only the approved diagnostic fields", async () => {
  const handler = createWorkerSchemaDiagnosticHandler({
    ...baseDependencies,
    readSchemaVersion: async (client, onRpcError) => {
      assert.deepEqual(client, { client: "worker" });
      void onRpcError;
      return 32;
    },
  });

  const response = await handler(new Request("http://localhost/api/internal/generation-worker/schema-check"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    supabaseProjectRef: "cazmezhpanwdjgsqugzr",
    serviceRoleCredentialConfigured: true,
    rpc: { success: true, schemaVersion: 32 },
  });
});

test("RPC failures return sanitized Postgres/PostgREST error details", async () => {
  const handler = createWorkerSchemaDiagnosticHandler({
    ...baseDependencies,
    readSchemaVersion: async (_client, onRpcError) => {
      onRpcError({
        code: "42501",
        message: "permission denied; Bearer eyJheader.payload.signature and sb_secret_sensitive",
      });
      return null;
    },
  });

  const response = await handler(new Request("http://localhost/api/internal/generation-worker/schema-check"));
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    supabaseProjectRef: "cazmezhpanwdjgsqugzr",
    serviceRoleCredentialConfigured: true,
    rpc: {
      success: false,
      errorCode: "42501",
      errorMessage: "permission denied; Bearer [redacted] and [redacted]",
    },
  });
});

test("route requires Railway runtime plus constant-time worker authentication", () => {
  assert.match(route, /isAuthorizedWorkerSchemaDiagnostic\(request, process\.env\)/);
  assert.match(route, /createSupabaseWorkerClient/);
  assert.match(route, /generationWorkerSchemaVersion/);
  assert.doesNotMatch(route, /runGenerationWorkerOnce|claimWorkerJob/);
  assert.doesNotMatch(route, /console\.(log|error|warn)/);
});

test("valid worker bearer is accepted only from the self-hosted runtime", () => {
  const request = new Request("http://localhost/api/internal/generation-worker/schema-check", {
    headers: { authorization: "Bearer expected-secret" },
  });
  const env = {
    NODE_ENV: "production",
    MAVLY_GENERATION_WORKER_EXECUTION: "runtime",
    CRON_SECRET: "expected-secret",
  };
  assert.equal(isAuthorizedWorkerSchemaDiagnostic(request, env), true);
  assert.equal(
    isAuthorizedWorkerSchemaDiagnostic(request, { ...env, VERCEL_ENV: "production" }),
    false,
  );
  assert.equal(isAuthorizedWorkerSchemaDiagnostic(request, { ...env, CRON_SECRET: "" }), false);
});

test("proxy session exception is exact and the route still authenticates itself", () => {
  assert.equal(
    apiSessionDecision("/api/internal/generation-worker/schema-check", false),
    "allow",
  );
  assert.equal(
    apiSessionDecision("/api/internal/generation-worker/schema-check/extra", false),
    "unauthenticated",
  );
});

test("diagnostic error sanitizer removes credentials and bounds provider text", () => {
  const safe = safeWorkerSchemaError({
    code: "42501",
    message: `Authorization: Bearer abcdef SUPABASE_SERVICE_ROLE_KEY=opaque sha256:123456789abc ${"x".repeat(400)}`,
  });
  assert.equal(safe.code, "42501");
  assert.equal(safe.message.includes("abcdef"), false);
  assert.equal(safe.message.includes("opaque"), false);
  assert.equal(safe.message.includes("123456789abc"), false);
  assert.equal(safe.message.length <= 240, true);
});
