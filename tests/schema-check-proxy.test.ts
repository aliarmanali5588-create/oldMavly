import { test } from "node:test";
import assert from "node:assert/strict";

import {
  createSchemaCheckProxyHandler,
  SCHEMA_CHECK_TIMEOUT_MS,
} from "../workers/schema-check-proxy.mjs";

const SERVICE_ROLE_CREDENTIAL = {
  format: "legacy_jwt",
  roleClaim: "service_role",
  authorizationHeaderMode: "bearer",
} as const;

interface ResponseStub {
  status: number;
  headers: Record<string, string>;
  body: string;
  writeHead(status: number, headers: Record<string, string>): void;
  end(body?: string): void;
}

function responseStub(): ResponseStub {
  return {
    status: 0,
    headers: {},
    body: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body = "") {
      this.body = body;
    },
  };
}

function requestStub(headers: Record<string, string> = {}) {
  return { headers };
}

function createHandler(overrides = {}) {
  return createSchemaCheckProxyHandler({
    getSecret: () => "test-cron-secret",
    getMode: () => "runtime",
    isChildReady: () => true,
    internalOrigin: "http://127.0.0.1:3100",
    ...overrides,
  });
}

test("schema proxy authenticates in constant time before calling the child", async () => {
  let fetchCalled = false;
  const handler = createHandler({
    fetchImpl: async () => {
      fetchCalled = true;
      return new Response("{}");
    },
  });
  const response = responseStub();

  await handler(requestStub({ authorization: "Bearer wrong" }), response);

  assert.equal(response.status, 401);
  assert.equal(response.body, "");
  assert.equal(fetchCalled, false);
});

test("schema proxy refuses remote mode and a child that is not ready", async () => {
  for (const overrides of [
    { getMode: () => "remote" },
    { isChildReady: () => false },
  ]) {
    let fetchCalled = false;
    const handler = createHandler({
      fetchImpl: async () => {
        fetchCalled = true;
        return new Response("{}");
      },
      ...overrides,
    });
    const response = responseStub();

    await handler(requestStub({ authorization: "Bearer test-cron-secret" }), response);

    assert.equal(response.status, 503);
    assert.equal(fetchCalled, false);
    assert.match(response.body, /"success":false/);
  }
});

test("schema proxy uses a strict 12-second abort timeout", async () => {
  assert.equal(SCHEMA_CHECK_TIMEOUT_MS, 12_000);
  const handler = createHandler({
    timeoutMs: 5,
    fetchImpl: async (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      }),
  });
  const response = responseStub();

  await handler(requestStub({ authorization: "Bearer test-cron-secret" }), response);

  assert.equal(response.status, 502);
  assert.match(response.body, /timed out/);
});

test("schema proxy preserves safe upstream errors without forwarding arbitrary headers", async () => {
  let calledUrl: string | undefined;
  let calledOptions: RequestInit | undefined;
  const handler = createHandler({
    fetchImpl: async (url, options) => {
      calledUrl = String(url);
      calledOptions = options;
      return new Response(
        JSON.stringify({
          supabaseProjectRef: "cazmezhpanwdjgsqugzr",
          serviceRoleCredentialPresent: true,
          serviceRoleCredential: {
            ...SERVICE_ROLE_CREDENTIAL,
            email: "private@example.test",
            token: "must-never-appear",
          },
          rpc: {
            success: false,
            errorCode: "42501",
            errorMessage: "Bearer must-never-appear",
          },
          authorization: "must-never-appear",
        }),
        { status: 502, headers: { "x-secret": "must-never-appear" } },
      );
    },
  });
  const response = responseStub();

  await handler(
    requestStub({
      authorization: "Bearer test-cron-secret",
      cookie: "must-not-forward",
      "x-private": "must-not-forward",
    }),
    response,
  );

  assert.equal(
    calledUrl,
    "http://127.0.0.1:3100/api/internal/generation-worker/schema-check",
  );
  assert.deepEqual(calledOptions.headers, { authorization: "Bearer test-cron-secret" });
  assert.equal(response.status, 502);
  assert.equal(response.headers["x-secret"], undefined);
  assert.deepEqual(JSON.parse(response.body), {
    supabaseProjectRef: "cazmezhpanwdjgsqugzr",
    serviceRoleCredentialPresent: true,
    serviceRoleCredential: SERVICE_ROLE_CREDENTIAL,
    rpc: {
      success: false,
      errorCode: "42501",
      errorMessage: "PostgreSQL denied execution of the schema marker RPC.",
    },
  });
  assert.equal(response.body.includes("must-never-appear"), false);
  assert.equal(response.body.includes("private@example.test"), false);
});

test("schema proxy strips upstream extras from a successful response", async () => {
  const handler = createHandler({
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          supabaseProjectRef: "cazmezhpanwdjgsqugzr",
          serviceRoleCredentialPresent: true,
          serviceRoleCredential: SERVICE_ROLE_CREDENTIAL,
          rpc: { success: true, schemaVersion: 32, apiKey: "must-never-appear" },
          credentialFingerprint: "must-never-appear",
        }),
        { status: 200 },
      ),
  });
  const response = responseStub();

  await handler(requestStub({ authorization: "Bearer test-cron-secret" }), response);

  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), {
    supabaseProjectRef: "cazmezhpanwdjgsqugzr",
    serviceRoleCredentialPresent: true,
    serviceRoleCredential: SERVICE_ROLE_CREDENTIAL,
    rpc: { success: true, schemaVersion: 32 },
  });
  assert.equal(response.body.includes("must-never-appear"), false);
});

test("schema proxy rejects malformed or status-inconsistent upstream responses", async () => {
  for (const { upstreamResponse, expectedStatus } of [
    {
      upstreamResponse: new Response("raw database error must-never-appear", {
        status: 200,
      }),
      expectedStatus: 502,
    },
    {
      upstreamResponse: new Response(
        JSON.stringify({
          supabaseProjectRef: "cazmezhpanwdjgsqugzr",
          serviceRoleCredentialPresent: true,
          serviceRoleCredential: SERVICE_ROLE_CREDENTIAL,
          rpc: { success: true, schemaVersion: 32 },
        }),
        { status: 503 },
      ),
      expectedStatus: 503,
    },
    {
      upstreamResponse: new Response(
        JSON.stringify({
          supabaseProjectRef: "cazmezhpanwdjgsqugzr",
          serviceRoleCredentialPresent: true,
          serviceRoleCredential: {
            ...SERVICE_ROLE_CREDENTIAL,
            roleClaim: "private_token_value",
          },
          rpc: {
            success: false,
            errorCode: "42501",
            errorMessage: "private database detail",
          },
        }),
        { status: 502 },
      ),
      expectedStatus: 502,
    },
    {
      upstreamResponse: new Response(
        JSON.stringify({
          supabaseProjectRef: "cazmezhpanwdjgsqugzr",
          serviceRoleCredentialPresent: true,
          serviceRoleCredential: {
            format: "malformed_jwt",
            roleClaim: "service_role",
            authorizationHeaderMode: "bearer",
          },
          rpc: { success: false, errorCode: "42501", errorMessage: "ignored" },
        }),
        { status: 502 },
      ),
      expectedStatus: 502,
    },
  ]) {
    const handler = createHandler({
      fetchImpl: async () => upstreamResponse,
    });
    const response = responseStub();

    await handler(
      requestStub({ authorization: "Bearer test-cron-secret" }),
      response,
    );

    assert.equal(response.status, expectedStatus);
    assert.equal(response.body.includes("must-never-appear"), false);
    assert.equal(response.body.includes("private_token_value"), false);
    assert.equal(response.body.includes("private database detail"), false);
    assert.deepEqual(JSON.parse(response.body), {
      supabaseProjectRef: null,
      serviceRoleCredentialPresent: null,
      serviceRoleCredential: null,
      rpc: {
        success: false,
        errorCode: "UNKNOWN",
        errorMessage: "The diagnostic response could not be validated.",
      },
    });
  }
});
