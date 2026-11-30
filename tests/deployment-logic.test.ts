import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildDeploymentManifest,
  computeSourceHash,
  isDeploymentManifest,
  manifestMatchesSource,
} from "../src/lib/deployment/deployment-manifest";
import {
  buildHistoryPage,
  decodeHistoryCursor,
  encodeHistoryCursor,
  hasInFlightAttempt,
  lastKnownGood,
} from "../src/lib/deployment/deployment-history";
import type { DeploymentAttemptView } from "../src/lib/vcaas-types";
import {
  deriveDomainStatus,
  isSslActive,
  primaryDomain,
  toDeploymentDomains,
  validateDomainAttachment,
  type DeploymentDomain,
} from "../src/lib/deployment/deployment-domains";
import {
  deploymentErrorCodes,
  deploymentErrorPayload,
  deploymentErrorResponse,
  isKnownDeploymentErrorCode,
} from "../src/lib/deployment/deployment-errors";
import {
  availableOperations,
  operationExplanation,
} from "../src/lib/deployment/deployment-rollback";
import {
  healthStatusAcceptable,
  isProductionReady,
  parseHealthBody,
  probeDeploymentHealth,
} from "../src/lib/deployment/deployment-health";
import {
  canCreateEnvironment,
  canDeleteEnvironment,
  parseEnvironmentType,
  providerEnvironmentName,
} from "../src/lib/deployment/deployment-environments";
import { readDeploymentConfig } from "../src/lib/deployment/deployment-config";
import {
  validateDeploymentSource,
  validateEnvKey,
  validateHostnameSyntax,
} from "../src/lib/deployment/deployment-validation";

// ── Manifest ────────────────────────────────────────────────────────────────

const FILES = [
  { path: "package.json", content: '{"name":"app"}' },
  { path: "app/page.tsx", content: "export default function Page(){return null}" },
];

test("the source hash is independent of file order", () => {
  const forward = computeSourceHash(FILES);
  const reversed = computeSourceHash([...FILES].reverse());
  assert.equal(forward, reversed);
  assert.match(forward, /^[a-f0-9]{64}$/);
});

test("a rename changes the hash even when the bytes are identical", () => {
  const renamed = [{ path: "app/other.tsx", content: FILES[1].content }, FILES[0]];
  assert.notEqual(computeSourceHash(FILES), computeSourceHash(renamed));
});

test("a content change changes the hash", () => {
  const edited = [FILES[0], { path: FILES[1].path, content: FILES[1].content + " " }];
  assert.notEqual(computeSourceHash(FILES), computeSourceHash(edited));
});

test("a manifest records what was deployed, not just a commit", () => {
  const manifest = buildDeploymentManifest({
    projectId: "p1",
    environment: "production",
    framework: "next-app-router",
    buildCommand: "npm run build",
    startCommand: "npm start",
    files: FILES,
    sourceRevision: "abc123",
    now: () => Date.parse("2026-11-30T12:00:00.000Z"),
  });
  assert.equal(manifest.version, 1);
  assert.equal(manifest.fileCount, 2);
  assert.equal(manifest.totalBytes, Buffer.byteLength(FILES[0].content) + Buffer.byteLength(FILES[1].content));
  assert.equal(manifest.sourceRevision, "abc123");
  assert.equal(manifest.createdAt, "2026-11-30T12:00:00.000Z");
  assert.equal(isDeploymentManifest(manifest), true);
});

test("a malformed stored manifest is refused", () => {
  assert.equal(isDeploymentManifest(null), false);
  assert.equal(isDeploymentManifest({}), false);
  assert.equal(isDeploymentManifest({ version: 2 }), false);
  const valid = buildDeploymentManifest({
    projectId: "p1",
    environment: "production",
    framework: "next-app-router",
    buildCommand: "npm run build",
    startCommand: "npm start",
    files: FILES,
  });
  // A hash that is not a 64-char hex string is not a hash.
  assert.equal(isDeploymentManifest({ ...valid, sourceHash: "not-a-hash" }), false);
});

test("manifest comparison detects source drift before a redeploy", () => {
  const manifest = buildDeploymentManifest({
    projectId: "p1",
    environment: "production",
    framework: "next-app-router",
    buildCommand: "npm run build",
    startCommand: "npm start",
    files: FILES,
  });
  assert.equal(manifestMatchesSource(manifest, FILES).matches, true);
  const drifted = manifestMatchesSource(manifest, [
    FILES[0],
    { path: FILES[1].path, content: "changed" },
  ]);
  assert.equal(drifted.matches, false);
  assert.match(drifted.reason ?? "", /changed since this deployment/i);
});

// ── History ─────────────────────────────────────────────────────────────────

function attempt(overrides: Partial<DeploymentAttemptView> = {}): DeploymentAttemptView {
  return {
    id: "a1",
    lifecycle: "ready",
    attempt: 1,
    sourceCommitSha: "abcdef1234567890",
    startedAt: "2026-11-30T10:00:00.000Z",
    finishedAt: "2026-11-30T10:05:00.000Z",
    errorCode: null,
    errorSummary: null,
    dnsStatus: "VALID",
    certificateStatus: "ISSUED",
    ...overrides,
  };
}

const HISTORY_CONTEXT = {
  environment: "production",
  provider: "railway",
  deploymentUrl: "https://app.example.com",
};

test("history is newest-first and carries a real duration", () => {
  const page = buildHistoryPage([attempt()], {}, HISTORY_CONTEXT);
  assert.equal(page.count, 1);
  const entry = page.entries[0];
  assert.equal(entry.state, "active");
  assert.equal(entry.version, "abcdef1");
  assert.equal(entry.durationMs, 5 * 60 * 1000);
  assert.equal(entry.deploymentUrl, "https://app.example.com");
});

test("an unfinished attempt has no duration rather than a zero", () => {
  const page = buildHistoryPage([attempt({ finishedAt: null })], {}, HISTORY_CONTEXT);
  assert.equal(page.entries[0].durationMs, null);
});

test("a failed attempt keeps its failure code and summary", () => {
  const page = buildHistoryPage(
    [attempt({ lifecycle: "failed", errorCode: "RAILWAY_DEPLOY_FAILED", errorSummary: "build exited 1" })],
    {},
    HISTORY_CONTEXT,
  );
  assert.equal(page.entries[0].state, "failed");
  assert.equal(page.entries[0].failureCode, "RAILWAY_DEPLOY_FAILED");
  assert.equal(page.entries[0].failureSummary, "build exited 1");
});

test("history paginates with a cursor and does not repeat a row", () => {
  const attempts = [
    attempt({ id: "a3", startedAt: "2026-11-30T12:00:00.000Z" }),
    attempt({ id: "a2", startedAt: "2026-11-30T11:00:00.000Z" }),
    attempt({ id: "a1", startedAt: "2026-11-30T10:00:00.000Z" }),
  ];
  const first = buildHistoryPage(attempts, { limit: 2 }, HISTORY_CONTEXT);
  assert.equal(first.count, 2);
  assert.equal(first.hasMore, true);
  assert.notEqual(first.nextCursor, null);

  const second = buildHistoryPage(
    attempts,
    { limit: 2, cursor: first.nextCursor },
    HISTORY_CONTEXT,
  );
  assert.equal(second.count, 1);
  assert.equal(second.hasMore, false);
  assert.equal(second.nextCursor, null);
  // The cursor row itself is not repeated.
  assert.equal(second.entries[0].id, "a1");
  const ids = [...first.entries, ...second.entries].map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("a malformed cursor is ignored rather than crashing the page", () => {
  assert.equal(decodeHistoryCursor("not-base64!!"), null);
  assert.equal(decodeHistoryCursor(Buffer.from("no-separator").toString("base64url")), null);
  assert.equal(
    decodeHistoryCursor(Buffer.from("not-a-date|a1").toString("base64url")),
    null,
  );
  const page = buildHistoryPage([attempt()], { cursor: "garbage" }, HISTORY_CONTEXT);
  assert.equal(page.count, 1);
});

test("a cursor round-trips", () => {
  const cursor = encodeHistoryCursor({ startedAt: "2026-11-30T10:00:00.000Z", id: "a1" });
  assert.deepEqual(decodeHistoryCursor(cursor), {
    startedAt: "2026-11-30T10:00:00.000Z",
    id: "a1",
  });
});

test("history filters by state and by date window", () => {
  const attempts = [
    attempt({ id: "a2", lifecycle: "failed", startedAt: "2026-11-30T12:00:00.000Z" }),
    attempt({ id: "a1", lifecycle: "ready", startedAt: "2026-11-01T10:00:00.000Z" }),
  ];
  assert.equal(buildHistoryPage(attempts, { state: "failed" }, HISTORY_CONTEXT).count, 1);
  assert.equal(
    buildHistoryPage(attempts, { since: "2026-11-15T00:00:00.000Z" }, HISTORY_CONTEXT).count,
    1,
  );
  assert.equal(
    buildHistoryPage(attempts, { until: "2026-11-15T00:00:00.000Z" }, HISTORY_CONTEXT).count,
    1,
  );
});

test("last known good requires ready, not merely built", () => {
  const attempts = [
    attempt({ id: "a3", lifecycle: "failed" }),
    attempt({ id: "a2", lifecycle: "building" }),
    attempt({ id: "a1", lifecycle: "ready" }),
  ];
  assert.equal(lastKnownGood(attempts)?.id, "a1");
  assert.equal(lastKnownGood([attempt({ lifecycle: "failed" })]), null);
});

test("an in-flight attempt is detected so a second publish can be refused", () => {
  assert.equal(hasInFlightAttempt([attempt({ lifecycle: "building" })]), true);
  assert.equal(hasInFlightAttempt([attempt({ lifecycle: "ready" })]), false);
  assert.equal(hasInFlightAttempt([attempt({ lifecycle: "failed" })]), false);
});

// ── Domains ─────────────────────────────────────────────────────────────────

test("a domain is active only when ownership, DNS and the certificate all pass", () => {
  assert.equal(
    deriveDomainStatus({ ownershipVerified: true, dnsStatus: "VALID", certificateStatus: "ISSUED" })
      .status,
    "active",
  );
  // Ownership alone is not enough.
  assert.equal(
    deriveDomainStatus({ ownershipVerified: true, dnsStatus: "VALID", certificateStatus: "PENDING" })
      .status,
    "pending_certificate",
  );
  // A CNAME is not ownership.
  assert.equal(
    deriveDomainStatus({ ownershipVerified: false, dnsStatus: "VALID", certificateStatus: "ISSUED" })
      .status,
    "pending_ownership",
  );
  assert.equal(
    deriveDomainStatus({ ownershipVerified: true, dnsStatus: "MISSING", certificateStatus: "ISSUED" })
      .status,
    "pending_dns",
  );
});

test("every non-active domain status carries a next step", () => {
  const cases = [
    { ownershipVerified: false, dnsStatus: null, certificateStatus: null },
    { ownershipVerified: true, dnsStatus: "MISSING", certificateStatus: null },
    { ownershipVerified: true, dnsStatus: "VALID", certificateStatus: "PENDING" },
    { ownershipVerified: true, dnsStatus: "VALID", certificateStatus: "ISSUED", readiness: "failed" },
  ];
  for (const input of cases) {
    const result = deriveDomainStatus(input);
    assert.notEqual(result.status, "active");
    assert.equal(typeof result.nextStep, "string");
    assert.ok((result.nextStep ?? "").length > 10);
  }
  assert.equal(
    deriveDomainStatus({ ownershipVerified: true, dnsStatus: "VALID", certificateStatus: "ISSUED" })
      .nextStep,
    null,
  );
});

test("SSL is never reported active without a proven domain and an issued certificate", () => {
  const base: DeploymentDomain = {
    hostname: "app.example.com",
    ownershipVerified: true,
    dnsStatus: "VALID",
    certificateStatus: "ISSUED",
    status: "active",
    isPrimary: true,
    nextStep: null,
  };
  assert.equal(isSslActive(base), true);
  assert.equal(isSslActive({ ...base, ownershipVerified: false }), false);
  assert.equal(isSslActive({ ...base, certificateStatus: "PENDING" }), false);
  assert.equal(isSslActive({ ...base, certificateStatus: null }), false);
});

test("the wire domain list is shaped without inventing state", () => {
  const domains = toDeploymentDomains(
    [
      { hostname: "app.example.com", ownership: "verified", readiness: "live", dnsStatus: "VALID", certificateStatus: "ISSUED" },
      { hostname: "old.example.com", ownership: "pending", readiness: "pending", dnsStatus: null, certificateStatus: null },
    ],
    "app.example.com",
  );
  assert.equal(domains[0].status, "active");
  assert.equal(domains[0].isPrimary, true);
  assert.equal(domains[1].status, "pending_ownership");
  assert.equal(domains[1].isPrimary, false);
  assert.equal(primaryDomain(domains)?.hostname, "app.example.com");
});

test("a hostname attachment is refused with a specific reason", () => {
  assert.equal(
    validateDomainAttachment({
      hostname: "not a hostname",
      existing: [],
      platformSuffix: "mavly.app",
      maxDomains: 5,
    }).allowed,
    false,
  );
  const platformOwned = validateDomainAttachment({
    hostname: "foo.mavly.app",
    existing: [],
    platformSuffix: "mavly.app",
    maxDomains: 5,
  });
  assert.equal(platformOwned.allowed, false);
  assert.equal(platformOwned.issue?.code, "HOSTNAME_PLATFORM_OWNED");

  const existing: DeploymentDomain[] = [
    {
      hostname: "app.example.com",
      ownershipVerified: true,
      dnsStatus: "VALID",
      certificateStatus: "ISSUED",
      status: "active",
      isPrimary: true,
      nextStep: null,
    },
  ];
  const duplicate = validateDomainAttachment({
    hostname: "app.example.com",
    existing,
    platformSuffix: "mavly.app",
    maxDomains: 5,
  });
  assert.equal(duplicate.issue?.code, "HOSTNAME_DUPLICATE");

  const overLimit = validateDomainAttachment({
    hostname: "new.example.com",
    existing,
    platformSuffix: "mavly.app",
    maxDomains: 1,
  });
  assert.equal(overLimit.issue?.code, "HOSTNAME_LIMIT");

  assert.equal(
    validateDomainAttachment({
      hostname: "new.example.com",
      existing,
      platformSuffix: "mavly.app",
      maxDomains: 5,
    }).allowed,
    true,
  );
});

// ── Errors ──────────────────────────────────────────────────────────────────

test("every authored error code has a stage, a message and a retryable flag", () => {
  for (const code of deploymentErrorCodes()) {
    const payload = deploymentErrorPayload(code);
    assert.equal(payload.code, code);
    assert.ok(payload.message.length > 0, `${code} needs a message`);
    assert.equal(typeof payload.retryable, "boolean");
  }
});

test("an unknown error code still produces a truthful payload with no invented fix", () => {
  const payload = deploymentErrorPayload("SOMETHING_WE_NEVER_AUTHORED");
  assert.equal(payload.stage, "internal");
  assert.equal(payload.fix, null);
  assert.equal(payload.retryable, true);
  assert.equal(isKnownDeploymentErrorCode("SOMETHING_WE_NEVER_AUTHORED"), false);
});

test("the error envelope carries the HTTP status and the details", () => {
  const response = deploymentErrorResponse(409, "NO_ROLLBACK_TARGET");
  assert.equal(response.ok, false);
  assert.equal(response.status, 409);
  assert.equal(response.code, "NO_ROLLBACK_TARGET");
  assert.equal(response.details.stage, "internal");
  assert.equal(response.error, response.details.message);
});

test("a retry-after is only present when it is given", () => {
  assert.equal(deploymentErrorResponse(429, "PROVIDER_RATE_LIMITED").retryAfterSeconds, undefined);
  assert.equal(
    deploymentErrorResponse(429, "PROVIDER_RATE_LIMITED", {}, 30).retryAfterSeconds,
    30,
  );
});

test("a caller-supplied message overrides the catalogue without losing the stage", () => {
  const payload = deploymentErrorPayload("PROVIDER_REJECTED", { message: "Railway said no." });
  assert.equal(payload.message, "Railway said no.");
  assert.equal(payload.stage, "provider");
});

// ── Operations ──────────────────────────────────────────────────────────────

test("rollback is unavailable without a retained target and says why", () => {
  const operations = availableOperations({
    state: "active",
    canRollback: null,
    canRedeploy: true,
    hasRollbackTarget: false,
  });
  const rollback = operations.find((entry) => entry.operation === "rollback");
  assert.equal(rollback?.available, false);
  assert.match(rollback?.reason ?? "", /no previous deployment/i);
});

test("rollback is unavailable when the provider says the image is gone", () => {
  const operations = availableOperations({
    state: "active",
    canRollback: false,
    canRedeploy: true,
    hasRollbackTarget: true,
  });
  const rollback = operations.find((entry) => entry.operation === "rollback");
  assert.equal(rollback?.available, false);
  assert.match(rollback?.reason ?? "", /no longer retains/i);
});

test("an unconfirmed rollback is not offered as available", () => {
  const operations = availableOperations({
    state: "active",
    canRollback: null,
    canRedeploy: true,
    hasRollbackTarget: true,
  });
  assert.equal(operations.find((entry) => entry.operation === "rollback")?.available, false);
});

test("no control is offered while a deployment is in flight", () => {
  const operations = availableOperations({
    state: "building",
    canRollback: true,
    canRedeploy: true,
    hasRollbackTarget: true,
  });
  for (const entry of operations) {
    assert.equal(entry.available, false, `${entry.operation} must be blocked mid-deploy`);
    assert.notEqual(entry.reason, null);
  }
});

test("restart is only offered for a running or stopped deployment", () => {
  const active = availableOperations({
    state: "active",
    canRollback: false,
    canRedeploy: true,
    hasRollbackTarget: false,
  });
  assert.equal(active.find((entry) => entry.operation === "restart")?.available, true);

  const failed = availableOperations({
    state: "failed",
    canRollback: false,
    canRedeploy: true,
    hasRollbackTarget: false,
  });
  assert.equal(failed.find((entry) => entry.operation === "restart")?.available, false);
});

test("the three operations are explained differently", () => {
  const rollback = operationExplanation("rollback");
  const redeploy = operationExplanation("redeploy");
  const restart = operationExplanation("restart");
  assert.notEqual(rollback, redeploy);
  assert.notEqual(redeploy, restart);
  assert.match(rollback, /Nothing is rebuilt/i);
  assert.match(redeploy, /build runs again/i);
  assert.match(restart, /without rebuilding/i);
});

// ── Health ──────────────────────────────────────────────────────────────────

test("only a well-formed health body counts as implementing the contract", () => {
  assert.deepEqual(parseHealthBody('{"status":"ok"}'), { ok: true, status: "ok" });
  assert.deepEqual(parseHealthBody('{"status":"OK"}'), { ok: true, status: "OK" });
  assert.deepEqual(parseHealthBody('{"status":"degraded"}'), { ok: false, status: "degraded" });
  assert.deepEqual(parseHealthBody("not json"), { ok: false, status: null });
  assert.deepEqual(parseHealthBody('{"no":"status"}'), { ok: false, status: null });
  assert.deepEqual(parseHealthBody("[]"), { ok: false, status: null });
  // Oversized bodies are refused rather than parsed.
  assert.deepEqual(parseHealthBody("x".repeat(5_000)), { ok: false, status: null });
});

test("a redirect off the app's own origin is not healthy", () => {
  const origin = "https://app.example.com";
  assert.equal(healthStatusAcceptable(200, null, origin), true);
  assert.equal(healthStatusAcceptable(204, null, origin), true);
  assert.equal(healthStatusAcceptable(301, "https://app.example.com/login", origin), true);
  assert.equal(healthStatusAcceptable(302, "https://evil.example.net/phish", origin), false);
  assert.equal(healthStatusAcceptable(302, null, origin), false);
  assert.equal(healthStatusAcceptable(500, null, origin), false);
  assert.equal(healthStatusAcceptable(404, null, origin), false);
});

test("reduced confidence is not production-ready", () => {
  assert.equal(
    isProductionReady({
      ok: true,
      confidence: "verified",
      probedPath: "/api/health",
      httpStatus: 200,
      message: null,
      checkedAt: "2026-11-30T10:00:00.000Z",
      durationMs: 12,
    }),
    true,
  );
  assert.equal(
    isProductionReady({
      ok: true,
      confidence: "reduced",
      probedPath: "/",
      httpStatus: 200,
      message: "no health contract",
      checkedAt: "2026-11-30T10:00:00.000Z",
      durationMs: 12,
    }),
    false,
  );
});

test("an invalid hostname is refused before any request is made", async () => {
  let called = false;
  const result = await probeDeploymentHealth({
    hostname: "not_a_hostname",
    fetchImpl: (async () => {
      called = true;
      return new Response("ok");
    }) as unknown as typeof fetch,
  });
  assert.equal(result.ok, false);
  assert.equal(called, false);
});

test("a private hostname is refused before any request is made", async () => {
  let called = false;
  const result = await probeDeploymentHealth({
    hostname: "localhost",
    fetchImpl: (async () => {
      called = true;
      return new Response("ok");
    }) as unknown as typeof fetch,
  });
  assert.equal(result.ok, false);
  assert.equal(called, false);
});

// ── Environments ────────────────────────────────────────────────────────────

test("production is never created as a second environment", () => {
  /**
   * The flag is turned on for this test so the refusal under test is the
   * production rule, not the disabled-feature guard. With the flag off EVERY
   * environment is refused, which is a different (and also correct) answer.
   */
  const previous = process.env.MAVLY_DEPLOYMENT_ENVIRONMENTS_ENABLED;
  process.env.MAVLY_DEPLOYMENT_ENVIRONMENTS_ENABLED = "1";
  try {
    const decision = canCreateEnvironment({ type: "production", existing: [] });
    assert.equal(decision.allowed, false);
    assert.match(decision.reason ?? "", /already deploys into/i);
  } finally {
    if (previous === undefined) delete process.env.MAVLY_DEPLOYMENT_ENVIRONMENTS_ENABLED;
    else process.env.MAVLY_DEPLOYMENT_ENVIRONMENTS_ENABLED = previous;
  }
});

test("with the flag off, no environment type may be created", () => {
  const previous = process.env.MAVLY_DEPLOYMENT_ENVIRONMENTS_ENABLED;
  delete process.env.MAVLY_DEPLOYMENT_ENVIRONMENTS_ENABLED;
  try {
    for (const type of ["preview", "staging", "production"] as const) {
      const decision = canCreateEnvironment({ type, existing: [] });
      assert.equal(decision.allowed, false, `${type} must be refused while disabled`);
      assert.match(decision.reason ?? "", /not enabled/i);
    }
  } finally {
    if (previous !== undefined) process.env.MAVLY_DEPLOYMENT_ENVIRONMENTS_ENABLED = previous;
  }
});

test("production can never be deleted", () => {
  const decision = canDeleteEnvironment({
    type: "production",
    providerEnvironmentId: "env-prod",
  });
  assert.equal(decision.allowed, false);
  assert.match(decision.reason ?? "", /cannot be deleted/i);
});

test("a preview environment without a provider id cannot be deleted", () => {
  assert.equal(
    canDeleteEnvironment({ type: "preview", providerEnvironmentId: null }).allowed,
    false,
  );
});

test("environment types parse strictly and default to production", () => {
  assert.deepEqual(parseEnvironmentType(undefined), { ok: true, type: "production" });
  assert.deepEqual(parseEnvironmentType("preview"), { ok: true, type: "preview" });
  assert.equal(parseEnvironmentType("custom").ok, false);
  assert.equal(parseEnvironmentType("PRODUCTION").ok, false);
});

test("production maps to the environment the pipeline already created", () => {
  assert.equal(providerEnvironmentName("production"), "production");
  assert.equal(providerEnvironmentName("preview"), "preview");
  assert.equal(providerEnvironmentName("staging"), "staging");
});

// ── Config ──────────────────────────────────────────────────────────────────

test("every deployment flag defaults to off", () => {
  const config = readDeploymentConfig({} as unknown as NodeJS.ProcessEnv);
  assert.equal(config.unifiedApiEnabled, false);
  assert.equal(config.logsEnabled, false);
  assert.equal(config.environmentsEnabled, false);
  assert.equal(config.controlsEnabled, false);
  assert.equal(config.observabilityEnabled, false);
});

test("a flag turns on only for an explicit truthy value", () => {
  assert.equal(
    readDeploymentConfig({ MAVLY_DEPLOYMENT_LOGS_ENABLED: "1" } as unknown as NodeJS.ProcessEnv).logsEnabled,
    true,
  );
  assert.equal(
    readDeploymentConfig({ MAVLY_DEPLOYMENT_LOGS_ENABLED: "true" } as unknown as NodeJS.ProcessEnv).logsEnabled,
    true,
  );
  assert.equal(
    readDeploymentConfig({ MAVLY_DEPLOYMENT_LOGS_ENABLED: "0" } as unknown as NodeJS.ProcessEnv).logsEnabled,
    false,
  );
  assert.equal(
    readDeploymentConfig({ MAVLY_DEPLOYMENT_LOGS_ENABLED: "maybe" } as unknown as NodeJS.ProcessEnv).logsEnabled,
    false,
  );
});

test("numeric limits are clamped, not trusted", () => {
  assert.equal(
    readDeploymentConfig({ MAVLY_DEPLOYMENT_MAX_LOG_LINES: "99999" } as unknown as NodeJS.ProcessEnv).maxLogLines,
    500,
  );
  assert.equal(
    readDeploymentConfig({ MAVLY_DEPLOYMENT_MAX_LOG_LINES: "0" } as unknown as NodeJS.ProcessEnv).maxLogLines,
    1,
  );
  assert.equal(
    readDeploymentConfig({ MAVLY_DEPLOYMENT_MAX_LOG_LINES: "abc" } as unknown as NodeJS.ProcessEnv).maxLogLines,
    200,
  );
});

// ── Validation ──────────────────────────────────────────────────────────────

test("a project with no deployable source is refused", () => {
  const result = validateDeploymentSource([]);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.code === "NO_SOURCE"));
});

test("a project with only bookkeeping files is refused", () => {
  const result = validateDeploymentSource([
    { path: ".mavly/.agentwork.md", content: "# work" },
    { path: ".mavly/.starter.json", content: "{}" },
  ]);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.code === "NO_DEPLOYABLE_SOURCE"));
});

test("a Next.js app validates and reports its framework", () => {
  const result = validateDeploymentSource([
    { path: "package.json", content: JSON.stringify({ name: "app", dependencies: { next: "16.0.0" } }) },
    { path: "app/layout.tsx", content: "export default function Layout({children}:{children:React.ReactNode}){return children}" },
    { path: "app/page.tsx", content: "export default function Page(){return null}" },
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.framework, "next-app-router");
  assert.notEqual(result.buildCommand, null);
});

test("a Next.js app missing its layout is refused rather than built blind", () => {
  const result = validateDeploymentSource([
    { path: "package.json", content: JSON.stringify({ name: "app", dependencies: { next: "16.0.0" } }) },
    { path: "app/page.tsx", content: "export default function Page(){return null}" },
  ]);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.code === "UNSUPPORTED_RUNTIME"));
});

test("an invalid package.json is an error, not a silent pass", () => {
  const result = validateDeploymentSource([
    { path: "package.json", content: "{ not json" },
    { path: "app/page.tsx", content: "export default function Page(){return null}" },
  ]);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some((issue) => issue.severity === "error"));
});

test("a hostname with a scheme or path is refused", () => {
  assert.notEqual(validateHostnameSyntax("https://app.example.com"), null);
  assert.notEqual(validateHostnameSyntax("app.example.com/path"), null);
  assert.notEqual(validateHostnameSyntax(""), null);
  assert.equal(validateHostnameSyntax("app.example.com"), null);
  assert.equal(validateHostnameSyntax("a-b.example.co.uk"), null);
});

test("an environment variable key is validated strictly", () => {
  assert.equal(validateEnvKey("DATABASE_URL"), null);
  assert.equal(validateEnvKey("_PRIVATE"), null);
  assert.notEqual(validateEnvKey("1BAD"), null);
  assert.notEqual(validateEnvKey("has space"), null);
  assert.notEqual(validateEnvKey(""), null);
});
