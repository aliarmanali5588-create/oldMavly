/**
 * ═══ MCP TOOL CONFIRMATION — BEHAVIOUR ══════════════════════════════════════
 *
 * Deterministic tests for the confirmation gate. No network, no database: the store
 * is replaced by an in-memory implementation that reproduces the RPCs' decision
 * rules exactly, so a regression in the BINDING logic fails here rather than in
 * staging.
 *
 * ⚠️ THE POINT OF MOST OF THESE TESTS IS WHAT DOES *NOT* HAPPEN. An approval that
 * is replayed, altered, expired, denied or already consumed must refuse, and the
 * handler must not run.
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  CONFIRMATION_FIELD,
  confirmationEnvironment,
  confirmationImpact,
  createConfirmationProvider,
  decideConfirmation,
  operationArguments,
  operationHash,
} from "../src/lib/orchestration/mcp-confirmation";
import type { ConfirmationRow } from "../src/lib/orchestration/mcp-confirmation-store";
import { hashArguments } from "../src/lib/mcp/audit";
import { buildToolRegistry } from "../src/lib/mcp/tool-registry";
import type { ToolDeclaration } from "../src/lib/mcp/tool-registry";
import {
  fakeStore,
  storeClient,
  type FakeConfirmationStore as FakeStore,
} from "./support/mcp-confirmation-store";
import { z } from "zod";

// ── A representative mutating tool ──────────────────────────────────────────

const WRITE_TOOL: ToolDeclaration = {
  name: "mavly_write_project_file",
  description: "Write one file into a project. Requires the write scope and confirmation.",
  inputSchema: {
    projectId: z.string().min(1).max(64),
    path: z.string().min(1).max(400),
    content: z.string().max(4096),
    confirmationId: z.string().uuid().optional(),
  },
  scope: "write",
  effect: "mutating",
  audience: "both",
  productionAffecting: false,
  idempotent: true,
  usageCategory: "project-write",
  auditEvent: "mcp.tool.write",
  projectScoped: true,
};

const DEPLOY_TOOL: ToolDeclaration = {
  name: "mavly_deploy_project",
  description: "Deploy a project's frontend to production. Requires the deploy scope.",
  inputSchema: {
    projectId: z.string().min(1).max(64),
    confirmationId: z.string().uuid().optional(),
  },
  scope: "deploy",
  effect: "mutating",
  audience: "both",
  productionAffecting: true,
  idempotent: false,
  usageCategory: "deployment-write",
  auditEvent: "mcp.tool.deploy",
  projectScoped: true,
};

function tool(declaration: ToolDeclaration) {
  return buildToolRegistry([declaration]).get(declaration.name)!;
}

const PRINCIPAL = {
  userId: "11111111-1111-4111-8111-111111111111",
  scopes: ["read", "write", "deploy"] as const,
};

const PROJECT = "demo-project";

// ── An in-memory store that mirrors the RPCs ────────────────────────────────
// Shared with the audit suite so there is exactly one fake to keep honest.

function provider(store: FakeStore, nowMs: () => number, ttlMinutes = 30) {
  return createConfirmationProvider({
    now: nowMs,
    ttlMinutes,
    client: storeClient(store, nowMs),
  });
}

const ARGS = { projectId: PROJECT, path: "src/App.tsx", content: "export default function App(){}" };

// ── The hash binding ────────────────────────────────────────────────────────

test("the operation hash ignores the confirmation id", () => {
  const withoutId = operationHash(ARGS);
  const withId = operationHash({ ...ARGS, [CONFIRMATION_FIELD]: crypto.randomUUID() });
  // ⚠️ If these differed, no approval could ever be consumed: the request-time hash
  // would never match the retry-time hash.
  assert.equal(withId, withoutId);
});

test("the operation hash changes when any operation argument changes", () => {
  const base = operationHash(ARGS);
  assert.notEqual(operationHash({ ...ARGS, content: "different" }), base);
  assert.notEqual(operationHash({ ...ARGS, path: "src/Other.tsx" }), base);
  assert.notEqual(operationHash({ ...ARGS, projectId: "other-project" }), base);
});

test("the operation hash is stable across key order", () => {
  const a = operationHash({ projectId: PROJECT, path: "a", content: "b" });
  const b = operationHash({ content: "b", path: "a", projectId: PROJECT });
  assert.equal(a, b);
});

test("operationArguments strips only the confirmation id", () => {
  const stripped = operationArguments({ ...ARGS, [CONFIRMATION_FIELD]: "x" });
  assert.deepEqual(stripped, ARGS);
  assert.equal(CONFIRMATION_FIELD in stripped, false);
});

test("the hash matches the audit module's canonical hash of the same arguments", () => {
  // The audit log records `hashArguments(args)`; the approval binds `operationHash`.
  // For an operation with no confirmation id these must agree, or an auditor could
  // not correlate an approval with the invocation it authorized.
  assert.equal(operationHash(ARGS), hashArguments(ARGS));
});

// ── Leg 1: request ──────────────────────────────────────────────────────────

test("the first call records a pending confirmation and does not approve", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const decision = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });

  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.code, "confirmation_required");
  assert.equal(store.requests, 1);
  assert.equal(store.consumes, 0);
  assert.equal(store.rows.size, 1);

  const [row] = [...store.rows.values()];
  assert.equal(row.status, "pending");
  assert.equal(row.tool_name, WRITE_TOOL.name);
  assert.equal(row.project_id, PROJECT);
  assert.equal(row.arguments_hash, operationHash(ARGS));
  assert.equal(row.scope, "write");
});

test("the pending decision hands back the id the caller needs to retry", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const decision = await provider(store, now)({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });

  assert.equal(decision.ok, false);
  if (decision.ok) return;
  const id = decision.details?.confirmationId;
  assert.equal(typeof id, "string");
  assert.ok(store.rows.has(String(id)));
});

test("a confirmation is bound to the exact project", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  await provider(store, now)({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const [row] = [...store.rows.values()];
  assert.equal(row.project_id, PROJECT);
  assert.notEqual(row.project_id, "some-other-project");
});

test("a confirmation is bound to the exact tool", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  await provider(store, now)({
    tool: tool(DEPLOY_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { projectId: PROJECT },
  });
  const [row] = [...store.rows.values()];
  assert.equal(row.tool_name, "mavly_deploy_project");
});

test("the expiry is bounded and derived from the injected clock", async () => {
  const store = fakeStore();
  const start = Date.parse("2026-11-30T10:00:00Z");
  const now = () => start;
  await provider(store, now, 30)({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const [row] = [...store.rows.values()];
  assert.equal(Date.parse(row.expires_at), start + 30 * 60_000);
});

test("a deployment confirmation records the production environment", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  await provider(store, now)({
    tool: tool(DEPLOY_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { projectId: PROJECT },
  });
  const [row] = [...store.rows.values()];
  assert.equal(row.environment, "production");
  assert.equal(row.impact.productionAffecting, true);
});

test("confirmationEnvironment and confirmationImpact describe the tool", () => {
  assert.equal(confirmationEnvironment(tool(DEPLOY_TOOL)), "production");
  const impact = confirmationImpact(tool(DEPLOY_TOOL), PROJECT);
  assert.equal(impact.tool, "mavly_deploy_project");
  assert.equal(impact.scope, "deploy");
  assert.equal(impact.projectId, PROJECT);
  assert.equal(impact.productionAffecting, true);
});

test("a confirmation cannot be requested without a project", async () => {
  const store = fakeStore();
  const now = () => Date.now();
  const decision = await provider(store, now)({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: null,
    args: ARGS,
  });
  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.code, "forbidden");
  assert.equal(store.requests, 0);
});

// ── Leg 2: consume ──────────────────────────────────────────────────────────

test("an approved confirmation is consumed and permits the operation", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");

  const decided = await decideConfirmation(id, true, storeClient(store, now));
  assert.equal(decided.ok, true);

  const consumed = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, [CONFIRMATION_FIELD]: id },
  });
  assert.equal(consumed.ok, true);
  assert.equal(store.consumes, 1);
  assert.equal(store.rows.get(id)?.status, "consumed");
});

test("a denied confirmation never permits the operation", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");

  await decideConfirmation(id, false, storeClient(store, now));

  const consumed = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, [CONFIRMATION_FIELD]: id },
  });
  assert.equal(consumed.ok, false);
  if (consumed.ok) return;
  assert.equal(consumed.code, "forbidden");
});

test("an approval authorizes exactly one operation, not a class of them", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, true, storeClient(store, now));

  const first = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, [CONFIRMATION_FIELD]: id },
  });
  assert.equal(first.ok, true);

  // ⚠️ The replay. Same id, same arguments, same actor. Must refuse.
  const replay = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, [CONFIRMATION_FIELD]: id },
  });
  assert.equal(replay.ok, false);
  if (replay.ok) return;
  assert.equal(replay.code, "conflict");
});

test("an approval cannot be reused with altered arguments", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, true, storeClient(store, now));

  // ⚠️ THE ATTACK THIS BLOCKS: approve a harmless write, then swap the content.
  const altered = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, content: "malicious()", [CONFIRMATION_FIELD]: id },
  });
  assert.equal(altered.ok, false);
  if (altered.ok) return;
  assert.equal(altered.code, "conflict");
  // The approval was NOT burned by the attempt: it is still approved for the real args.
  assert.equal(store.rows.get(id)?.status, "approved");
});

test("an approval cannot be used against a different project", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, true, storeClient(store, now));

  const other = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: "another-project",
    args: { ...ARGS, projectId: "another-project", [CONFIRMATION_FIELD]: id },
  });
  assert.equal(other.ok, false);
  if (other.ok) return;
  assert.equal(other.code, "conflict");
});

test("an approval cannot be used against a different tool", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, true, storeClient(store, now));

  // ⚠️ Approve a file write, then try to spend it on a deploy.
  const crossed = await confirm({
    tool: tool(DEPLOY_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { projectId: PROJECT, [CONFIRMATION_FIELD]: id },
  });
  assert.equal(crossed.ok, false);
  if (crossed.ok) return;
  assert.equal(crossed.code, "conflict");
});

test("an expired confirmation is refused even if it was approved", async () => {
  const store = fakeStore();
  let clock = Date.parse("2026-11-30T10:00:00Z");
  const now = () => clock;
  const confirm = provider(store, now, 5);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, true, storeClient(store, now));

  // ⚠️ Advance past the 5-minute TTL, then try to spend the approval.
  clock += 6 * 60_000;

  const consumed = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, [CONFIRMATION_FIELD]: id },
  });
  assert.equal(consumed.ok, false);
  if (consumed.ok) return;
  assert.equal(consumed.code, "conflict");
});

test("an unapproved confirmation is refused", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");

  // No decide call: the row is still pending.
  const consumed = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, [CONFIRMATION_FIELD]: id },
  });
  assert.equal(consumed.ok, false);
  if (consumed.ok) return;
  assert.equal(consumed.code, "invalid_arguments");
});

test("an unknown confirmation id is refused", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const consumed = await provider(store, now)({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, [CONFIRMATION_FIELD]: crypto.randomUUID() },
  });
  assert.equal(consumed.ok, false);
  if (consumed.ok) return;
  assert.equal(consumed.code, "not_found");
});

test("a malformed confirmation id is refused without a store call", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const consumed = await provider(store, now)({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, [CONFIRMATION_FIELD]: "not-a-uuid" },
  });
  assert.equal(consumed.ok, false);
  if (consumed.ok) return;
  assert.equal(consumed.code, "invalid_arguments");
  assert.equal(store.consumes, 0);
});

// ── Provider failure ────────────────────────────────────────────────────────

test("a store outage refuses the operation instead of permitting it", async () => {
  const store = fakeStore();
  store.failNext = "08006"; // connection failure
  const now = () => Date.parse("2026-11-30T10:00:00Z");

  const decision = await provider(store, now)({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.code, "internal_error");
});

test("a missing migration disables the operation rather than allowing it", async () => {
  const store = fakeStore();
  store.failNext = "PGRST202";
  const now = () => Date.parse("2026-11-30T10:00:00Z");

  const decision = await provider(store, now)({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  assert.equal(decision.ok, false);
  if (decision.ok) return;
  assert.equal(decision.code, "feature_disabled");
});

// ── Deciding ────────────────────────────────────────────────────────────────

test("a decision is final in the direction it was made", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");

  const approved = await decideConfirmation(id, true, storeClient(store, now));
  assert.equal(approved.ok, true);

  // ⚠️ Flipping an approved row to denied is refused: the operation may be in flight.
  const flip = await decideConfirmation(id, false, storeClient(store, now));
  assert.equal(flip.ok, false);
  if (flip.ok) return;
  assert.equal(flip.code, "validation");
});

test("approving an already-approved confirmation is idempotent", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");

  const first = await decideConfirmation(id, true, storeClient(store, now));
  const second = await decideConfirmation(id, true, storeClient(store, now));
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
});

test("a consumed confirmation cannot be decided again", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const confirm = provider(store, now);

  const pending = await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, true, storeClient(store, now));
  await confirm({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: { ...ARGS, [CONFIRMATION_FIELD]: id },
  });

  const again = await decideConfirmation(id, true, storeClient(store, now));
  assert.equal(again.ok, false);
  if (again.ok) return;
  assert.equal(again.code, "consumed");
});

test("deciding an unknown confirmation is not found", async () => {
  const store = fakeStore();
  const now = () => Date.parse("2026-11-30T10:00:00Z");
  const decided = await decideConfirmation(crypto.randomUUID(), true, storeClient(store, now));
  assert.equal(decided.ok, false);
  if (decided.ok) return;
  assert.equal(decided.code, "not_found");
});

// ── TTL clamping ────────────────────────────────────────────────────────────

test("the TTL is clamped to a sane range", async () => {
  const store = fakeStore();
  const start = Date.parse("2026-11-30T10:00:00Z");
  const now = () => start;

  // A negative TTL must not create an already-expired confirmation.
  await provider(store, now, -5)({
    tool: tool(WRITE_TOOL),
    principal: PRINCIPAL as never,
    projectId: PROJECT,
    args: ARGS,
  });
  const [row] = [...store.rows.values()];
  assert.ok(Date.parse(row.expires_at) > start);
});
