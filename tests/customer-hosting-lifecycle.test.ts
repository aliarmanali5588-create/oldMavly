import { test } from "node:test";
import assert from "node:assert/strict";

import {
  canTransition,
  classifyHostingFailure,
  evaluateHostingLifecycle,
  hostingAttemptExpired,
  hostingRetryDelaySeconds,
  isTerminalLifecycle,
  lifecycleProgress,
  sanitizeHostingMessage,
  HOSTING_MAX_RETRIES,
  type HostingLifecycle,
} from "../src/lib/hosting/customer-hosting/lifecycle";
import {
  CUSTOMER_DOMAINS_PER_PROJECT,
  customerDomainInstructions,
  normalizeCustomerHostname,
  wwwAliasOf,
} from "../src/lib/hosting/customer-hosting/hostnames";
import { customerHostname, deploymentRepositoryName, railwayServiceName } from "../src/lib/hosting/customer-hosting/naming";
import { lookupDns, verifyOwnershipTxt, routingEvidence } from "../src/lib/hosting/customer-hosting/dns-verify";

/**
 * ═══ CUSTOMER HOSTING — PURE CONTRACTS ═══════════════════════════════════════
 *
 * Nothing here calls Railway, Cloudflare, Supabase or the network. The
 * assertions cover the rules the whole hosting path depends on:
 *
 *   · `ready` is impossible without every provider fact;
 *   · a failed or terminal attempt cannot be resurrected by a later status read;
 *   · a hostname has exactly one spelling, and a customer cannot register a
 *     mavly.xyz address;
 *   · the DNS instructions are the exact records and names Mavly tells a customer
 *     to add (Mavly never writes their zone);
 *   · provider error text is redacted and bounded before storage.
 */

test("a deployment is only ready when every provider fact is present", () => {
  const base = {
    deploymentStatus: "SUCCESS",
    dnsValid: true,
    certificateIssued: true,
    ownershipVerified: true,
    healthOk: true as boolean | null,
  };

  assert.deepEqual(evaluateHostingLifecycle(base), { lifecycle: "ready", ready: true });

  assert.equal(
    evaluateHostingLifecycle({ ...base, healthOk: null }).lifecycle,
    "verifying_site",
  );
  assert.equal(
    evaluateHostingLifecycle({ ...base, certificateIssued: false }).lifecycle,
    "issuing_certificate",
  );
  assert.equal(
    evaluateHostingLifecycle({ ...base, dnsValid: false }).lifecycle,
    "verifying_dns",
  );
  assert.equal(
    evaluateHostingLifecycle({ ...base, ownershipVerified: false }).lifecycle,
    "verifying_dns",
  );
  assert.equal(
    evaluateHostingLifecycle({ ...base, deploymentStatus: "BUILDING" }).lifecycle,
    "building",
  );
  assert.equal(
    evaluateHostingLifecycle({ ...base, deploymentStatus: null }).lifecycle,
    "deploying",
  );
});

test("a failed provider deployment is terminal and never ready", () => {
  for (const status of ["FAILED", "CRASHED", "REMOVED", "SKIPPED", "NEEDS_APPROVAL"]) {
    assert.deepEqual(
      evaluateHostingLifecycle({
        deploymentStatus: status,
        dnsValid: true,
        certificateIssued: true,
        ownershipVerified: true,
        healthOk: true,
      }),
      { lifecycle: "failed", ready: false },
    );
  }
});

test("the lifecycle transition table refuses resurrection and premature success", () => {
  assert.equal(canTransition("queued", "building"), true);
  assert.equal(canTransition("building", "ready"), false);
  assert.equal(canTransition("verifying_site", "ready"), true);
  assert.equal(canTransition("failed", "verified" as HostingLifecycle), false);
  assert.equal(canTransition("ready", "building"), false);
  assert.equal(canTransition("failed", "queued"), true);
  assert.equal(canTransition("deleted", "ready"), false);
  assert.equal(isTerminalLifecycle("ready"), true);
  assert.equal(isTerminalLifecycle("verifying_dns"), false);
  assert.ok(lifecycleProgress("ready") > lifecycleProgress("building"));
  assert.equal(lifecycleProgress("ready"), 100);
});

test("provider failures are classified for a bounded retry, not an infinite loop", () => {
  assert.equal(classifyHostingFailure({ status: 401 }).retryable, false);
  assert.equal(classifyHostingFailure({ status: 403 }).retryable, false);
  assert.equal(classifyHostingFailure({ status: 429 }).retryable, true);
  assert.equal(classifyHostingFailure({ status: 503 }).retryable, true);
  assert.equal(classifyHostingFailure({ message: "The request timed out" }).retryable, true);
  assert.equal(classifyHostingFailure({ status: 400, message: "invalid input" }).retryable, false);

  let previous = 0;
  for (let retry = 0; retry <= HOSTING_MAX_RETRIES + 2; retry += 1) {
    const delay = hostingRetryDelaySeconds(retry);
    assert.ok(delay >= 15 && delay <= 310, `delay ${delay} is outside the bound`);
    if (retry > 0) assert.ok(delay >= previous - 10);
    previous = delay;
  }
});

test("the attempt deadline is bounded", () => {
  const now = Date.parse("2026-01-01T02:00:00.000Z");
  assert.equal(hostingAttemptExpired("2026-01-01T01:00:30.000Z", now), false);
  assert.equal(hostingAttemptExpired("2026-01-01T00:30:00.000Z", now), true);
  assert.equal(hostingAttemptExpired("not-a-date", now), false);
});

test("provider text is redacted and bounded before it is stored or shown", () => {
  const redacted = sanitizeHostingMessage(
    "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345 failed for https://user:pass@example.com/x",
  );
  assert.equal(redacted.includes("abcdefghijklmnopqrstuvwxyz012345"), false);
  assert.equal(redacted.includes("user:pass"), false);

  const long = sanitizeHostingMessage("x".repeat(2000));
  assert.ok(long.length <= 300);
});

test("a customer hostname has one canonical spelling and cannot be mavly.xyz", () => {
  assert.deepEqual(normalizeCustomerHostname("  App.Example.COM.  "), {
    ok: true,
    hostname: "app.example.com",
    isApex: false,
  });
  assert.deepEqual(normalizeCustomerHostname("example.com"), {
    ok: true,
    hostname: "example.com",
    isApex: true,
  });

  assert.equal(normalizeCustomerHostname("https://example.com").ok, false);
  assert.equal(normalizeCustomerHostname("example.com/path").ok, false);
  assert.equal(normalizeCustomerHostname("example.com:8443").ok, false);
  assert.equal(normalizeCustomerHostname("*.example.com").ok, false);
  assert.equal(normalizeCustomerHostname("192.168.1.1").ok, false);
  assert.equal(normalizeCustomerHostname("project.mavly.xyz").ok, false);
  assert.equal(normalizeCustomerHostname("mavly.xyz").ok, false);
  assert.equal(normalizeCustomerHostname("exmple").ok, false);
  assert.equal(normalizeCustomerHostname("exämple.com").ok, false);
  assert.equal(normalizeCustomerHostname("").ok, false);
  assert.ok(CUSTOMER_DOMAINS_PER_PROJECT >= 1);
});

test("apex and www are related but independently registered names", () => {
  assert.equal(wwwAliasOf("example.com"), "www.example.com");
  assert.equal(wwwAliasOf("www.example.com"), "example.com");
  assert.equal(wwwAliasOf("app.example.com"), null);
  assert.equal(wwwAliasOf("a.b.example.com"), null);
});

test("the DNS instructions are the exact records Mavly asks the customer to add", () => {
  const instructions = customerDomainInstructions({
    hostname: "app.example.com",
    dnsTarget: "app-abc.up.railway.app",
    railwayVerificationToken: "railway-token",
    ownershipToken: "mavly-token",
  });

  assert.deepEqual(instructions, [
    {
      type: "CNAME",
      name: "app.example.com",
      value: "app-abc.up.railway.app",
      purpose: "routing",
    },
    {
      type: "TXT",
      name: "_railway-verify.app.example.com",
      value: "railway-verify=railway-token",
      purpose: "verification",
    },
    {
      type: "TXT",
      name: "_mavly-verification.app.example.com",
      value: "mavly-verification=mavly-token",
      purpose: "ownership",
    },
  ]);

  const withoutTarget = customerDomainInstructions({
    hostname: "example.com",
    dnsTarget: null,
    railwayVerificationToken: null,
    ownershipToken: "token",
  });
  assert.equal(withoutTarget.some((record) => record.type === "CNAME"), false);
});

test("platform names are deterministic and project-scoped", () => {
  assert.equal(customerHostname("demo-site-1"), "demo-site-1.mavly.xyz");
  assert.equal(customerHostname("demo-site-1"), customerHostname("demo-site-1"));
  assert.notEqual(customerHostname("demo-site-1"), customerHostname("demo-site-2"));
  assert.equal(deploymentRepositoryName("demo-site-1"), deploymentRepositoryName("demo-site-1"));
  assert.notEqual(deploymentRepositoryName("demo-site-1"), deploymentRepositoryName("demo-site-2"));
  assert.match(deploymentRepositoryName("demo-site-1"), /^mavly-app-[a-f0-9]{20}$/);
  assert.match(railwayServiceName("demo-site-1"), /^app-[a-f0-9]{20}$/);
});

test("DNS lookups parse TXT/CNAME answers and prove ownership by exact value", async () => {
  const answer = (type: number, data: string) => ({ Answer: [{ type, data }] });
  const fakeFetch = (payload: unknown) =>
    (async () =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/dns-json" },
      })) as unknown as typeof fetch;

  const txt = await lookupDns(
    "_mavly-verification.app.example.com",
    "TXT",
    fakeFetch(answer(16, '"mavly-verification=abc123"')),
  );
  assert.deepEqual(txt, { ok: true, values: ["mavly-verification=abc123"] });

  const split = await lookupDns(
    "_mavly-verification.app.example.com",
    "TXT",
    fakeFetch({ Answer: [{ type: 16, data: '"mavly-verification=" "abc123"' }] }),
  );
  assert.deepEqual(split, { ok: true, values: ["mavly-verification=abc123"] });

  const wrong = await verifyOwnershipTxt({
    hostname: "app.example.com",
    token: "abc123",
    fetchImpl: fakeFetch(answer(16, '"mavly-verification=other"')),
  });
  assert.deepEqual(wrong, { ok: true, values: [] });

  const match = await verifyOwnershipTxt({
    hostname: "app.example.com",
    token: "abc123",
    fetchImpl: fakeFetch(answer(16, '"mavly-verification=abc123"')),
  });
  assert.deepEqual(match, { ok: true, values: ["mavly-verification=abc123"] });

  const failure = await lookupDns(
    "app.example.com",
    "CNAME",
    (async () => new Response("nope", { status: 500 })) as unknown as typeof fetch,
  );
  assert.deepEqual(failure, { ok: false, reason: "unavailable" });

  const invalid = await lookupDns("../evil", "CNAME", fakeFetch(answer(5, "target")));
  assert.deepEqual(invalid, { ok: false, reason: "invalid_name" });

  const evidence = await routingEvidence({
    hostname: "app.example.com",
    expectedTarget: "app-abc.up.railway.app",
    fetchImpl: fakeFetch(answer(5, "App-ABC.up.railway.app.")),
  });
  assert.deepEqual(evidence.cname, ["app-abc.up.railway.app"]);
});
