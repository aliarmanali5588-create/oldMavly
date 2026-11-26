import { test } from "node:test";
import assert from "node:assert/strict";

import {
  RAILWAY_API_URL,
  verifyServiceVariables,
} from "../src/lib/hosting/railway/client";
import type { RailwayConfig } from "../src/lib/hosting/railway/config";

test("Railway variable verification returns only names whose exact values differ", async () => {
  const originalFetch = globalThis.fetch;
  const config: RailwayConfig = {
    enabled: true,
    token: "test-token",
    workspaceId: "test-workspace",
    restriction: new Set(["test-project"]),
    problem: null,
  };
  globalThis.fetch = (async (input, init) => {
    assert.equal(String(input), RAILWAY_API_URL);
    assert.equal(init?.redirect, "error");
    return new Response(
      JSON.stringify({
        data: {
          variables: {
            DATABASE_URL: "provider-value-must-not-leak",
            PORT: "3000",
          },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const result = await verifyServiceVariables(config, {
      projectId: "test-project",
      environmentId: "test-environment",
      serviceId: "test-service",
      variables: { DATABASE_URL: "expected-secret", PORT: "8080", NODE_ENV: "production" },
    });

    assert.deepEqual(result, ["DATABASE_URL", "NODE_ENV", "PORT"]);
    assert.equal(JSON.stringify(result).includes("provider-value-must-not-leak"), false);
    assert.equal(JSON.stringify(result).includes("expected-secret"), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
