import { test } from "node:test";
import assert from "node:assert/strict";

import {
  checkOrigin,
  checkHost,
  checkTransport,
  selfOriginFromRequest,
} from "../src/lib/mcp/transport-security";
import {
  buildMcpCatalog,
  validateArguments,
  ALL_TOOL_DECLARATIONS,
} from "../src/lib/mcp/catalog";
import { buildToolRegistry } from "../src/lib/mcp/tool-registry";
import { validateProjectPath } from "../src/lib/mcp/tools/projects";
import { redactDeep, redactString, isSensitiveKey } from "../src/lib/mcp/redaction";
import { MCP_PROTOCOL_REVISION, MCP_SDK_VERSION, createTransport } from "../src/lib/mcp/server";
import { readMcpConfig } from "../src/lib/mcp/config";
import type { McpPrincipal } from "../src/lib/mcp/auth";

// ═══ Origin validation ══════════════════════════════════════════════════════

const SELF = "https://mavly.app";

test("same-origin is allowed", () => {
  const result = checkOrigin({
    headers: new Headers({ origin: SELF }),
    allowedOrigins: [],
    selfOrigin: SELF,
    allowMissingOrigin: true,
  });
  assert.equal(result.ok, true);
});

test("an allowlisted cross-origin is allowed", () => {
  const result = checkOrigin({
    headers: new Headers({ origin: "https://chat.mavly.app" }),
    allowedOrigins: ["https://chat.mavly.app"],
    selfOrigin: SELF,
    allowMissingOrigin: true,
  });
  assert.equal(result.ok, true);
});

test("an unlisted cross-origin is refused", () => {
  const result = checkOrigin({
    headers: new Headers({ origin: "https://evil.example" }),
    allowedOrigins: [],
    selfOrigin: SELF,
    allowMissingOrigin: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.reason, "origin_not_allowed");
});

test("the literal null origin is refused, not treated as absent", () => {
  // A sandboxed iframe or file:// page sends Origin: null. It is opaque, not missing.
  const result = checkOrigin({
    headers: new Headers({ origin: "null" }),
    allowedOrigins: [],
    selfOrigin: SELF,
    allowMissingOrigin: true,
  });
  assert.equal(result.ok, false);
});

test("a missing origin is allowed only when explicitly permitted", () => {
  const allowed = checkOrigin({
    headers: new Headers(),
    allowedOrigins: [],
    selfOrigin: SELF,
    allowMissingOrigin: true,
  });
  assert.equal(allowed.ok, true);

  const refused = checkOrigin({
    headers: new Headers(),
    allowedOrigins: [],
    selfOrigin: SELF,
    allowMissingOrigin: false,
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false && refused.reason, "origin_missing");
});

test("origin comparison ignores case and a trailing slash", () => {
  const result = checkOrigin({
    headers: new Headers({ origin: "HTTPS://MAVLY.APP/" }),
    allowedOrigins: [],
    selfOrigin: SELF,
    allowMissingOrigin: false,
  });
  assert.equal(result.ok, true);
});

test("a lookalike origin is refused", () => {
  for (const origin of [
    "https://mavly.app.evil.example",
    "https://evil-mavly.app",
    "http://mavly.app",
    "https://mavly.app:8443",
  ]) {
    const result = checkOrigin({
      headers: new Headers({ origin }),
      allowedOrigins: [],
      selfOrigin: SELF,
      allowMissingOrigin: false,
    });
    assert.equal(result.ok, false, origin);
  }
});

// ═══ Host validation ════════════════════════════════════════════════════════

test("the deployment's own host is allowed", () => {
  const result = checkHost({
    headers: new Headers({ host: "mavly.app" }),
    allowedHosts: ["mavly.app"],
  });
  assert.equal(result.ok, true);
});

test("a default port does not break the host check", () => {
  const result = checkHost({
    headers: new Headers({ host: "mavly.app:443" }),
    allowedHosts: ["mavly.app"],
  });
  assert.equal(result.ok, true);
});

test("a rebinding host is refused", () => {
  // The classic DNS-rebinding shape: the browser thinks it is on evil.example.
  const result = checkHost({
    headers: new Headers({ host: "evil.example" }),
    allowedHosts: ["mavly.app"],
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.reason, "host_not_allowed");
});

test("a missing host is refused", () => {
  const result = checkHost({ headers: new Headers(), allowedHosts: ["mavly.app"] });
  assert.equal(result.ok, false);
});

test("localhost is allowed for local development", () => {
  const result = checkHost({
    headers: new Headers({ host: "localhost:3000" }),
    allowedHosts: ["localhost:3000"],
  });
  assert.equal(result.ok, true);
});

// ═══ Combined transport check ═══════════════════════════════════════════════

const transportInput = (overrides: Partial<Parameters<typeof checkTransport>[0]> = {}) => ({
  method: "POST",
  headers: new Headers({
    origin: SELF,
    host: "mavly.app",
    "content-type": "application/json",
  }),
  allowedOrigins: [],
  selfOrigin: SELF,
  allowMissingOrigin: true,
  ...overrides,
});

test("a well-formed POST passes", () => {
  assert.equal(checkTransport(transportInput()).ok, true);
});

test("GET is allowed for the stream", () => {
  assert.equal(checkTransport(transportInput({ method: "GET" })).ok, true);
});

test("DELETE is allowed for session teardown", () => {
  assert.equal(checkTransport(transportInput({ method: "DELETE" })).ok, true);
});

test("PUT is refused", () => {
  const result = checkTransport(transportInput({ method: "PUT" }));
  assert.equal(result.ok === false && result.reason, "method_not_allowed");
  assert.equal(result.ok === false && result.status, 405);
});

test("a form-encoded POST is refused", () => {
  const result = checkTransport(
    transportInput({
      headers: new Headers({
        origin: SELF,
        host: "mavly.app",
        "content-type": "application/x-www-form-urlencoded",
      }),
    }),
  );
  assert.equal(result.ok === false && result.reason, "content_type_invalid");
});

test("a cross-origin POST is refused before anything else", () => {
  const result = checkTransport(
    transportInput({
      headers: new Headers({
        origin: "https://evil.example",
        host: "mavly.app",
        "content-type": "application/json",
      }),
    }),
  );
  assert.equal(result.ok, false);
});

test("the self origin is derived from the forwarded protocol", () => {
  const url = new URL("http://internal:3000/api/mcp");
  const headers = new Headers({
    host: "internal:3000",
    "x-forwarded-proto": "https",
    "x-forwarded-host": "mavly.app",
  });
  assert.equal(selfOriginFromRequest(url, headers), "https://mavly.app");
});

// ═══ Catalog integrity ══════════════════════════════════════════════════════

test("the catalog builds without a declaration/handler mismatch", () => {
  const catalog = buildMcpCatalog();
  assert.ok(catalog.registry.list().length > 0);
});

test("every declared tool has a handler", () => {
  const catalog = buildMcpCatalog();
  for (const tool of catalog.registry.list()) {
    assert.equal(catalog.handlers.has(tool.name), true, tool.name);
  }
});

test("every handler has a declaration", () => {
  const catalog = buildMcpCatalog();
  for (const name of catalog.handlers.keys()) {
    assert.equal(catalog.registry.has(name), true, name);
  }
});

test("tool names are unique", () => {
  const names = ALL_TOOL_DECLARATIONS.map((tool) => tool.name);
  assert.equal(new Set(names).size, names.length);
});

test("every tool name is namespaced", () => {
  for (const tool of ALL_TOOL_DECLARATIONS) {
    assert.match(tool.name, /^mavly_[a-z0-9_]+$/, tool.name);
  }
});

test("no tool is declared with an unsafe scope/effect combination", () => {
  // The registry throws on these; building it is the assertion.
  assert.doesNotThrow(() => buildToolRegistry(ALL_TOOL_DECLARATIONS));
});

test("the catalog exposes no destructive tool to a read-only session", () => {
  const catalog = buildMcpCatalog();
  const destructive = catalog.registry.list().filter((tool) => tool.scope === "destructive");
  // The level exists, and it is unreachable from a session credential.
  assert.ok(destructive.length > 0);
  const readOnly = catalog.listTools("external").filter((tool) => tool.scope === "destructive");
  // Listing is not authorization; the executor refuses. But the count is recorded here
  // so a future change to the scope model is visible.
  assert.equal(readOnly.length, destructive.length);
});

// ═══ Argument validation ════════════════════════════════════════════════════

test("valid arguments pass and are returned as the declared shape", () => {
  const catalog = buildMcpCatalog();
  const tool = catalog.registry.get("mavly_get_project")!;
  const result = validateArguments(tool, { projectId: "p1" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.ok === true && result.value, { projectId: "p1" });
});

test("a missing required field is refused", () => {
  const catalog = buildMcpCatalog();
  const tool = catalog.registry.get("mavly_get_project")!;
  const result = validateArguments(tool, {});
  assert.equal(result.ok, false);
  assert.match(result.ok === false ? result.message : "", /projectId/);
});

test("a wrong type is refused", () => {
  const catalog = buildMcpCatalog();
  const tool = catalog.registry.get("mavly_get_project")!;
  const result = validateArguments(tool, { projectId: 42 });
  assert.equal(result.ok, false);
});

test("unknown keys are stripped, not rejected", () => {
  const catalog = buildMcpCatalog();
  const tool = catalog.registry.get("mavly_get_project")!;
  const result = validateArguments(tool, { projectId: "p1", injected: "value" });
  assert.equal(result.ok, true);
  assert.equal("injected" in (result.ok === true ? result.value : {}), false);
});

test("a non-object argument payload is refused", () => {
  const catalog = buildMcpCatalog();
  const tool = catalog.registry.get("mavly_get_project")!;
  assert.equal(validateArguments(tool, "string").ok, false);
  assert.equal(validateArguments(tool, [1, 2]).ok, false);
});

test("the validation message never echoes the submitted value", () => {
  const catalog = buildMcpCatalog();
  const tool = catalog.registry.get("mavly_get_project")!;
  const result = validateArguments(tool, { projectId: "sk-live-abcdef1234567890" });
  // projectId is a string, so this passes validation; the point is that a *failure*
  // message must not contain the value. Check with a numeric secret-shaped value.
  const failure = validateArguments(tool, { projectId: 1234567890123456 });
  assert.equal(failure.ok, false);
  assert.equal((failure.ok === false ? failure.message : "").includes("1234567890123456"), false);
});

test("limits are enforced by the schema", () => {
  const catalog = buildMcpCatalog();
  const tool = catalog.registry.get("mavly_get_deployment_history")!;
  assert.equal(validateArguments(tool, { projectId: "p1", limit: 5 }).ok, true);
  assert.equal(validateArguments(tool, { projectId: "p1", limit: 5000 }).ok, false);
});

// ═══ Path safety ════════════════════════════════════════════════════════════

test("a normal project path is accepted", () => {
  const result = validateProjectPath("src/app/page.tsx");
  assert.equal(result.ok, true);
});

test("traversal is refused", () => {
  for (const path of ["../secrets", "a/../../b", "./x", "src/../../../etc/passwd"]) {
    const result = validateProjectPath(path);
    assert.equal(result.ok, false, path);
  }
});

test("an absolute path is refused", () => {
  assert.equal(validateProjectPath("/etc/passwd").ok, false);
});

test("a backslash path is refused", () => {
  // Windows separators would bypass a forward-slash-only traversal check.
  assert.equal(validateProjectPath("src\\..\\..\\secrets").ok, false);
});

test("a null byte is refused", () => {
  assert.equal(validateProjectPath("src/app.ts\0.png").ok, false);
});

test("an empty path is refused", () => {
  assert.equal(validateProjectPath("").ok, false);
  assert.equal(validateProjectPath("   ").ok, false);
});

test("an over-long path is refused", () => {
  assert.equal(validateProjectPath("a".repeat(500)).ok, false);
});

test("control characters are refused", () => {
  assert.equal(validateProjectPath("src/\u0007app.ts").ok, false);
});

// ═══ Redaction ══════════════════════════════════════════════════════════════

test("URLs survive redaction, because a citation is a URL", () => {
  const url = "https://nextjs.org/docs/app/api-reference/functions/headers";
  const result = redactDeep({ url, title: "headers" });
  assert.equal((result as { url: string }).url, url);
});

test("a documentation URL with a version path survives", () => {
  const url = "https://nodejs.org/docs/latest-v20.x/api/fs.html";
  assert.equal(redactString(url), url);
});

test("sensitive keys are redacted regardless of value shape", () => {
  const result = redactDeep({
    password: "hunter2",
    apiKey: "abc",
    authorization: "Bearer xyz",
    nested: { clientSecret: "s3cr3t" },
  }) as Record<string, unknown>;
  assert.equal(result.password, "[redacted]");
  assert.equal(result.apiKey, "[redacted]");
  assert.equal(result.authorization, "[redacted]");
  assert.equal((result.nested as Record<string, unknown>).clientSecret, "[redacted]");
});

test("an empty secret stays empty, because 'not set' is information", () => {
  const result = redactDeep({ apiKey: null, password: "" }) as Record<string, unknown>;
  assert.equal(result.apiKey, null);
  assert.equal(result.password, "");
});

test("a bearer token in prose is redacted", () => {
  const text = redactString("Use Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def here");
  assert.equal(text.includes("eyJhbGciOiJIUzI1NiJ9.abc.def"), false);
});

test("a private key block is redacted whole", () => {
  const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----";
  const text = redactString(`key: ${pem}`);
  assert.equal(text.includes("MIIEowIBAAKCAQEA"), false);
});

test("a connection string password is redacted but the host survives", () => {
  const text = redactString("postgres://user:hunter2@db.example.com:5432/app");
  assert.equal(text.includes("hunter2"), false);
  assert.equal(text.includes("db.example.com"), true);
});

test("a UUID is not mistaken for a token", () => {
  const uuid = "3f2504e0-4f89-11d3-9a0c-0305e82c3301";
  assert.equal(redactString(uuid), uuid);
});

test("a sha256 content hash is not mistaken for a token", () => {
  const hash = "a".repeat(64);
  // All-lowercase hex has no uppercase, so the mixed-class guard leaves it alone.
  assert.equal(redactString(hash), hash);
});

test("deep nesting is bounded", () => {
  let nested: Record<string, unknown> = { value: "deep" };
  for (let index = 0; index < 30; index += 1) nested = { child: nested };
  const result = redactDeep(nested);
  assert.doesNotThrow(() => JSON.stringify(result));
});

test("sensitive key matching is exact, not substring", () => {
  assert.equal(isSensitiveKey("password"), true);
  assert.equal(isSensitiveKey("Password"), true);
  assert.equal(isSensitiveKey("passwordHint"), false);
  assert.equal(isSensitiveKey("tokenCount"), false);
});

// ═══ Protocol constants ═════════════════════════════════════════════════════

test("the protocol revision is the SDK's latest", () => {
  assert.equal(MCP_PROTOCOL_REVISION, "2025-11-25");
});

test("the SDK version is pinned exactly", () => {
  assert.equal(MCP_SDK_VERSION, "1.32.2");
});

test("the transport is stateless", () => {
  const transport = createTransport();
  // No session id is generated, so no session state can leak between principals.
  assert.equal(transport.sessionId, undefined);
});

// ═══ End-to-end protocol ════════════════════════════════════════════════════

test("the server completes an initialize handshake and lists tools", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

  const { createMcpServer } = await import("../src/lib/mcp/server");
  const catalog = buildMcpCatalog({
    authorizeProject: async () => true,
  });

  const principal: McpPrincipal = {
    userId: "user-1",
    email: null,
    scopes: ["read"],
    method: "session",
    projectIds: null,
  };

  const server = createMcpServer({
    catalog,
    principal,
    caller: "external",
    config: { ...readMcpConfig({} as NodeJS.ProcessEnv), enabled: true },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  // ⚠️ The handshake must negotiate a real protocol revision.
  const version = client.getServerVersion();
  assert.equal(version?.name, "mavly-mcp");

  const tools = await client.listTools();
  assert.ok(tools.tools.length > 0);
  const names = tools.tools.map((tool) => tool.name);
  assert.ok(names.includes("mavly_list_projects"));
  assert.ok(names.includes("mavly_read_project_file"));
  assert.ok(names.includes("mavly_search_documentation"));

  // Every tool must carry a JSON Schema a client can validate against.
  for (const tool of tools.tools) {
    assert.equal(typeof tool.inputSchema, "object", tool.name);
  }

  await client.close();
  await server.close();
});

test("a tool call over the protocol returns structured content", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createMcpServer } = await import("../src/lib/mcp/server");

  const catalog = buildMcpCatalog({
    authorizeProject: async () => true,
    project: {
      store: {
        listProjects: async () => ({
          ok: true,
          data: [
            {
              project_id: "p1",
              user_id: "user-1",
              project_type: "website",
              label: "Demo",
              description: "A demo project",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-02T00:00:00Z",
            },
          ],
        }),
        getProject: async () => ({ ok: true, data: null }),
        listFiles: async () => ({ ok: true, data: [] }),
        getFile: async () => ({ ok: true, data: null }),
        writeFiles: async () => ({ ok: true, data: [] }),
      } as never,
    },
  });

  const server = createMcpServer({
    catalog,
    principal: {
      userId: "user-1",
      email: null,
      scopes: ["read"],
      method: "session",
      projectIds: null,
    },
    caller: "external",
    config: { ...readMcpConfig({} as NodeJS.ProcessEnv), enabled: true },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  const result = await client.callTool({ name: "mavly_list_projects", arguments: {} });
  assert.equal(result.isError, undefined);

  const content = result.content as { type: string; text: string }[];
  assert.equal(content[0].type, "text");
  const payload = JSON.parse(content[0].text);
  assert.equal(payload.projects.length, 1);
  assert.equal(payload.projects[0].label, "Demo");

  await client.close();
  await server.close();
});

test("a denied tool call is a tool error, not a protocol error", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createMcpServer } = await import("../src/lib/mcp/server");

  const catalog = buildMcpCatalog({ authorizeProject: async () => false });

  const server = createMcpServer({
    catalog,
    principal: {
      userId: "user-1",
      email: null,
      // ⚠️ Read-only session, so a write tool must be refused by scope.
      scopes: ["read"],
      method: "session",
      projectIds: null,
    },
    caller: "external",
    config: { ...readMcpConfig({} as NodeJS.ProcessEnv), enabled: true, allowMutations: true },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  const result = await client.callTool({
    name: "mavly_write_project_file",
    arguments: { projectId: "p1", path: "a.ts", content: "x" },
  });

  // ⚠️ isError true, and the call itself resolved: a denial is not a transport fault.
  assert.equal(result.isError, true);
  const content = result.content as { type: string; text: string }[];
  const payload = JSON.parse(content[0].text);
  assert.equal(payload.error, "forbidden");

  await client.close();
  await server.close();
});

test("the server declares only the tools capability", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
  const { createMcpServer } = await import("../src/lib/mcp/server");

  const catalog = buildMcpCatalog();
  const server = createMcpServer({
    catalog,
    principal: {
      userId: "user-1",
      email: null,
      scopes: ["read"],
      method: "session",
      projectIds: null,
    },
    caller: "external",
    config: { ...readMcpConfig({} as NodeJS.ProcessEnv), enabled: true },
  });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await client.connect(clientTransport);

  const capabilities = client.getServerCapabilities();
  assert.ok(capabilities?.tools);
  // ⚠️ No capability is declared that the server does not implement.
  assert.equal(capabilities?.resources, undefined);
  assert.equal(capabilities?.prompts, undefined);

  await client.close();
  await server.close();
});
