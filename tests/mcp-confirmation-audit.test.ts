/**
 * Confirmation lifecycle audit events.
 *
 * ⚠️ THESE ARE THE EVENTS AN INCIDENT REVIEW NEEDS. A tool-invocation record says
 * whether a call ran; these say whether a human was asked, what they answered, and
 * whether an approval was replayed. The tests below assert the event, the binding
 * (actor, project, tool, argument hash) and that no argument VALUES leak.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CONFIRMATION_AUDIT_EVENTS,
  CONFIRMATION_FIELD,
  createConfirmationProvider,
  operationHash,
  type ConfirmationAuditRecord,
} from "../src/lib/orchestration/mcp-confirmation";
import type { McpPrincipal } from "../src/lib/mcp/auth";
import type { RegisteredTool } from "../src/lib/mcp/tool-registry";
import {
  approve,
  deny,
  fakeStore,
  storeClient,
  type FakeConfirmationStore,
} from "./support/mcp-confirmation-store";

const PRINCIPAL: McpPrincipal = {
  userId: "11111111-1111-4111-8111-111111111111",
  email: "owner@example.test",
  scopes: ["read", "write", "deploy"],
  method: "session",
  projectIds: null,
};

const PROJECT_ID = "22222222-2222-4222-8222-222222222222";

function writeTool(): RegisteredTool {
  return {
    name: "mavly_write_project_file",
    description: "Write a project file.",
    scope: "write",
    usageCategory: "project_write",
    mutating: true,
    availability: "both",
    auditEvent: "mcp.tool.write",
    confirmation: { required: true, reason: "Writing a project file changes the project." },
    inputSchema: {},
  } as unknown as RegisteredTool;
}

function sink() {
  const records: ConfirmationAuditRecord[] = [];
  return {
    records,
    record(entry: ConfirmationAuditRecord) {
      records.push(entry);
    },
  };
}

test("a pending request emits exactly one requested event", async () => {
  const store = fakeStore();
  const audit = sink();
  const confirm = createConfirmationProvider({ client: storeClient(store, () => Date.now()), audit });

  const decision = await confirm({
    tool: writeTool(),
    principal: PRINCIPAL,
    projectId: PROJECT_ID,
    args: { projectId: PROJECT_ID, path: "src/app/page.tsx", content: "SECRET BODY" },
  });

  assert.equal(decision.ok, false);
  assert.equal(audit.records.length, 1);
  const [event] = audit.records;
  assert.equal(event.event, CONFIRMATION_AUDIT_EVENTS.requested);
  assert.equal(event.actorId, PRINCIPAL.userId);
  assert.equal(event.projectId, PROJECT_ID);
  assert.equal(event.toolName, "mavly_write_project_file");
  assert.equal(event.reason, null);
  assert.match(event.confirmationId ?? "", /^[0-9a-f-]{36}$/);
});

test("the requested event binds the operation hash, not the arguments", async () => {
  const store = fakeStore();
  const audit = sink();
  const confirm = createConfirmationProvider({ client: storeClient(store, () => Date.now()), audit });
  const args = { projectId: PROJECT_ID, path: "src/app/page.tsx", content: "SECRET BODY" };

  await confirm({ tool: writeTool(), principal: PRINCIPAL, projectId: PROJECT_ID, args });

  const [event] = audit.records;
  assert.equal(event.argumentsHash, operationHash(args));
  // ⚠️ NO ARGUMENT VALUES IN THE RECORD.
  const serialized = JSON.stringify(event);
  assert.equal(serialized.includes("SECRET BODY"), false);
  assert.equal(serialized.includes("src/app/page.tsx"), false);
});

test("a consumed approval emits approved, and the hash matches the request", async () => {
  const store = fakeStore();
  const audit = sink();
  const confirm = createConfirmationProvider({ client: storeClient(store, () => Date.now()), audit });
  const args = { projectId: PROJECT_ID, path: "src/app/page.tsx", content: "x" };

  const pending = await confirm({ tool: writeTool(), principal: PRINCIPAL, projectId: PROJECT_ID, args });
  assert.equal(pending.ok, false);
  const confirmationId = (pending.details as { confirmationId: string }).confirmationId;
  await approve(store, confirmationId);

  const consumed = await confirm({
    tool: writeTool(),
    principal: PRINCIPAL,
    projectId: PROJECT_ID,
    args: { ...args, [CONFIRMATION_FIELD]: confirmationId },
  });

  assert.equal(consumed.ok, true);
  assert.equal(audit.records.length, 2);
  const approved = audit.records[1];
  assert.equal(approved.event, CONFIRMATION_AUDIT_EVENTS.approved);
  assert.equal(approved.confirmationId, confirmationId);
  // ⚠️ THE HASH EXCLUDES confirmationId, so request and consume agree.
  assert.equal(approved.argumentsHash, audit.records[0].argumentsHash);
});

test("a denied approval emits rejected and does not execute", async () => {
  const store = fakeStore();
  const audit = sink();
  const confirm = createConfirmationProvider({ client: storeClient(store, () => Date.now()), audit });
  const args = { projectId: PROJECT_ID, path: "a.ts", content: "x" };

  const pending = await confirm({ tool: writeTool(), principal: PRINCIPAL, projectId: PROJECT_ID, args });
  assert.equal(pending.ok, false);
  const confirmationId = (pending.details as { confirmationId: string }).confirmationId;
  await deny(store, confirmationId);

  const decision = await confirm({
    tool: writeTool(),
    principal: PRINCIPAL,
    projectId: PROJECT_ID,
    args: { ...args, [CONFIRMATION_FIELD]: confirmationId },
  });

  assert.equal(decision.ok, false);
  const rejected = audit.records.find((r) => r.event === CONFIRMATION_AUDIT_EVENTS.rejected);
  assert.ok(rejected, "a denied approval must emit rejected");
  assert.equal(rejected.reason, "denied");
});

test("a replayed approval emits replayed", async () => {
  const store = fakeStore();
  const audit = sink();
  const confirm = createConfirmationProvider({ client: storeClient(store, () => Date.now()), audit });
  const args = { projectId: PROJECT_ID, path: "a.ts", content: "x" };

  const pending = await confirm({ tool: writeTool(), principal: PRINCIPAL, projectId: PROJECT_ID, args });
  assert.equal(pending.ok, false);
  const confirmationId = (pending.details as { confirmationId: string }).confirmationId;
  await approve(store, confirmationId);

  const first = await confirm({
    tool: writeTool(), principal: PRINCIPAL, projectId: PROJECT_ID,
    args: { ...args, [CONFIRMATION_FIELD]: confirmationId },
  });
  assert.equal(first.ok, true);

  const second = await confirm({
    tool: writeTool(), principal: PRINCIPAL, projectId: PROJECT_ID,
    args: { ...args, [CONFIRMATION_FIELD]: confirmationId },
  });
  assert.equal(second.ok, false);

  const replayed = audit.records.find((r) => r.event === CONFIRMATION_AUDIT_EVENTS.replayed);
  assert.ok(replayed, "a second consume of the same id must emit replayed");
  assert.equal(replayed.reason, "consumed");
});

test("an expired approval emits expired", async () => {
  const store = fakeStore();
  const audit = sink();
  let clock = Date.parse("2026-11-30T12:00:00.000Z");
  const now = () => clock;
  const confirm = createConfirmationProvider({
    client: storeClient(store, now),
    audit,
    now,
    ttlMinutes: 1,
  });
  const args = { projectId: PROJECT_ID, path: "a.ts", content: "x" };

  const pending = await confirm({ tool: writeTool(), principal: PRINCIPAL, projectId: PROJECT_ID, args });
  assert.equal(pending.ok, false);
  const confirmationId = (pending.details as { confirmationId: string }).confirmationId;
  await approve(store, confirmationId, now);

  clock += 2 * 60_000; // past the 1-minute TTL

  const decision = await confirm({
    tool: writeTool(), principal: PRINCIPAL, projectId: PROJECT_ID,
    args: { ...args, [CONFIRMATION_FIELD]: confirmationId },
  });
  assert.equal(decision.ok, false);

  const expired = audit.records.find((r) => r.event === CONFIRMATION_AUDIT_EVENTS.expired);
  assert.ok(expired, "an expired approval must emit expired");
  assert.equal(expired.reason, "expired");
});

test("an audit sink that throws does not change the decision", async () => {
  const store = fakeStore();
  const confirm = createConfirmationProvider({
    client: storeClient(store, () => Date.now()),
    audit: {
      record() {
        throw new Error("audit sink is down");
      },
    },
  });

  const decision = await confirm({
    tool: writeTool(),
    principal: PRINCIPAL,
    projectId: PROJECT_ID,
    args: { projectId: PROJECT_ID, path: "a.ts", content: "x" },
  });

  // ⚠️ STILL A PENDING CONFIRMATION, NOT AN ERROR. The audit outage is not a gate.
  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.code, "confirmation_required");
});

test("no audit event is emitted when no sink is configured", async () => {
  const store = fakeStore();
  const confirm = createConfirmationProvider({ client: storeClient(store, () => Date.now()) });
  const decision = await confirm({
    tool: writeTool(),
    principal: PRINCIPAL,
    projectId: PROJECT_ID,
    args: { projectId: PROJECT_ID, path: "a.ts", content: "x" },
  });
  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.code, "confirmation_required");
});
