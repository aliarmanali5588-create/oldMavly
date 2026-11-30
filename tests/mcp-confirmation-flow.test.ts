/**
 * ═══ MCP CONFIRMATION — END TO END THROUGH THE REAL EXECUTOR ════════════════
 *
 * The confirmation tests in `mcp-confirmation.test.ts` exercise the provider in
 * isolation. These go through `executeToolCall` with the real registry, the real
 * validator and the real provider, so they prove the pieces are wired together:
 * a mutating tool cannot run without an approval, and the approval it needs is the
 * one bound to the exact arguments it will run with.
 *
 * ⚠️ THE ASSERTION THAT MATTERS MOST IS `handlerRan === false`. Every refusal path
 * below checks it, because a gate that returns an error AFTER the handler ran is
 * not a gate.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { z } from "zod";

import {
  executeToolCall,
  type ExecutorDependencies,
  type ToolHandler,
} from "../src/lib/mcp/executor";
import { buildToolRegistry, type ToolDeclaration } from "../src/lib/mcp/tool-registry";
import { createMemoryAuditSink } from "../src/lib/mcp/audit";
import { createMcpRateLimiter } from "../src/lib/mcp/rate-limit";
import {
  createConfirmationProvider,
  decideConfirmation,
  operationHash,
} from "../src/lib/orchestration/mcp-confirmation";
import type { ConfirmationRow } from "../src/lib/orchestration/mcp-confirmation-store";
import type { McpPrincipal } from "../src/lib/mcp/auth";

// ── Fixture ─────────────────────────────────────────────────────────────────

const DECLARATIONS: ToolDeclaration[] = [
  {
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
  },
  {
    name: "mavly_get_project",
    description: "Read one project's metadata. Read-only and requires no confirmation.",
    inputSchema: { projectId: z.string().min(1).max(64) },
    scope: "read",
    effect: "read-only",
    audience: "both",
    productionAffecting: false,
    idempotent: true,
    usageCategory: "project-read",
    auditEvent: "mcp.tool.read",
    projectScoped: true,
  },
];

const PROJECT = "demo-project";
const PRINCIPAL: McpPrincipal = {
  userId: "11111111-1111-4111-8111-111111111111",
  email: "owner@example.test",
  scopes: ["read", "write"],
  method: "session",
  projectIds: null,
};

const ARGS = { projectId: PROJECT, path: "src/App.tsx", content: "export default 1" };

/** A store that mirrors migration 98's RPC rules. */
function fakeStore() {
  const rows = new Map<string, ConfirmationRow>();
  let requests = 0;
  let consumes = 0;
  const nowMs = () => Date.parse("2026-11-30T10:00:00Z");

  const client = {
    rpc: async (name: string, params: Record<string, unknown>) => {
      if (name === "request_mcp_tool_confirmation") {
        requests += 1;
        const id = crypto.randomUUID();
        const row: ConfirmationRow = {
          id,
          project_id: String(params.p_project_id),
          user_id: PRINCIPAL.userId,
          tool_name: String(params.p_tool_name),
          arguments_hash: String(params.p_arguments_hash),
          scope: params.p_scope as ConfirmationRow["scope"],
          environment: params.p_environment as ConfirmationRow["environment"],
          impact: {},
          status: "pending",
          requested_by: PRINCIPAL.userId,
          decided_by: null,
          decided_at: null,
          consumed_at: null,
          expires_at: String(params.p_expires_at),
          created_at: new Date(nowMs()).toISOString(),
        };
        rows.set(id, row);
        return { data: { ok: true, confirmation: row }, error: null };
      }
      if (name === "decide_mcp_tool_confirmation") {
        const row = rows.get(String(params.p_confirmation_id));
        if (!row) return { data: { ok: false, code: "not_found", error: "None." }, error: null };
        if (row.status === "consumed")
          return { data: { ok: false, code: "consumed", error: "Used." }, error: null };
        row.status = params.p_approve === true ? "approved" : "denied";
        row.decided_by = PRINCIPAL.userId;
        row.decided_at = new Date(nowMs()).toISOString();
        return { data: { ok: true, confirmation: row }, error: null };
      }
      if (name === "consume_mcp_tool_confirmation") {
        consumes += 1;
        const row = rows.get(String(params.p_confirmation_id));
        if (!row) return { data: { ok: false, code: "not_found", error: "None." }, error: null };
        if (row.project_id !== params.p_project_id)
          return { data: { ok: false, code: "mismatch", error: "Project." }, error: null };
        if (row.tool_name !== params.p_tool_name)
          return { data: { ok: false, code: "mismatch", error: "Tool." }, error: null };
        if (row.arguments_hash !== params.p_arguments_hash)
          return { data: { ok: false, code: "mismatch", error: "Args." }, error: null };
        if (row.status === "denied")
          return { data: { ok: false, code: "denied", error: "Denied." }, error: null };
        if (row.consumed_at || row.status === "consumed")
          return { data: { ok: false, code: "consumed", error: "Used." }, error: null };
        if (row.status !== "approved" || !row.decided_at)
          return { data: { ok: false, code: "validation", error: "Not approved." }, error: null };
        row.status = "consumed";
        row.consumed_at = new Date(nowMs()).toISOString();
        return {
          data: { ok: true, consumedAt: row.consumed_at, scope: row.scope, environment: row.environment },
          error: null,
        };
      }
      return { data: null, error: { code: "PGRST202", message: "unknown" } };
    },
  } as never;

  return { rows, client, nowMs, counts: () => ({ requests, consumes }) };
}

interface Harness {
  deps: ExecutorDependencies;
  store: ReturnType<typeof fakeStore>;
  ran: () => number;
}

function harness(): Harness {
  const store = fakeStore();
  let runs = 0;

  const handlers = new Map<string, ToolHandler>([
    [
      "mavly_write_project_file",
      async () => {
        runs += 1;
        return { written: true };
      },
    ],
    [
      "mavly_get_project",
      async () => {
        runs += 1;
        return { projectId: PROJECT };
      },
    ],
  ]);

  const deps: ExecutorDependencies = {
    registry: buildToolRegistry(DECLARATIONS),
    implementations: handlers,
    audit: createMemoryAuditSink(),
    rateLimiter: createMcpRateLimiter(),
    authorizeProject: async () => true,
    validate: (tool, args) => {
      const parsed = z.object(tool.inputSchema).safeParse(args ?? {});
      if (parsed.success) return { ok: true, value: parsed.data as Record<string, unknown> };
      const first = parsed.error.issues[0];
      return { ok: false, message: `${first?.path.join(".") || "(root)"}: ${first?.message}` };
    },
    confirm: createConfirmationProvider({
      now: store.nowMs,
      ttlMinutes: 30,
      client: store.client,
    }),
    limits: {
      rateLimitPerWindow: 100,
      rateLimitWindowSeconds: 60,
      toolTimeoutMs: 1000,
      maxOutputBytes: 4096,
      allowMutations: true,
      allowProductionOperations: true,
    },
  };

  return { deps, store, ran: () => runs };
}

// ── The gate ────────────────────────────────────────────────────────────────

test("a mutating tool does not run on the first call; it requests a confirmation", async () => {
  const { deps, store, ran } = harness();

  const result = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: ARGS,
    principal: PRINCIPAL,
    caller: "external",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "confirmation_required");
  assert.equal(ran(), 0, "the handler must not have run");
  assert.equal(store.counts().requests, 1);
  assert.equal(store.counts().consumes, 0);
  assert.equal(typeof result.details?.confirmationId, "string");
});

test("a read tool runs immediately and never touches the confirmation store", async () => {
  const { deps, store, ran } = harness();

  const result = await executeToolCall(deps, {
    toolName: "mavly_get_project",
    args: { projectId: PROJECT },
    principal: PRINCIPAL,
    caller: "external",
  });

  assert.equal(result.ok, true);
  assert.equal(ran(), 1);
  assert.equal(store.counts().requests, 0);
});

test("an approved retry executes exactly once", async () => {
  const { deps, store, ran } = harness();

  const pending = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: ARGS,
    principal: PRINCIPAL,
    caller: "external",
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  assert.ok(id);

  const decided = await decideConfirmation(id, true, store.client);
  assert.equal(decided.ok, true);

  const executed = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: { ...ARGS, confirmationId: id },
    principal: PRINCIPAL,
    caller: "external",
  });

  assert.equal(executed.ok, true);
  assert.equal(ran(), 1);
  assert.equal(store.counts().consumes, 1);
});

test("a denied confirmation prevents execution", async () => {
  const { deps, store, ran } = harness();

  const pending = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: ARGS,
    principal: PRINCIPAL,
    caller: "external",
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, false, store.client);

  const executed = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: { ...ARGS, confirmationId: id },
    principal: PRINCIPAL,
    caller: "external",
  });

  assert.equal(executed.ok, false);
  assert.equal(ran(), 0);
});

test("a replayed approval does not execute a second time", async () => {
  const { deps, store, ran } = harness();

  const pending = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: ARGS,
    principal: PRINCIPAL,
    caller: "external",
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, true, store.client);

  const first = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: { ...ARGS, confirmationId: id },
    principal: PRINCIPAL,
    caller: "external",
  });
  const replay = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: { ...ARGS, confirmationId: id },
    principal: PRINCIPAL,
    caller: "external",
  });

  assert.equal(first.ok, true);
  assert.equal(replay.ok, false);
  assert.equal(ran(), 1, "the handler must have run exactly once");
});

test("an approval for one file cannot write a different file", async () => {
  const { deps, store, ran } = harness();

  const pending = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: ARGS,
    principal: PRINCIPAL,
    caller: "external",
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, true, store.client);

  // ⚠️ The human approved `src/App.tsx`. This tries to write somewhere else.
  const altered = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: { ...ARGS, path: "src/Evil.tsx", confirmationId: id },
    principal: PRINCIPAL,
    caller: "external",
  });

  assert.equal(altered.ok, false);
  assert.equal(ran(), 0);
});

test("the approval binds the validated arguments, not the raw ones", async () => {
  const { deps, store } = harness();

  // An extra, undeclared field is stripped by the validator. The approval must bind
  // the STRIPPED set, because that is what the handler would run with.
  const pending = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: { ...ARGS, undeclared: "ignored" },
    principal: PRINCIPAL,
    caller: "external",
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  const row = store.rows.get(id);
  assert.ok(row);
  // The stored hash equals the hash of the declared arguments only.
  assert.equal(row.arguments_hash, operationHash(ARGS));
});

test("a write tool is refused for a read-only principal before any confirmation", async () => {
  const { deps, store, ran } = harness();

  const result = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: ARGS,
    principal: { ...PRINCIPAL, scopes: ["read"] },
    caller: "external",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "forbidden");
  assert.equal(ran(), 0);
  // ⚠️ No confirmation is created for a caller who could never use it.
  assert.equal(store.counts().requests, 0);
});

test("a mutating tool is refused for a project the caller does not own", async () => {
  const { deps, ran } = harness();
  const denied: ExecutorDependencies = { ...deps, authorizeProject: async () => false };

  const result = await executeToolCall(denied, {
    toolName: "mavly_write_project_file",
    args: ARGS,
    principal: PRINCIPAL,
    caller: "external",
  });

  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.code, "forbidden");
  assert.equal(ran(), 0);
});

test("a confirmation id supplied for a different project is refused", async () => {
  const { deps, store, ran } = harness();

  const pending = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: ARGS,
    principal: PRINCIPAL,
    caller: "external",
  });
  const id = String(pending.ok === false ? pending.details?.confirmationId : "");
  await decideConfirmation(id, true, store.client);

  const crossed = await executeToolCall(deps, {
    toolName: "mavly_write_project_file",
    args: { ...ARGS, projectId: "other-project", confirmationId: id },
    principal: PRINCIPAL,
    caller: "external",
  });

  assert.equal(crossed.ok, false);
  assert.equal(ran(), 0);
});

test("mutations disabled means the tool is refused regardless of approval", async () => {
  const { deps, store, ran } = harness();
  const locked: ExecutorDependencies = {
    ...deps,
    limits: { ...deps.limits, allowMutations: false },
  };

  const result = await executeToolCall(locked, {
    toolName: "mavly_write_project_file",
    args: ARGS,
    principal: PRINCIPAL,
    caller: "external",
  });

  assert.equal(result.ok, false);
  assert.equal(ran(), 0);
  assert.equal(store.counts().requests, 0);
});
