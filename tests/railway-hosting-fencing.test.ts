import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { railwayExistingDeploymentEligibility } from "../src/lib/hosting/railway/config";
import { requireProviderInstructions } from "../src/lib/hosting/customer-hosting/provider-instructions";

/**
 * ═══ RAILWAY HOSTING FENCING ═════════════════════════════════════════════════
 *
 * Static and pure contracts only. These tests do not apply SQL, call Railway or
 * mutate DNS. They pin the forward-only migration-76 guarantees and the exact
 * provider facts the domain panel is allowed to show.
 */

function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), "utf8");
}

/**
 * `ProcessEnv` requires `NODE_ENV` (Next augments it), so the overrides are a plain
 * string map and a test value is supplied explicitly.
 */
function railwayEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    RAILWAY_API_TOKEN: "token-not-used",
    RAILWAY_WORKSPACE_ID: "workspace-not-used",
    ...overrides,
    /** After the spread so it keeps its exact literal type (`ProcessEnv` requires it). */
    NODE_ENV: "test",
  };
}

test("an existing Railway deployment stays manageable when new publishing is switched off", () => {
  const eligibility = railwayExistingDeploymentEligibility(
    railwayEnv({
      MAVLY_RAILWAY_HOSTING_ENABLED: "false",
      MAVLY_RAILWAY_PROJECTS: "another-project",
    }),
  );
  assert.equal(eligibility.eligible, true);
});

test("missing Railway credentials still fail closed for existing deployments", () => {
  const noToken = railwayExistingDeploymentEligibility(railwayEnv({ RAILWAY_API_TOKEN: "" }));
  assert.equal(noToken.eligible, false);
  if (noToken.eligible === false) {
    assert.equal(noToken.code, "RAILWAY_CONFIGURATION_ERROR");
    assert.match(noToken.error, /RAILWAY_API_TOKEN/);
  }

  const noWorkspace = railwayExistingDeploymentEligibility(railwayEnv({ RAILWAY_WORKSPACE_ID: "" }));
  assert.equal(noWorkspace.eligible, false);
  if (noWorkspace.eligible === false) {
    assert.match(noWorkspace.error, /RAILWAY_WORKSPACE_ID/);
  }
});

test("partial Railway DNS facts never produce user-facing DNS instructions", () => {
  const incomplete = requireProviderInstructions({
    statusDnsTarget: "target.railway.app",
    statusVerificationToken: null,
    storedDnsTarget: "target.railway.app",
    storedVerificationToken: null,
  });
  assert.equal(incomplete.ok, false);
  if (!incomplete.ok) assert.equal(incomplete.code, "DOMAIN_PROVIDER_INCOMPLETE");

  assert.deepEqual(
    requireProviderInstructions({
      statusDnsTarget: " target.railway.app ",
      statusVerificationToken: " token ",
      storedDnsTarget: null,
      storedVerificationToken: null,
    }),
    { ok: true, dnsTarget: "target.railway.app", verificationToken: "token" },
  );
});

test("migration 76 derives hostnames, clears stale evidence and fences provider facts", () => {
  const migration = source("../supabase/migrations/76_customer_hosting_fencing_hardening.sql");
  assert.match(migration, /new\.hostname <> lower\(new\.project_id\) \|\| '\.mavly\.xyz'/);
  assert.match(migration, /railway_deployment_id = null/);
  assert.match(migration, /custom_domain_id = null/);
  assert.match(migration, /dns_status = null/);
  assert.match(migration, /certificate_status = null/);
  assert.match(migration, /health_status = null/);
  assert.match(migration, /lifecycle in \('failed', 'cancelled', 'ready'\)/);
  assert.match(migration, /READY_REQUIRES_PROVIDER_EVIDENCE/);
  assert.match(migration, /for update/);
  assert.match(migration, /values \(true, 76\)/);
});

test("the reconciler rejects deployment evidence that predates its own attempt", () => {
  const reconciler = source("../src/lib/hosting/customer-hosting/reconciler.ts");
  assert.match(reconciler, /deploymentCreatedAt < attemptStartedAt - 60_000/);
  assert.match(reconciler, /HOSTING_DEPLOYMENT_NOT_FOR_ATTEMPT/);
  assert.match(reconciler, /awaiting_domain_checkpoint/);
});

test("rollback admits durably before Railway mutates and does not checkpoint stale ids", () => {
  const service = source("../src/lib/hosting/customer-hosting/service.ts");
  const admission = service.indexOf("Durable admission happens BEFORE the provider mutation");
  const providerCall = service.indexOf("rollbackDeployment(eligibility.config, target)");
  assert.ok(admission >= 0 && providerCall > admission);

  const admittedFields = service.slice(admission, providerCall);
  assert.doesNotMatch(admittedFields, /railway_deployment_id: target/);
  assert.doesNotMatch(admittedFields, /custom_domain_id: row\.custom_domain_id/);
  assert.match(service, /railway_deployment_id: rolled\.id/);
});

test("registering a domain proves ownership before Railway sees the hostname", () => {
  const domains = source("../src/lib/hosting/customer-hosting/customer-domains.ts");
  const attach = domains.slice(
    domains.indexOf("export async function attachCustomerDomain"),
    domains.indexOf("export async function verifyCustomerDomain"),
  );
  assert.match(attach, /OWNER PROOF COMES FIRST/);
  assert.doesNotMatch(attach, /ensureRailwayDomain/);

  const verify = domains.slice(
    domains.indexOf("export async function verifyCustomerDomain"),
    domains.indexOf("export async function refreshCustomerDomain"),
  );
  const proof = verify.indexOf("verifyOwnershipTxt");
  const railway = verify.indexOf("ensureRailwayDomain");
  assert.ok(proof >= 0 && railway > proof);
});

test("an existing Railway domain is adopted by exact hostname, never created twice", () => {
  const domains = source("../src/lib/hosting/customer-hosting/customer-domains.ts");
  assert.match(domains, /const existing = await listServiceDomains/);
  assert.match(domains, /entry\.kind === "custom" && entry\.domain\.toLowerCase\(\) === input\.hostname/);
  assert.match(domains, /const domainId =\s*match\?\.id \?\?/);
});

test("a transient domain read retries while an exact ownership miss is demoted", () => {
  const domains = source("../src/lib/hosting/customer-hosting/customer-domains.ts");
  assert.match(domains, /code: "DOMAIN_DNS_UNAVAILABLE"/);
  assert.match(domains, /if \(txtProof\.values\.length === 0\)/);
  assert.match(domains, /const demoted = await demoteUnverifiedDomain/);

  const reconciler = source("../src/lib/hosting/customer-hosting/reconciler.ts");
  assert.match(reconciler, /temporarily unavailable/);
  assert.match(reconciler, /releaseWithError\(apply, release, attempt, workerId, error, "DOMAIN"\)/);
});

test("fresh ownership proof and a real HTTPS probe are both required before live", () => {
  const domains = source("../src/lib/hosting/customer-hosting/customer-domains.ts");
  assert.match(
    domains,
    /else if \(!ownershipVerified \|\| !input\.ownershipProofFresh\) \{\s*readiness = "pending";/,
  );
  assert.match(
    domains,
    /status\.dnsValid && status\.certificateIssued && input\.healthOk === true/,
  );
});

test("missing hosting schema is never reported as a domain or DNS failure", () => {
  const store = source("../src/lib/hosting/customer-hosting/store.ts");
  for (const code of ["42P01", "42883", "PGRST202"]) {
    assert.match(store, new RegExp(`raw === "${code}"`));
  }
  const domains = source("../src/lib/hosting/customer-hosting/customer-domains.ts");
  assert.match(domains, /code: "DOMAIN_SCHEMA_REQUIRED"/);
  assert.match(domains, /Apply migrations 72 and 76 before using customer domains/);
});

test("browser-facing publish and domain writes preflight migration 76", () => {
  const store = source("../src/lib/hosting/customer-hosting/store.ts");
  assert.match(store, /export async function hostingSchemaVersionForOwner/);

  const service = source("../src/lib/hosting/customer-hosting/service.ts");
  assert.match(service, /const schemaVersion = await hostingSchemaVersionForOwner\(\)/);
  assert.equal((service.match(/schemaVersion === null \|\| schemaVersion < 76/g) ?? []).length, 2);
  assert.match(service, /Apply migrations 72 and 76 before publishing a customer deployment/);
  assert.match(service, /Apply migrations 72 and 76 before rolling back a customer deployment/);

  const domains = source("../src/lib/hosting/customer-hosting/customer-domains.ts");
  assert.match(domains, /async function requireDomainSchema/);
  assert.match(domains, /version === null \|\| version < 76/);
  assert.equal((domains.match(/const schema = await requireDomainSchema\(\)/g) ?? []).length, 4);

  const api = source("../src/lib/mavly/api.ts");
  assert.match(api, /const schemaVersion = await hostingSchemaVersionForOwner\(\)/);
  assert.match(api, /code: "HOSTING_SCHEMA_REQUIRED"/);
});
