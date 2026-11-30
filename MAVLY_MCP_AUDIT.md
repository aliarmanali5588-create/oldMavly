# MAVLY_MCP_AUDIT.md

Read-only repository audit for the Mavly MCP server and the Live Documentation subsystem.
Every claim below was verified by reading the repository at `/Users/ashadali/Mavly` on
2026-11-30. Where something could not be verified, it says so rather than assuming.

---

## 0. Headline findings

Five facts change the shape of this work. They are listed first because the brief assumes
otherwise on several of them.

1. **There is no MCP server, no MCP SDK, and no MCP dependency.** `@modelcontextprotocol/sdk`
   is not in `package.json`. The only MCP references in the codebase are a UI field for
   user-supplied third-party MCP servers (`src/lib/vcaas.ts:131`) and marketing copy. This
   is a greenfield build, not an extension.

2. **Mavly's AI agents have no tool-calling loop.** `src/lib/ai/agent.ts` is a
   generate-source-files pipeline: prompt in, files out, with planning and batch
   checkpoints. There is no tool registry, no function-calling dispatch, and no place where
   a model's tool call is executed. `finishReason === "tool_calls"` is only ever treated as
   a *failure* (`src/lib/ai/chat-contract.ts:429`, `src/lib/ai/stream-contract.ts:277`).
   Requirement E ("connect MCP tools to the existing agent orchestration system") therefore
   has no existing orchestration to connect to. This is the single largest scope risk in the
   brief and is addressed in §7.

3. **The scoped API-key system was decommissioned.** `supabase/migrations/27_project_api_key_management_decommission.sql`
   removed authenticated-role write access to `project_api_keys` and retired owner-facing
   key management. `src/lib/project-api-keys/` now contains exactly one function,
   `hashApiKey`. There is no usable scoped-credential system to reuse for MCP client auth.
   The brief's "evaluate whether it can support MCP client authentication" resolves to: it
   cannot, and rebuilding it is out of scope.

4. **No web-search provider is configured anywhere.** No Tavily, Brave, Serper or equivalent
   key exists in `.env.example` or in code. The brief's "existing approved web-search
   provider, if available" resolves to: not available.

5. **The deployment persistence from migration 77 exists in the working tree but is not
   applied to any database.** It is uncommitted, untested against Postgres, and the
   application fails closed below marker 77. The brief says to verify rather than assume;
   verified: not applied.

---

## 1. What can already be reused

These are real, working, and should be delegated to rather than reimplemented.

### Authentication and authorization

| Capability | Location | Reuse |
| --- | --- | --- |
| Verified session user | `getCurrentUser()` — `src/lib/supabase/server.ts:129` | The only trusted identity source. Uses `getUser()`, not a cookie read. |
| RLS-scoped server client | `createSupabaseServerClient()` — `src/lib/supabase/server.ts:45` | Every read runs as the caller. Isolation lives in the database. |
| Session gate for `/api/*` | `apiSessionDecision()` — `src/lib/api-access.ts:91`, enforced in `src/proxy.ts:605` | Any new `/api/mcp` route is gated automatically. `PUBLIC_API_PATHS`/`PUBLIC_API_PREFIXES` are the explicit allowlist; MCP must **not** be added to them. |
| Origin validation | `allowedAppOrigins()`, `isAllowedAppOrigin()`, `crossOriginMutationReason()` — `src/lib/api-origin.ts:54,82,103` | Directly reusable for DNS-rebinding and cross-origin protection. |
| Project ownership | `authorizeProjectRequest()`, `checkProjectAccess()`, `enforceProjectScope()` — `src/app/api/vcaas/_shared.ts:262,237,298` | The correct authority for "may this principal touch this project". Has a test seam. |
| Path classification | `classifyVcaasRequest()`, `checkRequestIdentity()` — `src/lib/vcaas-scope.ts` | Fail-closed scope classifier; unclassified paths are refused. |

### Project data

| Capability | Location |
| --- | --- |
| List projects | `listProjects()` — `src/lib/mavly/store.ts:245` |
| Get project | `getProject()` — `:264` |
| List files | `listFiles()` — `:679` |
| Read one file | `getFile()` — `:696` |
| Write/delete files | `writeFiles()` — `:711` |
| Insert if missing | `insertFilesIfMissing()` — `:748` |
| Project context assembly | `summarizeProject()`, `selectBatchContext()`, `dependencyClosure()` — `src/lib/ai/project-context.ts:529,315,230` |
| Agent memory | `buildAgentMemoryContext()` — `src/lib/memory/context.ts:40`; retrieval in `src/lib/memory/retrieval.ts` |

### Backend runtime

`src/lib/backend-runtime/service.ts` is a complete control plane, already delegating to the
Railway adapter (`railway-provider.ts`) rather than reimplementing deployment:

`getRuntimeView` (148), `deployRuntime` (252), `restartRuntime` (395), `rollbackRuntime`
(453), `setRuntimeEnvironmentValue` (510), `removeRuntimeEnvironmentValue` (607),
`getRuntimeCron` (629), `setCronEnabled` (634), `getCronExecutions` (659), `runCronNow`
(728), `createWebhook` (814), `removeWebhook` (867), `getRuntimeEvents` (1074).

Secret handling already exists: `src/lib/backend-runtime/secrets.ts`, redaction in
`redaction.ts`, webhook signature verification in `webhook-security.ts`.

### Deployment

`src/lib/deployment/` (15 modules, built this session) plus the live pipeline in
`src/lib/hosting/customer-hosting/service.ts`:
`publishRailwayProject` (301), `getRailwayDeploymentStatus` (1021), `unpublishRailwayProject`
(1164), `rollbackRailwayProject` (1266). The deployment service already exposes
`deploymentProvider()`, `providerContext()`, log retrieval, health probing, and
provider-verified rollback eligibility.

### Cross-cutting

| Capability | Location |
| --- | --- |
| Secret redaction | `redactRuntimeText()` — `src/lib/backend-runtime/redaction.ts`; `redactSensitiveText()` — `src/lib/observability/correlation.ts:37` |
| Structured event emission | `src/lib/observability/events.ts`, `android-build.ts` |
| Window rate limiter | `createWindowLimiter()` — `src/lib/integrations/rate-limit.ts:38` |
| Durable rate-limit RPC | `consume_integration_rate_limit()` — migration 23 (payment-scoped; see §7) |
| Secret encryption | `encryptProjectSecretValue()`/`decryptProjectSecretValue()` — `src/lib/project-secrets/crypto.ts:32,49` |
| Trace ids | `newTraceId()`, `isUuid()` — `src/lib/observability/correlation.ts:19,27` |
| Feature-flag convention | `src/lib/memory/config.ts:19-92` — env flag + cohort allowlist + explicit refusal reason |

---

## 2. What is missing

| # | Missing | Consequence |
| --- | --- | --- |
| 1 | Any MCP server, transport, or SDK | Greenfield. |
| 2 | MCP client authentication | No scoped credential system exists (decommissioned in migration 27). |
| 3 | Tool registry, permission model, tool schemas | Nothing to extend. |
| 4 | Tool invocation audit table | `runtime_events` is runtime-scoped; no generic tool audit exists. |
| 5 | Agent tool-calling loop | Requirement E has no host. See §7. |
| 6 | Any documentation retrieval | No provider, no cache, no version detection. |
| 7 | Web-search provider | None configured. |
| 8 | Backend runtime **logs** | `getRuntimeView` exposes status and events, not provider log lines. `runtime_events` is an event log, not a log stream. `mavly_get_backend_runtime_logs` cannot be honestly implemented from what exists. |
| 9 | Optimistic concurrency on project files | `writeFiles()` is a plain `upsert` with no version guard. |
| 10 | `zod` | Not a dependency. The MCP SDK needs it (`^3.25 \|\| ^4.0`). |

---

## 3. Modules to extend rather than duplicate

- `src/lib/mavly/store.ts` — project/file reads and writes. MCP project tools call these; they
  do not touch `project_files` directly.
- `src/lib/backend-runtime/service.ts` — all runtime tools.
- `src/lib/deployment/deployment-service.ts` — all deployment tools.
- `src/app/api/vcaas/_shared.ts` — reuse `authorizeProjectRequest` for project scoping.
- `src/lib/api-origin.ts` — Origin validation for the MCP endpoint.
- `src/lib/integrations/rate-limit.ts` — the limiter shape to follow.
- `src/lib/observability/` — event emission conventions.

---

## 4. Proposed module structure

Adapted to this repository: no barrel `index.ts` files (the repo has none for
`src/lib/hosting/`, `src/lib/backend-runtime/`, or `src/lib/deployments/`), and route
handlers follow the `src/app/api/<area>/route.ts` convention with `export const runtime = "nodejs"`.

```
src/lib/mcp/
  config.ts            flags, cohort, refusal reasons (mirrors src/lib/memory/config.ts)
  types.ts             shared types, principal, permission scopes
  errors.ts            structured MCP error codes
  auth.ts              principal resolution from verified credentials
  authorization.ts     tool permission + project ownership enforcement
  tool-registry.ts     central registry: schema, scope, mutating, confirmation, audience
  tool-permissions.ts  read | write | deploy | destructive
  audit.ts             invocation audit records
  rate-limit.ts        per-principal, per-tool limits
  redaction.ts         output redaction (wraps existing redaction)
  server.ts            McpServer assembly, tool/resource/prompt registration
  transports/http.ts   Streamable HTTP over Web Standard Request/Response
  tools/projects.ts
  tools/project-files.ts
  tools/backend-runtime.ts
  tools/deployments.ts
  tools/documentation.ts
  resources/project-resources.ts
  prompts/project-prompts.ts

src/lib/documentation/
  config.ts
  types.ts
  errors.ts
  provider.ts          DocumentationProvider interface
  registry.ts          provider selection by package/domain
  version-detection.ts manifest + lockfile parsing
  extraction.ts        HTML → text + code, no execution
  sanitization.ts      URL/host allowlist, SSRF guards
  cache.ts             TTL + ETag/Last-Modified, stale marking
  ranking.ts           deterministic relevance ranking
  retrieval.ts         the pipeline
  service.ts           public entry points
  providers/official-docs.ts
  providers/github-docs.ts
  providers/web-search.ts   (refuses when unconfigured — no silent fallback)

src/app/api/mcp/route.ts
```

---

## 5. Security boundaries

| Boundary | Rule |
| --- | --- |
| Identity | Principal derives only from `getCurrentUser()`. A user id in a tool argument is never identity. |
| Project access | Every project-scoped tool calls `authorizeProjectRequest` before any service call. A project id proves nothing. |
| Tool permission | Declared per tool in the registry; enforced before execution. A `read` principal cannot invoke a mutating tool. |
| Confirmation | Production deploy, rollback, runtime stop/delete, secret write/remove, domain changes require explicit approval. |
| Secrets | Never returned. Secret-writing tools return metadata only, never the submitted value. |
| Untrusted content | Project files and documentation are data. Neither can authorize an action or alter instructions. |
| Transport | Streamable HTTP only. Origin validated. No unauthenticated production endpoint. |
| Output | Size-capped and redacted before leaving the tool. |
| Audit | Every invocation recorded: principal, client, project, tool, scope, status, duration, redacted error code. |

---

## 6. Database changes

Additive only. Proposed as migration 78, applied after 77 and gated on its own marker.

- `mcp_clients` — id, owner_id, name, client_type, status, timestamps, last_used_at.
- `mcp_client_permissions` — client_id, project_id, permission_scope.
- `mcp_tool_invocations` — actor, client, project, tool, scope, status, duration, request
  hash, error code. **Never a raw token or argument body.**
- `documentation_cache` — provider, canonical_url, package, version, title, content,
  content_hash, retrieved_at, expires_at, etag, last_modified, source_metadata.

Security: RLS on all four; `authenticated` gets SELECT on its own rows only, no writes;
service-role-only RPCs with `set search_path = ''` and ownership rechecked inside; no secret
material in any column; `documentation_cache` is service-role-only for writes and readable
only through the documentation service.

---

## 7. Risks and compatibility concerns

**R1 — Requirement E has no host.** Mavly's agent is a file-generating pipeline with no
tool loop. Wiring "MCP tools into agent orchestration" means building a tool-calling loop
inside a generation pipeline that was designed without one, and that pipeline is the
product's core revenue path. Doing it in this pass would put a new execution model next to
the thing that generates customer applications. Recommendation: build the MCP server and
the documentation subsystem so they are *callable* by an agent, and integrate at the
context-assembly seam (`selectBatchContext`, `buildAgentMemoryContext`) where documentation
excerpts can be injected as clearly-labelled reference material without introducing model
tool-calling. Full tool-loop integration is a separate, larger change with its own risk
review. This is a scope reduction and is stated as one.

**R2 — MCP client authentication has no foundation.** The scoped key system is
decommissioned. Options: (a) session-cookie auth only, which works for Mavly's own surfaces
and in-browser clients but not for third-party MCP clients; (b) build a new scoped token
system, which is a security-sensitive subsystem the brief does not budget for. Recommendation:
ship session-based auth now, with the transport and permission model designed so a token
layer can be added without changing tool code. Do not fake OAuth.

**R3 — Documentation fetching is SSRF surface.** Mitigation is a per-provider host
allowlist, redirect revalidation, and refusal of private/localhost/link-local/metadata
addresses. This must be tested, not asserted.

**R4 — No web-search provider.** The `web-search` documentation provider must refuse
explicitly when unconfigured rather than silently degrading to nothing.

**R5 — Migration 77 is unapplied and unexecuted.** It is validated statically only. Anything
built on it inherits that risk. MCP does not depend on 77, which is deliberate.

**R6 — `writeFiles()` has no optimistic concurrency.** The brief asks for it on MCP write
tools. Adding a version guard at the MCP layer only (compare-and-set on content hash before
upsert) is possible without changing the generation path; changing `writeFiles()` itself
would affect generation and is out of scope.

**R7 — `mavly_get_backend_runtime_logs` cannot be honestly implemented.** No provider log
retrieval exists for runtime services. Exposing `runtime_events` as "logs" would be a
mislabel. Recommendation: expose `mavly_get_runtime_events` and document the absence of a
log stream.

**R8 — SDK version pinning.** `@modelcontextprotocol/sdk@1.32.2` is the current latest
(verified via `npm view`). Its `LATEST_PROTOCOL_VERSION` is `2025-11-25`, and it supports
`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`. Streamable HTTP is
available both as a Node transport (`dist/esm/server/streamableHttp.js`) and a Web Standard
one (`webStandardStreamableHttp.js`); the Web Standard variant fits a Next.js route handler.
It requires `zod ^3.25 || ^4.0` as a peer dependency, so `zod` must be added.

---

## 8. Verdict

The brief is buildable, but two of its requirements cannot be satisfied as written without
either inventing a system that does not exist or misrepresenting what exists:

- **MCP client auth** has no scoped-credential foundation (§7 R2).
- **Agent tool integration** has no tool-calling loop to integrate with (§7 R1).

Both are addressed by building the real thing and documenting the seam, not by simulating
it. Neither is a reason to skip the work; both are reasons to be precise about what
"complete" means at the end.
