/**
 * Unit tests for the generated backend runtime's PURE modules.
 *
 * ⚠️ These tests were WRITTEN but NOT EXECUTED. `AGENTS.md` forbids an agent from
 * running a test runner. The human developer runs `npm test` before merge.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import { nextCronOccurrence, parseCronExpression } from "../src/lib/backend-runtime/cron";
import { resolveRuntimeManifest } from "../src/lib/backend-runtime/manifest";
import { boundedRuntimeMetadata, redactRuntimeText } from "../src/lib/backend-runtime/redaction";
import { canTransition, projectRuntimeStatus } from "../src/lib/backend-runtime/state-machine";
import {
  generateWebhookSecret,
  sha256Hex,
  verifyWebhookSignature,
  webhookIdempotencyKey,
  webhookSignature,
} from "../src/lib/backend-runtime/webhook-security";

const nextFiles = [
  {
    path: "package.json",
    content: JSON.stringify({
      name: "demo",
      scripts: { build: "next build", start: "next start" },
      dependencies: { next: "16.0.0", react: "19.0.0", "react-dom": "19.0.0" },
    }),
  },
  { path: "app/layout.tsx", content: "export default function L(){return null}" },
  { path: "app/page.tsx", content: "export default function P(){return null}" },
];

describe("runtime state machine", () => {
  it("refuses failed -> healthy without a deployment", () => {
    assert.equal(canTransition("failed", "healthy"), false);
    assert.equal(canTransition("deploying", "healthy"), true);
  });

  it("never projects provider success directly to healthy without health", () => {
    assert.equal(
      projectRuntimeStatus({
        stored: "deploying",
        deploymentProvider: "railway",
        deploymentStatus: "success",
        healthStatus: null,
      }),
      "starting",
    );
    assert.equal(
      projectRuntimeStatus({
        stored: "deploying",
        deploymentProvider: "railway",
        deploymentStatus: "success",
        healthStatus: "healthy",
      }),
      "healthy",
    );
  });

  it("treats a provider failure as failed", () => {
    assert.equal(
      projectRuntimeStatus({
        stored: "healthy",
        deploymentProvider: "railway",
        deploymentStatus: "FAILED",
        healthStatus: "healthy",
      }),
      "failed",
    );
  });
});

describe("runtime manifest", () => {
  it("derives a bounded manifest when the file is absent", () => {
    const result = resolveRuntimeManifest(nextFiles);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.source, "derived");
      assert.equal(result.manifest.framework, "next-app-router");
      assert.equal(result.manifest.port, 3000);
      assert.deepEqual(result.manifest.cronJobs, []);
    }
  });

  it("accepts a valid declared manifest", () => {
    const result = resolveRuntimeManifest([
      ...nextFiles,
      {
        path: "mavly.runtime.json",
        content: JSON.stringify({
          schemaVersion: 1,
          framework: "next-app-router",
          runtime: "nodejs",
          runtimeVersion: "22",
          healthCheckPath: "/api/health",
          port: 3000,
          cronJobs: [
            {
              id: "daily-report",
              schedule: "0 9 * * *",
              timezone: "Asia/Kolkata",
              endpoint: "/api/internal/cron/daily-report",
              enabled: true,
            },
          ],
          webhooks: [{ id: "payment-events", path: "/api/webhooks/payment", enabled: true }],
        }),
      },
    ]);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.source, "declared");
      assert.equal(result.manifest.cronJobs.length, 1);
      assert.equal(result.manifest.webhooks.length, 1);
    }
  });

  it("rejects a shell-like cron endpoint and an unknown field", () => {
    const badEndpoint = resolveRuntimeManifest([
      ...nextFiles,
      {
        path: "mavly.runtime.json",
        content: JSON.stringify({
          schemaVersion: 1,
          framework: "next-app-router",
          runtime: "nodejs",
          runtimeVersion: "22",
          healthCheckPath: "/",
          cronJobs: [
            { id: "x", schedule: "* * * * *", timezone: "UTC", endpoint: "/bin/sh" },
          ],
        }),
      },
    ]);
    assert.equal(badEndpoint.ok, false);

    const unknown = resolveRuntimeManifest([
      ...nextFiles,
      {
        path: "mavly.runtime.json",
        content: JSON.stringify({
          schemaVersion: 1,
          framework: "next-app-router",
          runtime: "nodejs",
          runtimeVersion: "22",
          healthCheckPath: "/",
          shell: "rm -rf /",
        }),
      },
    ]);
    assert.equal(unknown.ok, false);
  });

  it("rejects a manifest command that differs from the fixed profile", () => {
    const result = resolveRuntimeManifest([
      ...nextFiles,
      {
        path: "mavly.runtime.json",
        content: JSON.stringify({
          schemaVersion: 1,
          framework: "next-app-router",
          runtime: "nodejs",
          runtimeVersion: "22",
          healthCheckPath: "/",
          startCommand: "sh -c 'curl evil'",
        }),
      },
    ]);
    assert.equal(result.ok, false);
  });

  it("rejects cron on a static Vite profile", () => {
    const viteFiles = [
      {
        path: "package.json",
        content: JSON.stringify({ dependencies: { vite: "6.0.0" } }),
      },
      { path: "index.html", content: "<div id=root></div>" },
      { path: "src/main.ts", content: "console.log(1)" },
      {
        path: "mavly.runtime.json",
        content: JSON.stringify({
          schemaVersion: 1,
          framework: "vite-static",
          runtime: "nodejs",
          runtimeVersion: "22",
          healthCheckPath: "/",
          cronJobs: [{ id: "x", schedule: "* * * * *", timezone: "UTC", endpoint: "/api/x" }],
        }),
      },
    ];
    const result = resolveRuntimeManifest(viteFiles);
    assert.equal(result.ok, false);
  });
});

describe("cron", () => {
  it("parses five fields and rejects unsupported syntax", () => {
    assert.equal(parseCronExpression("*/15 9-17 * * 1-5").ok, true);
    assert.equal(parseCronExpression("0 9 * *").ok, false);
    assert.equal(parseCronExpression("0 9 * * MON").ok, false);
    assert.equal(parseCronExpression("61 9 * * *").ok, false);
  });

  it("computes the next occurrence in the declared time zone", () => {
    const next = nextCronOccurrence(
      "0 9 * * *",
      "Asia/Kolkata",
      new Date("2026-01-01T00:00:00Z"),
    );
    assert.ok(next);
    assert.equal(next.toISOString(), "2026-01-01T03:30:00.000Z");
  });

  it("returns null for an invalid time zone or an impossible date", () => {
    assert.equal(nextCronOccurrence("0 9 * * *", "Not/AZone"), null);
    assert.equal(nextCronOccurrence("0 0 31 2 *", "UTC"), null);
  });
});

describe("webhook security", () => {
  it("verifies the exact raw body and refuses replay/tamper", () => {
    const secret = generateWebhookSecret();
    const timestamp = 1_800_000_000;
    const body = '{"event":"paid"}';
    const header = `t=${timestamp},v1=${webhookSignature(secret, timestamp, body)}`;

    assert.equal(
      verifyWebhookSignature({
        secret,
        header,
        rawBody: body,
        nowSeconds: timestamp + 10,
      }).ok,
      true,
    );
    assert.equal(
      verifyWebhookSignature({
        secret,
        header,
        rawBody: `${body} `,
        nowSeconds: timestamp + 10,
      }).ok,
      false,
    );
    const replay = verifyWebhookSignature({
      secret,
      header,
      rawBody: body,
      nowSeconds: timestamp + 3_600,
    });
    assert.deepEqual(replay, { ok: false, reason: "timestamp_out_of_range" });
  });

  it("uses the event id when present and a body hash otherwise", () => {
    assert.equal(webhookIdempotencyKey("evt_1", "body"), "evt_1");
    assert.equal(webhookIdempotencyKey(null, "body"), `sha256:${sha256Hex("body")}`);
  });
});

describe("redaction", () => {
  it("bounds and redacts credential shapes", () => {
    const text = redactRuntimeText(
      "Authorization: Bearer abcdefghijklmnop postgres://user:pass@host/db",
    );
    assert.ok(text.length <= 500);
    assert.equal(text.includes("abcdefghijklmnop"), false);
    assert.equal(text.includes("user:pass"), false);
  });

  it("keeps metadata bounded and drops unsafe keys", () => {
    const metadata = boundedRuntimeMetadata({
      ok: true,
      ["bad key"]: "x",
      note: "token=abcdefgh",
    });
    assert.equal(metadata.ok, true);
    assert.equal("bad key" in metadata, false);
    assert.equal(String(metadata.note).includes("abcdefgh"), false);
  });
});

describe("migration 96 static contract", () => {
  const sql = readFileSync("supabase/migrations/96_generated_backend_runtime.sql", "utf8");

  it("adds the registry, secrets, cron and webhook tables", () => {
    for (const table of [
      "project_runtimes",
      "runtime_environment_variables",
      "runtime_events",
      "runtime_cron_jobs",
      "runtime_cron_executions",
      "runtime_webhooks",
      "runtime_webhook_deliveries",
      "runtime_settings",
    ]) {
      assert.ok(sql.includes(`create table if not exists public.${table}`), table);
    }
  });

  it("hides env and webhook ciphertext from the authenticated role", () => {
    assert.ok(
      sql.includes(
        "grant select (id, project_id, runtime_id, key, visibility, created_at, updated_at)",
      ),
    );
    assert.ok(
      sql.includes(
        "grant select (id, project_id, runtime_id, webhook_key, endpoint, enabled, created_at, updated_at)",
      ),
    );
    assert.equal(/grant select on public\.runtime_environment_variables to authenticated/.test(sql), false);
    assert.equal(/grant select on public\.runtime_webhooks to authenticated/.test(sql), false);
  });

  it("makes the runtime projection service-role only", () => {
    assert.ok(sql.includes("to service_role;"));
    assert.ok(
      sql.includes(
        "revoke all on function public.sync_project_runtime(text, text, text, text, text, text, text, text, text, jsonb, text, text, text)\n  from public, anon, authenticated;",
      ),
    );
  });

  it("does not schedule with an in-memory timer or execute shell", () => {
    assert.equal(sql.includes("setTimeout"), false);
    assert.equal(sql.includes("pg_cron"), false);
  });
});
