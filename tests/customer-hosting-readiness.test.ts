import { test } from "node:test";
import assert from "node:assert/strict";

import {
  checkManagedBackendPublishReadiness,
  hasDirectDatabaseReference,
} from "../src/lib/hosting/customer-hosting/managed-backend-readiness";
import { customerSiteProbeFailure } from "../src/lib/hosting/customer-hosting/site-health";
import { APP_DATA_MODEL_VERSION } from "../src/lib/managed-backend/model";
import type { ManagedBackendStatusRow } from "../src/lib/managed-backend/store";

const readyBackend: ManagedBackendStatusRow = {
  status: "ready",
  registryId: "registry-id",
  projectCreatedAt: "2025-01-01T00:00:00.000Z",
  regionId: "region-id",
  dataModel: {
    version: APP_DATA_MODEL_VERSION,
    tables: [],
    resources: [],
    auth: { required: false, allowSignup: false },
  },
  authRequired: false,
  connectionVerified: true,
  schemaVerified: true,
  migrationStepCount: 1,
  gatewayConfigured: true,
  gatewayOrigin: "https://mavly.example",
  errorCode: null,
  lastStep: null,
  updatedAt: "2025-01-01T00:00:00.000Z",
};

test("projects that do not use the managed data API need no backend gate", () => {
  assert.deepEqual(
    checkManagedBackendPublishReadiness({
      projectId: "sample-project",
      files: [{ path: "app/page.tsx", content: "export default function Page() { return <main />; }" }],
      backend: null,
      configuredGatewayReady: false,
      configuredGatewayOrigin: null,
    }),
    { required: false },
  );
});

test("a data API project publishes only with its fully verified backend and matching gateway", () => {
  assert.deepEqual(
    checkManagedBackendPublishReadiness({
      projectId: "sample-project",
      files: [{ path: "app/page.tsx", content: "const endpoint = '/api/app/v1/apps/sample-project/data/items';" }],
      backend: readyBackend,
      configuredGatewayReady: true,
      configuredGatewayOrigin: "https://mavly.example",
    }),
    { required: true, ok: true },
  );
});

test("missing or unverified managed backends block a data API deployment", () => {
  for (const backend of [null, { ...readyBackend, schemaVerified: false }]) {
    const result = checkManagedBackendPublishReadiness({
      projectId: "sample-project",
      files: [{ path: "app/page.tsx", content: "const endpoint = '/api/app/v1/apps/sample-project/data/items';" }],
      backend,
      configuredGatewayReady: true,
      configuredGatewayOrigin: "https://mavly.example",
    });
    assert.equal(result.required, true);
    assert.equal(result.ok, false);
    if (result.required && !result.ok) assert.equal(result.reason, "backend_not_ready");
  }
});

test("cross-project data API references and a changed gateway origin are refused", () => {
  const crossProject = checkManagedBackendPublishReadiness({
    projectId: "sample-project",
    files: [{ path: "app/page.tsx", content: "fetch('/api/app/v1/apps/another-project/data/items');" }],
    backend: readyBackend,
    configuredGatewayReady: true,
    configuredGatewayOrigin: "https://mavly.example",
  });
  assert.deepEqual(crossProject, {
    required: true,
    ok: false,
    reason: "cross_project_reference",
  });

  const originMismatch = checkManagedBackendPublishReadiness({
    projectId: "sample-project",
    files: [{ path: "app/page.tsx", content: "fetch('/api/app/v1/apps/sample-project/data/items');" }],
    backend: readyBackend,
    configuredGatewayReady: true,
    configuredGatewayOrigin: "https://new-mavly.example",
  });
  assert.deepEqual(originMismatch, {
    required: true,
    ok: false,
    reason: "gateway_origin_mismatch",
  });

  const unavailableGateway = checkManagedBackendPublishReadiness({
    projectId: "sample-project",
    files: [{ path: "app/page.tsx", content: "fetch('/api/app/v1/apps/sample-project/data/items');" }],
    backend: readyBackend,
    configuredGatewayReady: false,
    configuredGatewayOrigin: "https://mavly.example",
  });
  assert.deepEqual(unavailableGateway, {
    required: true,
    ok: false,
    reason: "gateway_configuration_unavailable",
  });
});

test("direct database credentials are rejected from code but ignored in Markdown", () => {
  assert.equal(
    hasDirectDatabaseReference([
      { path: "app/api/route.ts", content: "process.env.DATABASE_URL" },
    ]),
    true,
  );
  assert.equal(
    hasDirectDatabaseReference([
      { path: "README.md", content: "DATABASE_URL is not used by this project." },
    ]),
    false,
  );
});

test("the public HTTPS probe accepts successful responses and same-host redirects only", () => {
  assert.equal(customerSiteProbeFailure(200, null, "https://sample-project.mavly.xyz"), null);
  assert.equal(customerSiteProbeFailure(302, "/login", "https://sample-project.mavly.xyz"), null);
  assert.match(
    customerSiteProbeFailure(302, "https://outside.example/login", "https://sample-project.mavly.xyz") ?? "",
    /outside its own HTTPS hostname/,
  );
  assert.match(
    customerSiteProbeFailure(503, null, "https://sample-project.mavly.xyz") ?? "",
    /HTTP 503/,
  );
});
