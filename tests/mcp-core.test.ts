import { test } from "node:test";
import assert from "node:assert/strict";

import {
  PERMISSION_SCOPES,
  scopeCovers,
  highestScope,
  anyScopeCovers,
  isPermissionScope,
  audienceAllows,
  requiresConfirmation,
} from "../src/lib/mcp/tool-permissions";
import {
  ToolRegistry,
  ToolDeclarationError,
  buildToolRegistry,
  authorizeToolCall,
  type ToolDeclaration,
} from "../src/lib/mcp/tool-registry";
import {
  readMcpConfig,
  isMcpProject,
  parseMcpCohort,
  mcpRefusal,
  DEFAULT_MCP_CONFIG,
} from "../src/lib/mcp/config";
import {
  resolveMcpPrincipal,
  scopesForSession,
  resolveAudience,
  INTERNAL_CALLER_HEADER,
} from "../src/lib/mcp/auth";
import {
  hashArguments,
  createMemoryAuditSink,
  emitAudit,
  createLoggingAuditSink,
} from "../src/lib/mcp/audit";
import {
  executeToolCall,
  boundAndRedact,
  type ExecutorDependencies,
  type ToolHandler,
} from "../src/lib/mcp/executor";
import { createMcpRateLimiter } from "../src/lib/mcp/rate-limit";
import { statusForCode, SAFE_MESSAGES, MCP_ERROR_CODES } from "../src/lib/mcp/errors";
import type { McpPrincipal } from "../src/lib/mcp/auth";

// ═══ Scope model ════════════════════════════════════════════════════════════

test("the four scopes are ordered read < write < deploy < destructive", () => {
  assert.deepEqual([...PERMISSION_SCOPES], ["read", "write", "deploy", "destructive"]);
});

test("a scope covers itself and everything below it", () => {
  assert.equal(scopeCovers("read", "read"), true);
  assert.equal(scopeCovers("write", "read"), true);
  assert.equal(scopeCovers("deploy", "write"), true);
  assert.equal(scopeCovers("destructive", "deploy"), true);
});

test("a lower scope never covers a higher one", () => {
  assert.equal(scopeCovers("read", "write"), false);
  assert.equal(scopeCovers("read", "deploy"), false);
  assert.equal(scopeCovers("write", "deploy"), false);
  assert.equal(scopeCovers("deploy", "destructive"), false);
});

test("an unknown scope covers nothing", () => {
  // Fails closed: a typo in a declaration must not grant access.
  assert.equal(scopeCovers("admin" as never, "read"), false);
  assert.equal(scopeCovers("read", "admin" as never), false);
});

test("the highest scope in a set is found", () => {
  assert.equal(highestScope(["read", "deploy"]), "deploy");
  assert.equal(highestScope([]), null);
  assert.equal(highestScope(["nonsense"]), null);
});

test("any held scope can satisfy a requirement", () => {
  assert.equal(anyScopeCovers(["read", "deploy"], "write"), true);
  assert.equal(anyScopeCovers(["read"], "write"), false);
});

test("scope validation rejects non-scopes", () => {
  assert.equal(isPermissionScope("read"), true);
  assert.equal(isPermissionScope("admin"), false);
  assert.equal(isPermissionScope(null), false);
});

test("audience rules", () => {
  assert.equal(audienceAllows("both", "internal"), true);
  assert.equal(audienceAllows("both", "external"), true);
  assert.equal(audienceAllows("internal", "external"), false);
  assert.equal(audienceAllows("external", "internal"), false);
});

test("confirmation is required for destructive, production and mutating operations", () => {
  assert.equal(requiresConfirmation({ mutating: false, scope: "read", productionAffecting: false }).required, false);
  assert.equal(requiresConfirmation({ mutating: true, scope: "write", productionAffecting: false }).required, true);
  assert.equal(requiresConfirmation({ mutating: true, scope: "deploy", productionAffecting: true }).required, true);
  assert.equal(requiresConfirmation({ mutating: true, scope: "destructive", productionAffecting: false }).required, true);
});

// ═══ Registry validation ════════════════════════════════════════════════════

const baseTool = (overrides: Partial<ToolDeclaration> = {}): ToolDeclaration => ({
  name: "mavly_list_projects",
  description: "List the projects owned by the authenticated user, newest first.",
  inputSchema: {},
  scope: "read",
  effect: "read-only",
  audience: "both",
  productionAffecting: false,
  idempotent: true,
  usageCategory: "project-read",
  auditEvent: "mcp.tool.read",
  projectScoped: false,
  ...overrides,
});

test("a valid tool registers", () => {
  const registry = new ToolRegistry();
  registry.register(baseTool());
  assert.equal(registry.has("mavly_list_projects"), true);
});

test("an unnamespaced tool name is refused", () => {
  const registry = new ToolRegistry();
  assert.throws(() => registry.register(baseTool({ name: "list_projects" })), ToolDeclarationError);
});

test("a duplicate tool name is refused", () => {
  const registry = new ToolRegistry();
  registry.register(baseTool());
  assert.throws(() => registry.register(baseTool()), ToolDeclarationError);
});

test("a tool with a throwaway description is refused", () => {
  const registry = new ToolRegistry();
  assert.throws(() => registry.register(baseTool({ description: "Lists." })), ToolDeclarationError);
});

test("a mutating tool cannot skip confirmation", () => {
  const registry = new ToolRegistry();
  // The declaration claims mutating but read scope, which the registry rejects.
  assert.throws(
    () => registry.register(baseTool({ effect: "mutating", scope: "read" })),
    ToolDeclarationError,
  );
});

test("a read-only tool cannot claim a write scope", () => {
  const registry = new ToolRegistry();
  assert.throws(
    () => registry.register(baseTool({ effect: "read-only", scope: "write" })),
    ToolDeclarationError,
  );
});

test("a production-affecting tool cannot be read-scoped", () => {
  const registry = new ToolRegistry();
  assert.throws(
    () => registry.register(baseTool({ productionAffecting: true, scope: "read" })),
    ToolDeclarationError,
  );
});

test("the registry lists tools in a stable order", () => {
  const registry = buildToolRegistry([
    baseTool({ name: "mavly_b_tool" }),
    baseTool({ name: "mavly_a_tool" }),
  ]);
  assert.deepEqual(registry.list().map((tool) => tool.name), ["mavly_a_tool", "mavly_b_tool"]);
});

test("tools are filtered by audience for discovery", () => {
  const registry = buildToolRegistry([
    baseTool({ name: "mavly_public_tool", audience: "both" }),
    baseTool({ name: "mavly_internal_tool", audience: "internal" }),
  ]);
  assert.equal(registry.listForAudience("external").length, 1);
  assert.equal(registry.listForAudience("internal").length, 2);
});

// ═══ Authorization ══════════════════════════════════════════════════════════

const registry = buildToolRegistry([
  baseTool({ name: "mavly_read_tool" }),
  baseTool({
    name: "mavly_write_tool",
    description: "Write a file into a project the caller owns.",
    scope: "write",
    effect: "mutating",
    usageCategory: "project-write",
    auditEvent: "mcp.tool.write",
    projectScoped: true,
  }),
  baseTool({
    name: "mavly_deploy_tool",
    description: "Deploy a project to production, which changes what users see.",
    scope: "deploy",
    effect: "mutating",
    productionAffecting: true,
    usageCategory: "deployment-write",
    auditEvent: "mcp.tool.deploy",
    projectScoped: true,
  }),
  baseTool({
    name: "mavly_internal_tool",
    description: "An internal-only diagnostic tool for Mavly agents.",
    audience: "internal",
  }),
]);

const ALLOW_ALL = { allowMutations: true, allowProductionOperations: true };

test("a read token can invoke a read tool", () => {
  const result = authorizeToolCall(registry, {
    toolName: "mavly_read_tool",
    heldScopes: ["read"],
    caller: "external",
    ...ALLOW_ALL,
  });
  assert.equal(result.ok, true);
});

test("a read token cannot invoke a write tool", () => {
  const result = authorizeToolCall(registry, {
    toolName: "mavly_write_tool",
    heldScopes: ["read"],
    caller: "external",
    ...ALLOW_ALL,
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "scope_denied");
});

test("a write token cannot invoke a deploy tool", () => {
  const result = authorizeToolCall(registry, {
    toolName: "mavly_deploy_tool",
    heldScopes: ["write"],
    caller: "external",
    ...ALLOW_ALL,
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "scope_denied");
});

test("a deploy token can invoke read and write tools", () => {
  for (const toolName of ["mavly_read_tool", "mavly_write_tool", "mavly_deploy_tool"]) {
    const result = authorizeToolCall(registry, {
      toolName,
      heldScopes: ["deploy"],
      caller: "external",
      ...ALLOW_ALL,
    });
    assert.equal(result.ok, true, toolName);
  }
});

test("an unknown tool is refused", () => {
  const result = authorizeToolCall(registry, {
    toolName: "mavly_does_not_exist",
    heldScopes: ["destructive"],
    caller: "external",
    ...ALLOW_ALL,
  });
  assert.equal(result.ok === false && result.code, "unknown_tool");
});

test("an external client cannot invoke an internal-only tool", () => {
  const result = authorizeToolCall(registry, {
    toolName: "mavly_internal_tool",
    heldScopes: ["destructive"],
    caller: "external",
    ...ALLOW_ALL,
  });
  assert.equal(result.ok === false && result.code, "audience_denied");
});

test("mutations are refused when the deployment disables them", () => {
  const result = authorizeToolCall(registry, {
    toolName: "mavly_write_tool",
    heldScopes: ["write"],
    caller: "external",
    allowMutations: false,
    allowProductionOperations: true,
  });
  assert.equal(result.ok === false && result.code, "mutations_disabled");
});

test("production operations are refused when the deployment disables them", () => {
  const result = authorizeToolCall(registry, {
    toolName: "mavly_deploy_tool",
    heldScopes: ["deploy"],
    caller: "external",
    allowMutations: true,
    allowProductionOperations: false,
  });
  assert.equal(result.ok === false && result.code, "production_disabled");
});

test("read tools still work when mutations are disabled", () => {
  const result = authorizeToolCall(registry, {
    toolName: "mavly_read_tool",
    heldScopes: ["read"],
    caller: "external",
    allowMutations: false,
    allowProductionOperations: false,
  });
  assert.equal(result.ok, true);
});

// ═══ Config ═════════════════════════════════════════════════════════════════

test("MCP is disabled by default, with mutations and production off", () => {
  const config = readMcpConfig({} as NodeJS.ProcessEnv);
  assert.equal(config.enabled, false);
  assert.equal(config.allowMutations, false);
  assert.equal(config.allowProductionOperations, false);
  assert.equal(DEFAULT_MCP_CONFIG.allowedOrigins.length, 0);
});

test("the flag enables MCP", () => {
  const config = readMcpConfig({ MAVLY_MCP_ENABLED: "1" } as unknown as NodeJS.ProcessEnv);
  assert.equal(config.enabled, true);
});

test("mutations require their own flag", () => {
  const config = readMcpConfig({
    MAVLY_MCP_ENABLED: "1",
    MAVLY_MCP_ALLOW_MUTATIONS: "1",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(config.allowMutations, true);
  assert.equal(config.allowProductionOperations, false);
});

test("an empty origin allowlist means same-origin only, not any origin", () => {
  const config = readMcpConfig({ MAVLY_MCP_ENABLED: "1" } as unknown as NodeJS.ProcessEnv);
  assert.deepEqual(config.allowedOrigins, []);
});

test("origins are parsed from a comma list", () => {
  const config = readMcpConfig({
    MAVLY_MCP_ALLOWED_ORIGINS: "https://mavly.app, https://chat.mavly.app",
  } as unknown as NodeJS.ProcessEnv);
  assert.deepEqual(config.allowedOrigins, ["https://mavly.app", "https://chat.mavly.app"]);
});

test("bounds are clamped", () => {
  const config = readMcpConfig({
    MAVLY_MCP_RATE_LIMIT: "999999",
    MAVLY_MCP_TOOL_TIMEOUT_MS: "9999999",
    MAVLY_MCP_MAX_OUTPUT_BYTES: "999999999",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(config.rateLimitPerWindow, 1000);
  assert.equal(config.toolTimeoutMs, 120_000);
  assert.equal(config.maxOutputBytes, 1024 * 1024);
});

test("the cohort gates projects", () => {
  const env = {
    MAVLY_MCP_ENABLED: "1",
    MAVLY_MCP_PROJECTS: "p1",
  } as unknown as NodeJS.ProcessEnv;
  assert.equal(isMcpProject("p1", env), true);
  assert.equal(isMcpProject("p2", env), false);
});

test("cohort parsing", () => {
  assert.equal(parseMcpCohort(undefined), null);
  assert.equal(parseMcpCohort("*"), "all");
});

test("refusals explain themselves", () => {
  assert.match(mcpRefusal("disabled"), /disabled/i);
  assert.match(mcpRefusal("not_in_cohort"), /cohort/i);
});

// ═══ Auth ═══════════════════════════════════════════════════════════════════

test("no session is a refusal, never an anonymous principal", async () => {
  const result = await resolveMcpPrincipal({ resolveUser: async () => null });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "no_credential");
  assert.equal(result.ok === false && result.status, 401);
});

test("an auth service failure is a 503, not a 401", async () => {
  const result = await resolveMcpPrincipal({
    resolveUser: async () => {
      throw new Error("supabase down");
    },
  });
  assert.equal(result.ok === false && result.code, "auth_unavailable");
  assert.equal(result.ok === false && result.status, 503);
});

test("a verified session yields a principal", async () => {
  const result = await resolveMcpPrincipal({
    resolveUser: async () => ({ id: "user-1", email: "a@b.c" }),
    env: {} as NodeJS.ProcessEnv,
  });
  assert.equal(result.ok, true);
  assert.equal(result.ok === true && result.principal.userId, "user-1");
  assert.equal(result.ok === true && result.principal.method, "session");
});

test("a session with an empty id is refused", async () => {
  const result = await resolveMcpPrincipal({ resolveUser: async () => ({ id: "  " }) });
  assert.equal(result.ok, false);
});

test("session scopes start read-only", () => {
  assert.deepEqual(scopesForSession({} as NodeJS.ProcessEnv), ["read"]);
});

test("mutations add write", () => {
  assert.deepEqual(
    scopesForSession({ MAVLY_MCP_ALLOW_MUTATIONS: "1" } as unknown as NodeJS.ProcessEnv),
    ["read", "write"],
  );
});

test("production adds deploy only when mutations are also on", () => {
  assert.deepEqual(
    scopesForSession({
      MAVLY_MCP_ALLOW_MUTATIONS: "1",
      MAVLY_MCP_ALLOW_PRODUCTION: "1",
    } as unknown as NodeJS.ProcessEnv),
    ["read", "write", "deploy"],
  );
  // Production without mutations is incoherent and grants nothing extra.
  assert.deepEqual(
    scopesForSession({ MAVLY_MCP_ALLOW_PRODUCTION: "1" } as unknown as NodeJS.ProcessEnv),
    ["read"],
  );
});

test("a session never receives the destructive scope", () => {
  const scopes = scopesForSession({
    MAVLY_MCP_ALLOW_MUTATIONS: "1",
    MAVLY_MCP_ALLOW_PRODUCTION: "1",
    MAVLY_MCP_ALLOW_DESTRUCTIVE: "1",
  } as unknown as NodeJS.ProcessEnv);
  assert.equal(scopes.includes("destructive"), false);
});

test("a caller is external unless it proves otherwise", () => {
  const headers = new Headers();
  assert.equal(resolveAudience({ headers, internalSecret: "s3cret" }), "external");
});

test("a wrong internal secret does not grant internal audience", () => {
  const headers = new Headers({ [INTERNAL_CALLER_HEADER]: "wrong" });
  assert.equal(resolveAudience({ headers, internalSecret: "s3cret" }), "external");
});

test("a correct internal secret grants internal audience", () => {
  const headers = new Headers({ [INTERNAL_CALLER_HEADER]: "s3cret" });
  assert.equal(resolveAudience({ headers, internalSecret: "s3cret" }), "internal");
});

test("no configured secret means nobody is internal", () => {
  const headers = new Headers({ [INTERNAL_CALLER_HEADER]: "anything" });
  assert.equal(resolveAudience({ headers, internalSecret: null }), "external");
});

// ═══ Audit ══════════════════════════════════════════════════════════════════

test("argument hashing is stable regardless of key order", () => {
  const a = hashArguments({ b: 2, a: 1 });
  const b = hashArguments({ a: 1, b: 2 });
  assert.equal(a, b);
});

test("different arguments hash differently", () => {
  assert.notEqual(hashArguments({ a: 1 }), hashArguments({ a: 2 }));
});

test("the hash is a sha256 hex digest", () => {
  assert.match(hashArguments({ a: 1 }), /^[a-f0-9]{64}$/);
});

test("the audit record never contains the arguments", () => {
  const sink = createMemoryAuditSink();
  const secretArgs = { projectId: "p1", value: "sk-live-supersecret" };
  const record = {
    at: new Date().toISOString(),
    traceId: "t",
    actorId: "u",
    caller: "external" as const,
    toolName: "mavly_write_tool",
    projectId: "p1",
    requiredScope: "write" as const,
    status: "succeeded" as const,
    durationMs: 1,
    requestHash: hashArguments(secretArgs),
    errorCode: null,
    usageCategory: "project-write" as const,
    truncated: false,
  };
  sink.record(record);
  const serialized = JSON.stringify(sink.records);
  assert.equal(serialized.includes("supersecret"), false);
});

test("a broken audit sink does not throw into the caller", async () => {
  const broken = {
    record() {
      throw new Error("sink down");
    },
  };
  let failures = 0;
  await emitAudit(broken, {} as never, () => {
    failures += 1;
  });
  assert.equal(failures, 1);
});

test("the logging sink redacts its fields", () => {
  const lines: string[] = [];
  const sink = createLoggingAuditSink((line) => lines.push(line));
  sink.record({
    at: new Date().toISOString(),
    traceId: "t",
    actorId: "u",
    caller: "external",
    toolName: "mavly_read_tool",
    projectId: null,
    requiredScope: "read",
    status: "succeeded",
    durationMs: 5,
    requestHash: "h",
    errorCode: null,
    usageCategory: "project-read",
    truncated: false,
  });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /mcp\.tool\.invocation/);
});

// ═══ Executor ═══════════════════════════════════════════════════════════════

const principal = (scopes: McpPrincipal["scopes"]): McpPrincipal => ({
  userId: "user-1",
  email: null,
  scopes,
  method: "session",
  projectIds: null,
});

function buildExecutor(overrides: Partial<ExecutorDependencies> = {}): ExecutorDependencies {
  return {
    registry,
    implementations: new Map<string, ToolHandler>([
      ["mavly_read_tool", async () => ({ items: [] })],
      ["mavly_write_tool", async () => ({ written: true })],
      ["mavly_deploy_tool", async () => ({ deployed: true })],
    ]),
    audit: createMemoryAuditSink(),
    rateLimiter: createMcpRateLimiter(),
    authorizeProject: async () => true,
    validate: (_tool, args) => ({ ok: true, value: (args ?? {}) as Record<string, unknown> }),
    confirm: async () => ({ ok: true as const }),
    limits: {
      rateLimitPerWindow: 100,
      rateLimitWindowSeconds: 60,
      toolTimeoutMs: 1000,
      maxOutputBytes: 4096,
      allowMutations: true,
      allowProductionOperations: true,
    },
    ...overrides,
  };
}

test("a permitted read call succeeds", async () => {
  const deps = buildExecutor();
  const result = await executeToolCall(deps, {
    toolName: "mavly_read_tool",
    args: {},
    principal: principal(["read"]),
    caller: "external",
  });
  assert.equal(result.ok, true);
});

test("a read token cannot execute a write tool", async () => {
  const deps = buildExecutor();
  const result = await executeToolCall(deps, {
    toolName: "mavly_write_tool",
    args: { projectId: "p1" },
    principal: principal(["read"]),
    caller: "external",
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "forbidden");
});

test("a project the caller does not own is refused", async () => {
  const deps = buildExecutor({ authorizeProject: async () => false });
  const result = await executeToolCall(deps, {
    toolName: "mavly_write_tool",
    args: { projectId: "someone-elses-project" },
    principal: principal(["write"]),
    caller: "external",
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, "forbidden");
});

test("knowing a project id is not access to it", async () => {
  // The core cross-tenant test: a valid-looking id belonging to another user.
  let handlerRan = false;
  const deps = buildExecutor({
    authorizeProject: async () => false,
    implementations: new Map([
      [
        "mavly_write_tool",
        async () => {
          handlerRan = true;
          return {};
        },
      ],
    ]),
  });
  const result = await executeToolCall(deps, {
    toolName: "mavly_write_tool",
    args: { projectId: "00000000-0000-0000-0000-000000000000" },
    principal: principal(["write"]),
    caller: "external",
  });
  assert.equal(result.ok, false);
  assert.equal(handlerRan, false);
});

test("a project-scoped tool without a project id is refused", async () => {
  const deps = buildExecutor();
  const result = await executeToolCall(deps, {
    toolName: "mavly_write_tool",
    args: {},
    principal: principal(["write"]),
    caller: "external",
  });
  assert.equal(result.ok === false && result.code, "invalid_arguments");
});

test("a mutating tool without confirmation is refused", async () => {
  const deps = buildExecutor({
    confirm: async () => ({
      ok: false as const,
      code: "confirmation_required" as const,
      message: "Approve this operation in Mavly and retry.",
    }),
  });
  const result = await executeToolCall(deps, {
    toolName: "mavly_write_tool",
    args: { projectId: "p1" },
    principal: principal(["write"]),
    caller: "external",
  });
  assert.equal(result.ok === false && result.code, "confirmation_required");
});

test("a pending confirmation's details reach the caller so it can retry", async () => {
  const deps = buildExecutor({
    confirm: async () => ({
      ok: false as const,
      code: "confirmation_required" as const,
      message: "Waiting for approval.",
      details: { confirmationId: "11111111-1111-4111-8111-111111111111" },
    }),
  });
  const result = await executeToolCall(deps, {
    toolName: "mavly_write_tool",
    args: { projectId: "p1" },
    principal: principal(["write"]),
    caller: "external",
  });
  assert.equal(result.ok, false);
  if (result.ok !== false) return;
  assert.equal(result.details?.confirmationId, "11111111-1111-4111-8111-111111111111");
});

test("a confirmation provider that throws denies rather than runs", async () => {
  const deps = buildExecutor({
    confirm: async () => {
      throw new Error("store unavailable");
    },
  });
  let threw = false;
  let result;
  try {
    result = await executeToolCall(deps, {
      toolName: "mavly_write_tool",
      args: { projectId: "p1" },
      principal: principal(["write"]),
      caller: "external",
    });
  } catch {
    threw = true;
  }
  // ⚠️ The executor must not crash the transport, and must not run the handler.
  assert.equal(threw, false);
  assert.equal(result?.ok, false);
});

test("with no confirmation provider, a mutating tool is refused rather than run", async () => {
  const deps = buildExecutor({ confirm: undefined });
  const result = await executeToolCall(deps, {
    toolName: "mavly_write_tool",
    args: { projectId: "p1" },
    principal: principal(["write"]),
    caller: "external",
  });
  assert.equal(result.ok === false && result.code, "confirmation_required");
});

test("a read tool needs no confirmation", async () => {
  let confirmCalls = 0;
  const deps = buildExecutor({
    confirm: async () => {
      confirmCalls += 1;
      return { ok: true as const };
    },
  });
  await executeToolCall(deps, {
    toolName: "mavly_read_tool",
    args: {},
    principal: principal(["read"]),
    caller: "external",
  });
  assert.equal(confirmCalls, 0);
});

test("invalid arguments are refused before the handler runs", async () => {
  let handlerRan = false;
  const deps = buildExecutor({
    validate: () => ({ ok: false, message: "projectId must be a string" }),
    implementations: new Map([
      [
        "mavly_read_tool",
        async () => {
          handlerRan = true;
          return {};
        },
      ],
    ]),
  });
  const result = await executeToolCall(deps, {
    toolName: "mavly_read_tool",
    args: { projectId: 42 },
    principal: principal(["read"]),
    caller: "external",
  });
  assert.equal(result.ok === false && result.code, "invalid_arguments");
  assert.equal(handlerRan, false);
});

test("a handler that throws yields a structured error, not a crash", async () => {
  const deps = buildExecutor({
    implementations: new Map([
      [
        "mavly_read_tool",
        async () => {
          throw new Error("provider exploded with a connection string in it");
        },
      ],
    ]),
  });
  const result = await executeToolCall(deps, {
    toolName: "mavly_read_tool",
    args: {},
    principal: principal(["read"]),
    caller: "external",
  });
  assert.equal(result.ok, false);
  // ⚠️ The internal message must not leak.
  assert.equal(JSON.stringify(result).includes("connection string"), false);
});

test("a slow handler times out", async () => {
  const deps = buildExecutor({
    limits: {
      rateLimitPerWindow: 100,
      rateLimitWindowSeconds: 60,
      toolTimeoutMs: 20,
      maxOutputBytes: 4096,
      allowMutations: true,
      allowProductionOperations: true,
    },
    implementations: new Map([
      [
        "mavly_read_tool",
        () => new Promise(() => {
          /* never resolves */
        }),
      ],
    ]),
  });
  const result = await executeToolCall(deps, {
    toolName: "mavly_read_tool",
    args: {},
    principal: principal(["read"]),
    caller: "external",
  });
  assert.equal(result.ok === false && result.code, "timeout");
});

test("rate limiting refuses after the window budget is spent", async () => {
  const deps = buildExecutor({
    limits: {
      rateLimitPerWindow: 2,
      rateLimitWindowSeconds: 60,
      toolTimeoutMs: 1000,
      maxOutputBytes: 4096,
      allowMutations: true,
      allowProductionOperations: true,
    },
  });
  const call = () =>
    executeToolCall(deps, {
      toolName: "mavly_read_tool",
      args: {},
      principal: principal(["read"]),
      caller: "external",
    });
  assert.equal((await call()).ok, true);
  assert.equal((await call()).ok, true);
  const third = await call();
  assert.equal(third.ok === false && third.code, "rate_limited");
});

test("rate limits are per principal", async () => {
  const deps = buildExecutor({
    limits: {
      rateLimitPerWindow: 1,
      rateLimitWindowSeconds: 60,
      toolTimeoutMs: 1000,
      maxOutputBytes: 4096,
      allowMutations: true,
      allowProductionOperations: true,
    },
  });
  const first = await executeToolCall(deps, {
    toolName: "mavly_read_tool",
    args: {},
    principal: principal(["read"]),
    caller: "external",
  });
  const other = await executeToolCall(deps, {
    toolName: "mavly_read_tool",
    args: {},
    principal: { ...principal(["read"]), userId: "user-2" },
    caller: "external",
  });
  assert.equal(first.ok, true);
  assert.equal(other.ok, true);
});

test("every invocation is audited, including denials", async () => {
  const audit = createMemoryAuditSink();
  const deps = buildExecutor({ audit });

  await executeToolCall(deps, {
    toolName: "mavly_read_tool",
    args: {},
    principal: principal(["read"]),
    caller: "external",
  });
  await executeToolCall(deps, {
    toolName: "mavly_write_tool",
    args: { projectId: "p1" },
    principal: principal(["read"]),
    caller: "external",
  });

  assert.equal(audit.records.length, 2);
  assert.equal(audit.records[0].status, "succeeded");
  assert.equal(audit.records[1].status, "denied");
});

test("the audit record names the actor and tool but not the arguments", async () => {
  const audit = createMemoryAuditSink();
  const deps = buildExecutor({ audit });
  await executeToolCall(deps, {
    toolName: "mavly_write_tool",
    args: { projectId: "p1", content: "sk-live-abcdef123456" },
    principal: principal(["write"]),
    caller: "external",
  });
  const serialized = JSON.stringify(audit.records);
  assert.equal(serialized.includes("sk-live-abcdef123456"), false);
  assert.match(serialized, /user-1/);
  assert.match(serialized, /mavly_write_tool/);
});

test("a declared tool with no implementation fails safely", async () => {
  const deps = buildExecutor({ implementations: new Map() });
  const result = await executeToolCall(deps, {
    toolName: "mavly_read_tool",
    args: {},
    principal: principal(["read"]),
    caller: "external",
  });
  assert.equal(result.ok === false && result.code, "internal_error");
});

// ═══ Output bounding ════════════════════════════════════════════════════════

test("small output passes through unchanged", () => {
  const result = boundAndRedact({ a: 1 }, 4096);
  assert.deepEqual(result.value, { a: 1 });
  assert.equal(result.truncated, false);
});

test("oversized output is replaced with a parseable message, not cut mid-JSON", () => {
  const big = { items: Array.from({ length: 5000 }, (_, index) => ({ index })) };
  const result = boundAndRedact(big, 1024);
  assert.equal(result.truncated, true);
  // ⚠️ The replacement must itself be valid JSON, or the client crashes.
  assert.doesNotThrow(() => JSON.stringify(result.value));
  assert.match(JSON.stringify(result.value), /exceeded/);
});

test("secrets in output are redacted", () => {
  const result = boundAndRedact(
    { note: "token sk-live-abcdef1234567890 and Bearer eyJhbGciOiJIUzI1NiJ9.abc.def" },
    4096,
  );
  const serialized = JSON.stringify(result.value);
  assert.equal(serialized.includes("sk-live-abcdef1234567890"), false);
});

// ═══ Error mapping ══════════════════════════════════════════════════════════

test("every error code has a status and a safe message", () => {
  for (const code of MCP_ERROR_CODES) {
    assert.equal(typeof statusForCode(code), "number", code);
    assert.equal(typeof SAFE_MESSAGES[code], "string", code);
  }
});

test("auth errors map to 401 and 403", () => {
  assert.equal(statusForCode("unauthorized"), 401);
  assert.equal(statusForCode("forbidden"), 403);
});

test("rate limiting maps to 429", () => {
  assert.equal(statusForCode("rate_limited"), 429);
});
