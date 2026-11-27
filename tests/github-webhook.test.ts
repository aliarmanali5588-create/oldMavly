/**
 * GitHub App webhook receiver tests. No network, no database, no real secrets.
 *
 * The fake Supabase client records the writes the receiver makes; the migration
 * contract is checked as text, exactly like the other migration tests here.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  GITHUB_WEBHOOK_EVENTS,
  githubWebhookSecret,
  handleGithubWebhook,
  parseGithubWebhookEvent,
  verifyGithubWebhookSignature,
} from "../src/lib/integrations/github/webhook";

const SECRET = "test-webhook-secret-not-a-real-key";
const ENV = { GITHUB_APP_WEBHOOK_SECRET: SECRET } as unknown as NodeJS.ProcessEnv;

function sign(rawBody: string, secret = SECRET): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

interface FakeState {
  deliveries: Record<string, Record<string, unknown>>;
  installations: Record<number, Record<string, unknown>>;
  mappings: Record<string, Record<string, unknown>>;
  updates: Array<{ table: string; values: Record<string, unknown> }>;
  deletes: string[];
}

interface FakeClient {
  state: FakeState;
  from(table: string): unknown;
}

function fakeClient(): FakeClient {
  const state: FakeState = {
    deliveries: {},
    installations: {},
    mappings: {},
    updates: [],
    deletes: [],
  };

  function chain(table: string, operation: string, run: () => unknown) {
    const builder: Record<string, unknown> = {
      insert(row: Record<string, unknown>) {
        if (table === "github_webhook_events") {
          const id = String(row.delivery_id);
          if (id in state.deliveries) {
            return Promise.resolve({
              error: { code: "23505", message: "duplicate key value" },
            });
          }
          state.deliveries[id] = { ...row };
        }
        return Promise.resolve({ error: null });
      },
      upsert(rows: Record<string, unknown> | Record<string, unknown>[], _options?: unknown) {
        for (const row of Array.isArray(rows) ? rows : [rows]) {
          if (table === "github_webhook_events") {
            const id = String(row.delivery_id);
            if (id in state.deliveries) continue;
            state.deliveries[id] = { ...row };
          } else if (table === "github_app_installations") {
            state.installations[Number(row.installation_id)] = { ...row };
          } else if (table === "github_installation_users") {
            state.mappings[`${row.installation_id}:${row.user_id}`] = { ...row };
          }
        }
        return Promise.resolve({ error: null });
      },
      update(values: Record<string, unknown>) {
        state.updates.push({ table, values });
        return {
          eq(column: string, value: unknown) {
            if (table === "github_webhook_events" && column === "delivery_id") {
              const row = state.deliveries[String(value)];
              if (row) Object.assign(row, values);
            }
            return Promise.resolve({ error: null });
          },
        };
      },
      delete() {
        return {
          eq(column: string, value: unknown) {
            if (table === "github_app_installations" && column === "installation_id") {
              state.deletes.push(String(value));
              delete state.installations[Number(value)];
            }
            return Promise.resolve({ error: null });
          },
        };
      },
      select() {
        return {
          eq(column: string, value: unknown) {
            const rows = column === "github_user_id"
              ? [{ user_id: "mavly-user-1" }]
              : [];
            return Promise.resolve({
              data: value === 4242 ? rows : [],
              error: null,
            });
          },
        };
      },
      then(onFulfilled: (value: unknown) => unknown, onRejected?: (error: unknown) => unknown) {
        return Promise.resolve({ data: null, error: null, operation }).then(
          onFulfilled,
          onRejected,
        );
      },
    };
    return builder;
  }

  return {
    state,
    from(table: string) {
      return chain(table, "ready", () => null);
    },
  };
}

function installationPayload(
  name: string,
  overrides: Record<string, unknown> = {},
): { raw: string; body: Record<string, unknown> } {
  const body = {
    action: name.split(".")[1],
    installation: {
      id: 99,
      account_id: 4242,
      account: { login: "octocat", type: "User" },
      repository_selection: "selected",
      suspended_at: null,
      client_id: "Iv1.app",
    },
    ...overrides,
  };
  return { raw: JSON.stringify(body), body };
}

test("the webhook secret is server-only and read at call time", () => {
  assert.equal(githubWebhookSecret(ENV), SECRET);
  assert.equal(githubWebhookSecret({} as NodeJS.ProcessEnv), "");
  assert.equal(
    githubWebhookSecret({ GITHUB_APP_WEBHOOK_SECRET: "  " } as unknown as NodeJS.ProcessEnv),
    "",
  );
});

test("signature verification accepts only a correct sha256 HMAC over the raw body", () => {
  const raw = '{"installation":{"id":1}}';
  assert.equal(verifyGithubWebhookSignature(SECRET, raw, sign(raw)), true);
  assert.equal(verifyGithubWebhookSignature(SECRET, raw, sign(raw, "wrong-secret")), false);
  assert.equal(verifyGithubWebhookSignature(SECRET, `${raw} `, sign(raw)), false);
  assert.equal(verifyGithubWebhookSignature(SECRET, raw, null), false);
  assert.equal(verifyGithubWebhookSignature(SECRET, raw, "sha256=deadbeef"), false);
  assert.equal(verifyGithubWebhookSignature(SECRET, raw, "md5=abc"), false);
  assert.equal(verifyGithubWebhookSignature("", raw, sign(raw)), false);
  assert.equal(
    JSON.stringify(verifyGithubWebhookSignature(SECRET, raw, sign(raw))).includes(SECRET),
    false,
  );
});

test("a bad signature is rejected before any state is written", async () => {
  const client = fakeClient();
  const { raw } = installationPayload("installation.created");
  const result = await handleGithubWebhook({
    rawBody: raw,
    signature: sign(raw, "attacker"),
    deliveryId: "delivery-1",
    eventName: "installation.created",
    client: client as never,
    env: ENV,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 401);
  assert.equal(result.code, "invalid_signature");
  assert.deepEqual(Object.keys(client.state.deliveries), []);
  assert.deepEqual(Object.keys(client.state.installations), []);
});

test("a missing webhook secret fails closed", async () => {
  const result = await handleGithubWebhook({
    rawBody: "{}",
    signature: sign("{}"),
    deliveryId: "delivery-0",
    eventName: "installation.created",
    client: fakeClient() as never,
    env: {} as unknown as NodeJS.ProcessEnv,
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.status, 503);
  assert.equal(result.code, "not_configured");
});

test("a duplicate delivery id is a 200 and does not reapply lifecycle state", async () => {
  const client = fakeClient();
  const { raw } = installationPayload("installation.suspend");
  const input = {
    rawBody: raw,
    signature: sign(raw),
    deliveryId: "delivery-dup",
    eventName: "installation.suspend",
    client: client as never,
    env: ENV,
  };

  const first = await handleGithubWebhook(input);
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.equal(first.duplicate, false);
  assert.equal(first.event, "installation.suspend");
  assert.equal(client.state.installations[99]?.suspended, true);

  // A redelivery with different state must not overwrite the first result.
  const changed = {
    raw: JSON.stringify({
      action: "suspend",
      installation: {
        id: 99,
        account_id: 4242,
        account: { login: "octocat", type: "User" },
        repository_selection: "all",
        suspended_at: "2026-01-01T00:00:00Z",
        client_id: "Iv1.app",
      },
    }),
  };
  const second = await handleGithubWebhook({
    ...input,
    rawBody: changed.raw,
    signature: sign(changed.raw),
  });
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal(second.duplicate, true);
  assert.equal(client.state.installations[99]?.suspended, true);
  assert.equal(client.state.installations[99]?.repository_selection, "selected");
  assert.deepEqual(Object.keys(client.state.deliveries), ["delivery-dup"]);
});

test("all six lifecycle events parse into bounded installation state", () => {
  assert.deepEqual([...GITHUB_WEBHOOK_EVENTS], [
    "installation.created",
    "installation.deleted",
    "installation.suspend",
    "installation.unsuspend",
    "installation_repositories.added",
    "installation_repositories.removed",
  ]);

  const cases = [
    { name: "installation.created", suspended: false },
    { name: "installation.deleted", suspended: false },
    { name: "installation.suspend", suspended: true },
    { name: "installation.unsuspend", suspended: false },
    { name: "installation_repositories.added", suspended: false },
    { name: "installation_repositories.removed", suspended: false },
  ];
  for (const entry of cases) {
    const { body } = installationPayload(entry.name);
    const parsed = parseGithubWebhookEvent(entry.name, body);
    assert.ok(parsed, entry.name);
    assert.equal(parsed.name, entry.name);
    assert.equal(parsed.installationId, 99);
    assert.equal(parsed.targetId, 4242);
    assert.equal(parsed.accountLogin, "octocat");
    assert.equal(parsed.repositorySelection, "selected");
    assert.equal(parsed.suspended, entry.suspended, entry.name);
  }

  const added = parseGithubWebhookEvent("installation_repositories.added", {
    installation: { id: 7, account: { login: "org", type: "Organization" } },
    repositories_added: [{ id: 11 }, { id: 12 }, { id: 11 }],
  });
  assert.deepEqual(added?.repositoryIds, [11, 12]);
  assert.equal(added?.accountType, "Organization");

  assert.equal(parseGithubWebhookEvent("push", { installation: { id: 1 } }), null);
  assert.equal(parseGithubWebhookEvent("installation.created", { installation: {} }), null);
  assert.equal(parseGithubWebhookEvent("installation.created", {}), null);
});

test("deletion removes the installation and an unhandled event is recorded and ignored", async () => {
  const client = fakeClient();
  client.state.installations[99] = { installation_id: 99 };

  const created = installationPayload("installation.created");
  await handleGithubWebhook({
    rawBody: created.raw,
    signature: sign(created.raw),
    deliveryId: "delivery-create",
    eventName: "installation.created",
    client: client as never,
    env: ENV,
  });
  assert.deepEqual(client.state.mappings["99:mavly-user-1"]?.mapping, "connection");

  const deleted = installationPayload("installation.deleted");
  const removed = await handleGithubWebhook({
    rawBody: deleted.raw,
    signature: sign(deleted.raw),
    deliveryId: "delivery-delete",
    eventName: "installation.deleted",
    client: client as never,
    env: ENV,
  });
  assert.equal(removed.ok, true);
  assert.deepEqual(client.state.deletes, ["99"]);
  assert.equal(client.state.installations[99], undefined);

  const otherRaw = JSON.stringify({ action: "created" });
  const ignored = await handleGithubWebhook({
    rawBody: otherRaw,
    signature: sign(otherRaw),
    deliveryId: "delivery-other",
    eventName: "push",
    client: client as never,
    env: ENV,
  });
  assert.equal(ignored.ok, true);
  if (!ignored.ok) return;
  assert.equal(ignored.event, null);
  assert.equal(client.state.deliveries["delivery-other"]?.status, "ignored");
});

test("malformed delivery or event headers are refused safely", async () => {
  const client = fakeClient();
  const { raw } = installationPayload("installation.created");
  for (const input of [
    { deliveryId: null, eventName: "installation.created" },
    { deliveryId: "bad id", eventName: "installation.created" },
    { deliveryId: "delivery-1", eventName: null },
  ]) {
    const result = await handleGithubWebhook({
      rawBody: raw,
      signature: sign(raw),
      ...input,
      client: client as never,
      env: ENV,
    });
    assert.equal(result.ok, false);
    if (result.ok) continue;
    assert.equal(result.status, 400);
    assert.equal(result.code, "invalid_request");
  }
});

const sql = readFileSync("supabase/migrations/81_github_app_lifecycle.sql", "utf8");

test("migration 81: lifecycle, receipt and mapping tables with indexes", () => {
  assert.match(sql, /create table if not exists public\.github_app_installations/);
  assert.match(sql, /installation_id bigint primary key/);
  assert.match(sql, /target_id bigint/);
  assert.match(sql, /suspended boolean not null default false/);
  assert.match(sql, /repository_selection text/);
  assert.match(sql, /app_client_id text/);
  assert.match(sql, /updated_at timestamptz not null default now\(\)/);
  assert.match(sql, /create table if not exists public\.github_webhook_events/);
  assert.match(sql, /delivery_id text primary key/);
  assert.match(sql, /event_name text not null/);
  assert.match(sql, /payload_sha256 text not null/);
  assert.match(sql, /received_at timestamptz not null default now\(\)/);
  assert.match(sql, /processed_at timestamptz/);
  assert.match(sql, /status text not null default 'received'/);
  assert.match(sql, /create table if not exists public\.github_installation_users/);
  assert.match(sql, /mapping text not null default 'connection'/);
  assert.match(sql, /primary key \(installation_id, user_id\)/);
  assert.equal((sql.match(/create index if not exists/g) ?? []).length >= 6, true);
});

test("migration 81: owner-derived reads, service-role writes, no client write path", () => {
  assert.match(sql, /alter table public\.github_app_installations enable row level security/);
  assert.match(sql, /alter table public\.github_webhook_events enable row level security/);
  assert.match(sql, /alter table public\.github_installation_users enable row level security/);
  assert.match(sql, /gc\.github_user_id = github_app_installations\.target_id/);
  assert.match(sql, /github_connections/);
  assert.match(sql, /github_repository_connections/);
  assert.match(sql, /p\.user_id = \(select auth\.uid\(\)\)/);
  assert.match(sql, /revoke all on public\.github_app_installations from public, anon, authenticated/);
  assert.match(sql, /revoke all on public\.github_webhook_events from public, anon, authenticated/);
  assert.match(sql, /revoke all on public\.github_installation_users from public, anon, authenticated/);
  assert.match(sql, /grant all on public\.github_app_installations to service_role/);
  assert.match(sql, /grant all on public\.github_webhook_events to service_role/);
  assert.match(sql, /grant all on public\.github_installation_users to service_role/);
  assert.doesNotMatch(sql, /create policy[^\n]*for (insert|update|delete)/i);
});

test("migration 81: additive and non-destructive", () => {
  assert.doesNotMatch(sql, /\bdrop table\b/i);
  assert.doesNotMatch(sql, /\bdelete from\b/i);
  assert.doesNotMatch(sql, /\btruncate\b/i);
  assert.doesNotMatch(sql, /\balter table public\.github_connections\b/i);
  assert.doesNotMatch(sql, /\bdrop column\b/i);
  assert.doesNotMatch(sql, /GITHUB_APP_WEBHOOK_SECRET/);
});
