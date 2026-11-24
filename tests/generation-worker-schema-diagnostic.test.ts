import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
  createWorkerSchemaDiagnosticHandler,
  inspectWorkerCredential,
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
const supervisor = readFileSync(
  new URL("../workers/supervisor.mjs", import.meta.url),
  "utf8",
);

const SERVICE_ROLE_CREDENTIAL = {
  format: "legacy_jwt",
  roleClaim: "service_role",
  authorizationHeaderMode: "bearer",
} as const;

const baseDependencies = {
  isAuthorized: () => true,
  projectRef: () => "cazmezhpanwdjgsqugzr",
  serviceRoleCredentialPresent: () => true,
  credential: () => SERVICE_ROLE_CREDENTIAL,
  createClient: () => ({ client: "worker" }),
};

test("unauthorized diagnostic requests return no details and do not call Supabase", async () => {
  let clientCreated = false;
  const env = {
    NODE_ENV: "production",
    MAVLY_GENERATION_WORKER_EXECUTION: "runtime",
    RAILWAY_PROJECT_ID: "project",
    RAILWAY_ENVIRONMENT_ID: "environment",
    RAILWAY_SERVICE_ID: "service",
    RAILWAY_DEPLOYMENT_ID: "deployment",
    CRON_SECRET: "expected-secret",
  };
  const handler = createWorkerSchemaDiagnosticHandler({
    ...baseDependencies,
    isAuthorized: (request) => isAuthorizedWorkerSchemaDiagnostic(request, env),
    createClient: () => {
      clientCreated = true;
      return { client: "worker" };
    },
    readSchemaVersion: async () => 71,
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
      return 71;
    },
  });

  const response = await handler(new Request("http://localhost/api/internal/generation-worker/schema-check"));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    supabaseProjectRef: "cazmezhpanwdjgsqugzr",
    serviceRoleCredentialPresent: true,
    serviceRoleCredential: SERVICE_ROLE_CREDENTIAL,
    rpc: { success: true, schemaVersion: 71 },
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
    serviceRoleCredentialPresent: true,
    serviceRoleCredential: SERVICE_ROLE_CREDENTIAL,
    rpc: {
      success: false,
      errorCode: "42501",
      errorMessage: "PostgreSQL denied execution of the schema marker RPC.",
    },
  });
});

test("unexpected RPC rejection returns a fixed error without leaking its message", async () => {
  const handler = createWorkerSchemaDiagnosticHandler({
    ...baseDependencies,
    readSchemaVersion: async () => {
      throw new Error("Authorization: Bearer private-token");
    },
  });

  const response = await handler(
    new Request("http://localhost/api/internal/generation-worker/schema-check"),
  );
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), {
    supabaseProjectRef: "cazmezhpanwdjgsqugzr",
    serviceRoleCredentialPresent: true,
    serviceRoleCredential: SERVICE_ROLE_CREDENTIAL,
    rpc: {
      success: false,
      errorCode: "UNKNOWN",
      errorMessage: "The schema marker RPC failed.",
    },
  });
});

test("credential presence and format do not claim a privileged database role", async () => {
  const handler = createWorkerSchemaDiagnosticHandler({
    ...baseDependencies,
    credential: () => ({
      format: "supabase_publishable_key",
      roleClaim: null,
      authorizationHeaderMode: "omitted",
    }),
    readSchemaVersion: async (_client, onRpcError) => {
      onRpcError({ code: "42501", message: "private database detail" });
      return null;
    },
  });

  const response = await handler(
    new Request("http://localhost/api/internal/generation-worker/schema-check"),
  );
  const body = await response.json();
  assert.equal(response.status, 502);
  assert.equal(body.serviceRoleCredentialPresent, true);
  assert.deepEqual(body.serviceRoleCredential, {
    format: "supabase_publishable_key",
    roleClaim: null,
    authorizationHeaderMode: "omitted",
  });
  assert.equal(body.rpc.success, false);
});

test("route requires Railway runtime plus constant-time worker authentication", () => {
  assert.match(route, /isAuthorizedWorkerSchemaDiagnostic\(request, process\.env\)/);
  assert.match(route, /createSupabaseWorkerClient/);
  assert.match(route, /inspectWorkerCredential\(process\.env\[SERVICE_ROLE_ENV\]\)/);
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
    RAILWAY_PROJECT_ID: "project",
    RAILWAY_ENVIRONMENT_ID: "environment",
    RAILWAY_SERVICE_ID: "service",
    RAILWAY_DEPLOYMENT_ID: "deployment",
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

test("the supervisor diagnostic targets only the loopback Next child", () => {
  assert.match(supervisor, /"-H", "127\.0\.0\.1", "-p", String\(config\.internalPort\)/);
  assert.match(supervisor, /rawInternalPort \|\| new URL\(DEFAULT_INTERNAL_ORIGIN\)\.port \|\| "3100"/);
  assert.match(supervisor, /"\/schema-check": schemaCheckHandler/);
});

test("credential diagnostics expose only recognized format, JWT role and header mode", () => {
  const legacyJwt = (claims: Record<string, unknown>) =>
    [
      Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url"),
      Buffer.from(JSON.stringify(claims)).toString("base64url"),
      Buffer.from("signature").toString("base64url"),
    ].join(".");
  const serviceRoleJwt = legacyJwt({
    role: "service_role",
    email: "private@example.test",
  });
  const anonJwt = legacyJwt({ role: "anon", sub: "private-subject" });

  const serviceRole = inspectWorkerCredential(serviceRoleJwt);
  assert.deepEqual(serviceRole, {
    format: "legacy_jwt",
    roleClaim: "service_role",
    authorizationHeaderMode: "bearer",
  });

  const anon = inspectWorkerCredential(anonJwt);
  assert.deepEqual(anon, {
    format: "legacy_jwt",
    roleClaim: "anon",
    authorizationHeaderMode: "bearer",
  });

  const secretKey = inspectWorkerCredential("sb_secret_FAKE_NOT_A_REAL_KEY");
  assert.deepEqual(secretKey, {
    format: "supabase_secret_key",
    roleClaim: null,
    authorizationHeaderMode: "omitted",
  });

  const publishableKey = inspectWorkerCredential("sb_publishable_FAKE_NOT_A_REAL_KEY");
  assert.deepEqual(publishableKey, {
    format: "supabase_publishable_key",
    roleClaim: null,
    authorizationHeaderMode: "omitted",
  });
  assert.deepEqual(inspectWorkerCredential("sb_temp_FAKE_NOT_A_REAL_KEY"), {
    format: "opaque_other",
    roleClaim: null,
    authorizationHeaderMode: "bearer",
  });

  assert.deepEqual(inspectWorkerCredential("header.not-json.signature"), {
    format: "malformed_jwt",
    roleClaim: null,
    authorizationHeaderMode: "bearer",
  });

  const unexpectedRole = legacyJwt({
    role: "private_token_value",
    email: "private@example.test",
  });
  assert.deepEqual(inspectWorkerCredential(unexpectedRole), {
    format: "legacy_jwt",
    roleClaim: "other",
    authorizationHeaderMode: "bearer",
  });
  assert.equal(JSON.stringify(serviceRole).includes("private@example.test"), false);
  assert.equal(JSON.stringify(anon).includes("private-subject"), false);
});

test("diagnostic error mapping never returns provider message or secret-like text", () => {
  const safe = safeWorkerSchemaError({
    code: "42501",
    message: `Authorization: Bearer abcdef SUPABASE_SERVICE_ROLE_KEY=opaque sha256:123456789abc ${"x".repeat(400)}`,
  });
  assert.equal(safe.code, "42501");
  assert.equal(safe.message, "PostgreSQL denied execution of the schema marker RPC.");
  assert.equal(safe.message.includes("abcdef"), false);
  assert.equal(safe.message.includes("opaque"), false);
  assert.equal(safe.message.includes("123456789abc"), false);
  assert.equal(
    safeWorkerSchemaError({ code: "token", message: "private value" }).code,
    "UNKNOWN",
  );
});
