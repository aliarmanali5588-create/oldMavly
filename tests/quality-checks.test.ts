/**
 * ═══ LAYER D — DETERMINISTIC CHECK TESTS ════════════════════════════════════
 *
 * ⚠️ NOT RUN. `AGENTS.md:29-35` prohibits agents from running `npm test`.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { runDependencyCheck, runSourceContractCheck } from "../src/lib/quality/checks-source";
import { runSecurityCheck, requiresHumanSecurityReview } from "../src/lib/quality/checks-security";
import type { SourceCheckInput } from "../src/lib/quality/checks-source";

const REVISION = "c".repeat(64);

function input(
  files: { path: string; content: string }[],
  overrides: Partial<SourceCheckInput> = {},
): SourceCheckInput {
  return {
    projectId: "proj-1",
    runId: "run-1",
    verificationAttemptId: "attempt-1",
    projectRevision: REVISION,
    files,
    ...overrides,
  };
}

const MANIFEST = JSON.stringify({ name: "app", dependencies: { react: "19.0.0" } });

/* ═══════════════════════════════════════════════════════════════════════════
 * SOURCE CONTRACT
 * ═══════════════════════════════════════════════════════════════════════════ */

test("a complete project passes the source contract", () => {
  const { result } = runSourceContractCheck(
    input(
      [
        { path: "package.json", content: MANIFEST },
        { path: "app/page.tsx", content: "export default function Page() { return null; }" },
      ],
      { requiredPaths: ["app/page.tsx"] },
    ),
  );
  assert.equal(result.status, "PASSED");
  assert.equal(result.verificationMethod, "static_source_inspection");
});

test("a missing required file fails critically", () => {
  const { result } = runSourceContractCheck(
    input([{ path: "package.json", content: MANIFEST }], {
      requiredPaths: ["app/page.tsx"],
    }),
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.severity, "critical");
  assert.ok(result.failureDetails?.includes("app/page.tsx"));
});

test("an empty required file fails even though it exists", () => {
  const { result } = runSourceContractCheck(
    input(
      [
        { path: "package.json", content: MANIFEST },
        { path: "app/page.tsx", content: "   \n  " },
      ],
      { requiredPaths: ["app/page.tsx"] },
    ),
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.severity, "critical");
  assert.ok(result.failureDetails?.includes("empty required"));
});

test("an unparseable manifest fails", () => {
  const { result } = runSourceContractCheck(
    input([{ path: "package.json", content: "{ not json" }]),
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.severity, "high");
});

test("a missing manifest fails", () => {
  const { result } = runSourceContractCheck(
    input([{ path: "app/page.tsx", content: "x" }]),
  );
  assert.equal(result.status, "FAILED");
  assert.ok(result.failureDetails?.includes("no package.json"));
});

test("an unauthorized write is a high-severity contract breach", () => {
  const { result } = runSourceContractCheck(
    input(
      [
        { path: "package.json", content: MANIFEST },
        { path: "app/page.tsx", content: "x" },
        { path: "app/secret-admin.tsx", content: "x" },
      ],
      { requiredPaths: ["app/page.tsx"], authorizedPaths: ["package.json", "app/page.tsx"] },
    ),
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.severity, "high");
  assert.ok(result.failureDetails?.includes("unauthorized writes"));
});

test("a missing expected path is a medium finding, not critical", () => {
  const { result } = runSourceContractCheck(
    input([{ path: "package.json", content: MANIFEST }], {
      expectedPaths: ["app/pricing/page.tsx"],
    }),
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.severity, "medium");
});

test("a source-contract pass states what it did not establish", () => {
  const { result } = runSourceContractCheck(
    input([{ path: "package.json", content: MANIFEST }], { requiredPaths: [] }),
  );
  assert.equal(result.status, "PASSED");
  assert.ok(result.limitations.length > 0);
  assert.ok(result.limitations.some((line) => line.includes("no file was executed")));
});

test("the source contract result carries the checked revision", () => {
  const { result } = runSourceContractCheck(
    input([{ path: "package.json", content: MANIFEST }]),
  );
  assert.equal(result.projectRevision, REVISION);
});

/* ═══════════════════════════════════════════════════════════════════════════
 * DEPENDENCY
 * ═══════════════════════════════════════════════════════════════════════════ */

test("resolved internal imports pass", () => {
  const { result } = runDependencyCheck(
    input([
      { path: "package.json", content: MANIFEST },
      { path: "app/page.tsx", content: 'import { Button } from "../components/Button";' },
      { path: "components/Button.tsx", content: "export function Button() { return null; }" },
    ]),
  );
  assert.equal(result.status, "PASSED");
});

test("a broken internal import fails", () => {
  const { result } = runDependencyCheck(
    input([
      { path: "package.json", content: MANIFEST },
      { path: "app/page.tsx", content: 'import { Gone } from "../components/Gone";' },
    ]),
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.severity, "high");
});

test("an unresolved internal import is never reported as external", () => {
  const { result, graph } = runDependencyCheck(
    input([
      { path: "package.json", content: MANIFEST },
      { path: "app/page.tsx", content: 'import { Gone } from "./missing";' },
    ]),
  );
  const edge = graph.edges.find((candidate) => candidate.specifier === "./missing");
  assert.ok(edge, "the edge must exist");
  assert.equal(edge?.confidence, "low", "an unresolved internal import is low confidence");
  assert.notEqual(edge?.confidence, "external");
  assert.equal(result.status, "FAILED");
});

test("an undeclared package import is a medium finding", () => {
  const { result } = runDependencyCheck(
    input([
      { path: "package.json", content: MANIFEST },
      { path: "app/page.tsx", content: 'import axios from "axios";' },
    ]),
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.severity, "medium");
  assert.ok(result.failureDetails?.includes("axios"));
});

test("a declared package import passes", () => {
  const { result } = runDependencyCheck(
    input([
      { path: "package.json", content: MANIFEST },
      { path: "app/page.tsx", content: 'import React from "react";' },
    ]),
  );
  assert.equal(result.status, "PASSED");
});

test("an unresolvable dynamic import makes the result unknown, not passed", () => {
  const { result } = runDependencyCheck(
    input([
      { path: "package.json", content: MANIFEST },
      { path: "app/page.tsx", content: "const mod = await import(someVariable);" },
    ]),
  );
  assert.equal(result.status, "UNKNOWN");
  assert.ok(result.limitations.some((line) => line.includes("dynamic imports")));
});

test("an import inside a string literal does not create an edge", () => {
  const { graph } = runDependencyCheck(
    input([
      { path: "package.json", content: MANIFEST },
      { path: "app/page.tsx", content: 'const doc = `import x from "./fake"`;' },
    ]),
  );
  assert.equal(
    graph.edges.some((edge) => edge.specifier === "./fake"),
    false,
    "a documented example must not become a dependency",
  );
});

/* ═══════════════════════════════════════════════════════════════════════════
 * SECURITY
 * ═══════════════════════════════════════════════════════════════════════════ */

function securityOf(files: { path: string; content: string }[]) {
  return runSecurityCheck({
    projectId: "proj-1",
    runId: "run-1",
    verificationAttemptId: "attempt-1",
    projectRevision: REVISION,
    files,
  });
}

test("clean source passes the security scan", () => {
  const outcome = securityOf([
    { path: "app/page.tsx", content: "export default function Page() { return null; }" },
  ]);
  assert.equal(outcome.result.status, "PASSED");
  assert.equal(outcome.findings.length, 0);
});

test("a committed API key is a critical finding", () => {
  const outcome = securityOf([
    { path: "lib/client.ts", content: 'const key = "sk-abcdefghijklmnopqrstuvwxyz123456";' },
  ]);
  assert.equal(outcome.result.status, "FAILED");
  assert.equal(outcome.result.severity, "critical");
  assert.equal(outcome.findings[0]?.ruleId, "openai_key");
});

test("the report never contains the secret value", () => {
  const secret = "sk-abcdefghijklmnopqrstuvwxyz123456";
  const outcome = securityOf([{ path: "lib/client.ts", content: `const key = "${secret}";` }]);

  const serialized = JSON.stringify(outcome);
  assert.equal(
    serialized.includes(secret),
    false,
    "the secret value must not appear anywhere in the result",
  );
  assert.equal(
    serialized.includes("sk-abc"),
    false,
    "not even a prefix of the secret may appear",
  );
  assert.equal(outcome.findings[0]?.valueWithheld, true);
});

test("a finding records the line number but not the line", () => {
  const outcome = securityOf([
    { path: "lib/client.ts", content: "// header\nconst key = \"sk-abcdefghijklmnopqrstuvwxyz123456\";" },
  ]);
  assert.equal(outcome.findings[0]?.line, 2);
  assert.equal(outcome.findings[0]?.path, "lib/client.ts");
});

test("a private key block is critical", () => {
  const outcome = securityOf([
    { path: "lib/key.ts", content: "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----" },
  ]);
  assert.equal(outcome.result.severity, "critical");
  assert.equal(outcome.findings[0]?.ruleId, "private_key_block");
});

test("a service-role key in client code is critical", () => {
  const outcome = securityOf([
    {
      path: "app/dashboard.tsx",
      content: 'const service_role_key = "abcdefghijklmnopqrstuvwxyz123456";',
    },
  ]);
  assert.equal(outcome.result.severity, "critical");
});

test("a service-role key on the server is not flagged by the client rule", () => {
  const outcome = securityOf([
    {
      path: "lib/server/admin.ts",
      content: 'const service_role_key = "abcdefghijklmnopqrstuvwxyz123456";',
    },
  ]);
  assert.equal(
    outcome.findings.some((finding) => finding.ruleId === "supabase_service_role"),
    false,
  );
});

test("a secret-bearing file is skipped by name, not scanned", () => {
  const outcome = securityOf([
    { path: ".env.local", content: "OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456" },
  ]);
  assert.equal(outcome.findings.length, 0, "a .env file must not be scanned");
  assert.ok(outcome.excludedPaths.includes(".env.local"));
  assert.ok(outcome.result.limitations.some((line) => line.includes("skipped by name")));
});

test("eval is a high-severity finding", () => {
  const outcome = securityOf([{ path: "lib/run.ts", content: "eval(userInput);" }]);
  assert.equal(outcome.result.severity, "high");
  assert.equal(outcome.findings[0]?.ruleId, "eval_usage");
});

test("process.env.NEXT_PUBLIC_ is not flagged as a leaked secret", () => {
  const outcome = securityOf([
    { path: "app/page.tsx", content: "const url = process.env.NEXT_PUBLIC_API_URL;" },
  ]);
  assert.equal(
    outcome.findings.some((finding) => finding.ruleId === "client_secret_env"),
    false,
  );
});

test("a server secret referenced in client code is flagged", () => {
  const outcome = securityOf([
    { path: "app/page.tsx", content: "const key = process.env.STRIPE_SECRET_KEY;" },
  ]);
  assert.equal(
    outcome.findings.some((finding) => finding.ruleId === "client_secret_env"),
    true,
  );
});

test("a security pass states that it is not a penetration test", () => {
  const outcome = securityOf([{ path: "app/page.tsx", content: "export default 1;" }]);
  assert.ok(
    outcome.result.limitations.some((line) => line.includes("not a penetration test")),
  );
});

test("a critical credential finding requires human review", () => {
  const outcome = securityOf([
    { path: "lib/client.ts", content: 'const key = "sk-abcdefghijklmnopqrstuvwxyz123456";' },
  ]);
  assert.equal(requiresHumanSecurityReview(outcome.findings), true);
});

test("a low-severity finding does not require human review", () => {
  const outcome = securityOf([
    { path: "lib/fetch.ts", content: 'const url = "http://example.com/api";' },
  ]);
  assert.equal(requiresHumanSecurityReview(outcome.findings), false);
});
