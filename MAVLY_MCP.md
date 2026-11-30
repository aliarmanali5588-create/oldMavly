# MAVLY_MCP.md

The Mavly MCP server and the Live Documentation subsystem it exposes.

Written 2026-11-30. Every claim below was verified by reading the repository and by
running the tests named at the end.

---

## 1. What this is

Two capabilities, one architecture:

- **`mavly-mcp`** — a Model Context Protocol server at `/api/mcp` that exposes Mavly
  project, deployment and runtime operations to MCP clients and to Mavly's own agents.
- **Live Documentation** — a subsystem that retrieves current, version-aware official
  documentation, so an agent reads the docs for the version the project actually pins
  instead of recalling one.

The MCP server is a **thin surface over existing services**. It does not implement
deployment, storage or runtime logic. Every tool delegates.

---

## 2. Protocol and SDK, stated exactly

| Item | Value |
| --- | --- |
| SDK | `@modelcontextprotocol/sdk` **1.32.2** (pinned exact) |
| Protocol revision | **2025-11-25** (`LATEST_PROTOCOL_VERSION`) |
| Also accepted | `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07` |
| Transport | **Streamable HTTP** (`WebStandardStreamableHTTPServerTransport`) |
| Mode | **Stateless** — no session id is generated |
| Response encoding | JSON (`enableJsonResponse: true`) |
| Deprecated HTTP+SSE | **Not implemented** |
| stdio | **Not implemented** — there is no concrete local-dev requirement that the HTTP endpoint does not already serve |

The SDK version is asserted by a test (`MCP_SDK_VERSION === "1.32.2"`) and the revision
by another (`MCP_PROTOCOL_REVISION === "2025-11-25"`), so an SDK bump that changes the
negotiated revision fails the suite rather than silently changing the contract.

### Why stateless

A session would have to be keyed to a principal and stored in something shared. The
tool surface is request/response with no server-initiated notifications, so a session
buys nothing and costs a state store plus a class of cross-principal-confusion bugs.
The principal is re-derived from the session cookie on every request instead.

---

## 3. Endpoint and request order

`POST|GET|DELETE /api/mcp`

The order is the security design:

1. **Feature flag.** Disabled → `404`. A disabled surface should not advertise that it
   exists; `503` would.
2. **Transport.** Method, `Origin`, `Host`, `Content-Type`. Before parsing and before
   authentication, so a cross-origin request cannot probe whether a session exists.
3. **Authentication.** A verified Supabase session via `getCurrentUser()`. No session →
   `401`, never an anonymous principal.
4. **Audience.** `internal` only with a server-held secret in `x-mavly-mcp-internal`.
   External by default.
5. **Server.** One `McpServer` per request, bound to that principal.

`/api/mcp` is deliberately **not** in `PUBLIC_API_PATHS` or `PUBLIC_API_PREFIXES`, so
the session gate in `src/proxy.ts` also refuses an unauthenticated request before it
reaches the route. That redundancy is intentional: the proxy is the app-wide gate, and
this route is the one that hands authority to a model.

### Transport security

`src/lib/mcp/transport-security.ts` is the only place these decisions are made.

- **DNS rebinding** — the `Host` header must match the deployment's own host. A page on
  `evil.example` that rebinds to `127.0.0.1` sends `Host: evil.example` and is refused
  with `421`.
- **Cross-site requests** — `Origin` must be same-origin or explicitly allowlisted.
  Applies to `GET` as well as `POST`, because the stream is a `GET`.
- **`Origin: null`** is refused. A sandboxed iframe and a `file://` page send the
  literal string `null`; that is an opaque origin, not an absent one.
- **Missing `Origin`** is allowed, because MCP clients are frequently CLI tools that
  send none. The session check is what protects them.
- **`POST` must be `application/json`.** A form-encoded POST is a classic CSRF shape
  and is not a valid MCP message.

---

## 4. Authentication, and what is not implemented

**Implemented:** the Supabase session. `resolveMcpPrincipal` calls `getCurrentUser()`,
which validates the token against the auth server. A cookie that merely exists is not a
session.

**Not implemented, and deliberately not faked:**

- **OAuth for third-party clients.** Mavly has no OAuth authorization server. Building
  one inside a security-sensitive subsystem, without identity infrastructure to support
  it, would be a liability rather than a feature.
- **Scoped API keys.** Migration `27_project_api_key_management_decommission.sql`
  decommissioned owner-facing API-key management and revoked authenticated-role writes
  on `project_api_keys`. There is no reusable scoped-key system to build on.

The permission model is already scope-based, so adding a token layer later means
changing `src/lib/mcp/auth.ts`, not the tools. That is the extension point.

### Scopes a session holds

| Deployment flags | Scopes granted |
| --- | --- |
| *(none)* | `read` |
| `MAVLY_MCP_ALLOW_MUTATIONS=1` | `read`, `write` |
| `+ MAVLY_MCP_ALLOW_PRODUCTION=1` | `read`, `write`, `deploy` |
| any | **never** `destructive` |

`destructive` exists as a level and is unreachable from a session credential. The brief
asks for an elevated permission for security-sensitive actions; the honest
implementation is to have the level exist and be closed, rather than to hand it out on
the strength of a cookie.

---

## 5. Permission model

`read ⊂ write ⊂ deploy ⊂ destructive`. A higher scope covers every lower one; the
subset check is one function (`scopeCovers`) so it cannot drift between call sites.

The registry **refuses an unsafe declaration at construction**:

- an unnamespaced name (`mavly_` prefix required)
- a duplicate name
- a description too short to choose from
- a mutating tool that declares `read` scope — this would make it invocable by a
  read-only token, which is the exact escalation the model exists to prevent
- a read-only tool that declares a write scope
- a production-affecting tool that declares `read` scope

Confirmation is required for anything mutating, anything production-affecting and
anything destructive. A mutating tool cannot opt out.

---

## 6. Tool catalog

22 tools across three groups: 15 read, 2 write, 4 deploy, 1 destructive. Every tool is
project-scoped unless stated.

### Project (9)

| Tool | Scope | Effect |
| --- | --- | --- |
| `mavly_list_projects` | read | read-only |
| `mavly_get_project` | read | read-only |
| `mavly_get_project_files` | read | read-only |
| `mavly_read_project_file` | read | read-only |
| `mavly_search_project_files` | read | read-only |
| `mavly_get_project_context` | read | read-only |
| `mavly_get_project_memory` | read | read-only |
| `mavly_write_project_file` | write | mutating |
| `mavly_delete_project_file` | write | mutating |

### Documentation (3)

| Tool | Scope | Effect |
| --- | --- | --- |
| `mavly_search_documentation` | read | read-only |
| `mavly_get_documentation_page` | read | read-only |
| `mavly_get_package_documentation` | read | read-only |

### Deployment and runtime (10)

| Tool | Scope | Effect |
| --- | --- | --- |
| `mavly_get_deployment_status` | read | read-only |
| `mavly_get_deployment_history` | read | read-only |
| `mavly_get_deployment_events` | read | read-only |
| `mavly_check_deployment_health` | read | read-only |
| `mavly_get_runtime_status` | read | read-only |
| `mavly_deploy_project` | deploy | mutating, production |
| `mavly_rollback_deployment` | deploy | mutating, production |
| `mavly_redeploy_project` | deploy | mutating, production |
| `mavly_restart_runtime` | deploy | mutating, production |
| `mavly_stop_runtime` | **destructive** | mutating, production |

**Not exposed, because there is no safe implementation:**

- **Runtime log retrieval.** `src/lib/backend-runtime/types.ts` has no log surface and
  `runtime_events` holds lifecycle events, not output. Exposing a "logs" tool that
  returned lifecycle events would be a lie about what it returns.
- **Secret read.** Project secrets are write-only by design; there is no read API and
  this does not add one.
- **Domain and DNS mutation.** The Cloudflare path exists but a DNS change is
  destructive and there is no confirmation flow wired for it yet.

---

## 7. Invocation pipeline

`src/lib/mcp/executor.ts`, in this order:

1. **Rate limit** — per `(principal, tool)`, cheapest rejection first.
2. **Lookup + authorize** — registry, audience, deployment flags, scope.
3. **Validate** — schema. Unknown keys are stripped; a missing required field or a wrong
   type is a hard error. The message names the field, never the value.
4. **Project scope** — ownership verified against the database, not the argument.
5. **Confirmation** — mutating calls without approval are refused.
6. **Execute** — with a timeout and an abort signal.
7. **Bound + redact** — cap the output, strip secrets.
8. **Audit** — recorded either way.

**Authorization runs before validation**, so an unauthorized caller cannot probe the
schema by observing which arguments produce a validation error rather than a permission
error.

**A project id in the arguments is a claim.** `authorizeProject` is the only thing that
turns it into a fact, and it answers `false` for both "does not exist" and "belongs to
someone else" — the same answer, because distinguishing them is an enumeration oracle.

### Audit

Recorded: actor, tool, project, required scope, status, duration, a **sha256 of the
canonicalized arguments**, and a redacted error code.

**Not recorded: arguments, results, tokens, or any secret.** Arguments are the
highest-risk field in an audit log — a `set_environment_variable` call carries a secret
in them. The hash supports correlation and idempotency without storing the content.

A sink failure is counted, not swallowed: an audit trail that quietly stops recording is
worse than one that loudly errors.

### Redaction

`src/lib/mcp/redaction.ts` walks the structure, not the serialized string, so a secret
cannot survive by being nested one level deeper.

It does **not** reuse `redactSensitiveText` from `src/lib/observability/correlation.ts`.
That function is built for log lines and replaces every URL with `[url]` — which would
delete the canonical URL from a documentation result, and the URL is the citation.

Redacted by key: `password`, `secret`, `apiKey`, `authorization`, `privateKey`,
`credential`, `cookie`, `value` (environment writes), and similar.
Redacted by value: PEM private keys, connection-string passwords, bearer tokens, JWTs,
provider key shapes, AWS key ids, long mixed-class tokens.
**Left alone:** URLs, UUIDs, sha256 hashes, paths, headings, prose.

---

## 8. Live Documentation

`src/lib/documentation/`, nine modules.

| Module | Responsibility |
| --- | --- |
| `types.ts` | The provider contract |
| `sanitization.ts` | URL and SSRF guards — the only place deciding whether a URL may be fetched |
| `extraction.ts` | HTML → bounded plain text and code examples; no execution |
| `version-detection.ts` | Reads `package.json` and lockfiles (npm v1/v3, pnpm, yarn v1) |
| `cache.ts` | TTL cache with conditional requests and honest staleness |
| `providers/official-docs.ts` | Curated registry of official documentation sites |
| `config.ts` | Server-only flag and cohort, following `src/lib/memory/config.ts` |
| `registry.ts` | Chooses a provider; refuses when none can answer |
| `service.ts` | Retrieval pipeline: gate → cache → provider → extract → rank → budget → context |

**Version comes from the project, not the caller.** `mavly_get_package_documentation`
reads the pinned version from the project's own manifest and lockfile. A model guessing
"React 18" when the project pins 19 is exactly the failure this exists to prevent. When
no version can be determined it reports `unknown` rather than `latest`, because `latest`
is precisely the wrong answer for a project on an older major.

**Staleness is never disguised.** A cache hit after an upstream failure returns
`stale: true` with the original `retrievedAt`, not the current time.

---

## 9. Database

**No migration is required.** The MCP server and the documentation subsystem add no
tables, columns or RPCs. They read through existing owner-scoped paths and write through
existing services.

This is deliberate. A new table would mean a new schema marker, a new deployment
precondition and a new way for the surface to be half-installed.

---

## 10. Configuration

| Variable | Default | Effect |
| --- | --- | --- |
| `MAVLY_MCP_ENABLED` | off | Master switch. Off → `404`. |
| `MAVLY_MCP_PROJECTS` | *(all)* | Cohort allowlist; `*` for all |
| `MAVLY_MCP_ALLOW_MUTATIONS` | off | Grants `write`; enables mutating tools |
| `MAVLY_MCP_ALLOW_PRODUCTION` | off | Grants `deploy`; enables production operations |
| `MAVLY_MCP_ALLOWED_ORIGINS` | *(empty)* | Extra origins. **Empty means same-origin only, not any origin.** |
| `MAVLY_MCP_INTERNAL_SECRET` | *(unset)* | Proves an internal caller. Unset → nobody is internal. |
| `MAVLY_MCP_RATE_LIMIT` | 120 | Per principal per tool per window |
| `MAVLY_MCP_RATE_WINDOW_SECONDS` | 60 | Window length |
| `MAVLY_MCP_TOOL_TIMEOUT_MS` | 30000 | Per-invocation timeout |
| `MAVLY_MCP_MAX_OUTPUT_BYTES` | 262144 | Output cap |
| `MAVLY_MCP_AUDIT` | *(log)* | `memory` for an in-process ring buffer |
| `MAVLY_DOCUMENTATION_ENABLED` | off | Enables documentation retrieval |
| `MAVLY_DOCUMENTATION_PROJECTS` | *(all)* | Documentation cohort |

The safe default is a read-only surface, off entirely until enabled.

---

## 11. Known limitations, stated rather than hidden

1. **The rate limiter is in-process.** It is per-instance, so N instances allow N times
   the limit. Migration 23's `consume_integration_rate_limit` is payment-scoped (its
   operation column is constrained to `order_create` and `payment_verify`), and widening
   a payment control's constraint for an unrelated feature is not a change to make
   quietly. A durable limiter is a follow-up.

2. **No OAuth and no scoped API keys.** See §4. The session is the only credential.

3. **`destructive` is unreachable.** The level exists; nothing issues a credential that
   carries it. `mavly_stop_runtime` is therefore refused for every session caller today.

4. **No runtime logs.** See §6.

5. **The confirmation gate is not wired to a UI flow.** `deps.confirm` defaults to
   denying, so every mutating tool is refused until a confirmation provider is passed
   in. That is the safe default, not a finished feature — a production deployment needs
   the existing Mavly confirmation flow connected here.

6. **Live Documentation has one provider.** `OfficialDocsProvider` over a curated
   registry. There is no web-search provider, because no search API key exists in the
   repo and inventing one would be a capability claim the deployment cannot honour.

---

## 12. Verification

Run on 2026-11-30:

```
npx tsc --noEmit                      clean for every file this work touches
node --test tests/mcp-core.test.ts          76 / 76 pass
node --test tests/mcp-transport.test.ts     59 / 59 pass
node --test tests/documentation-retrieval.test.ts   65 / 65 pass
node --test tests/documentation-service.test.ts     65 / 65 pass
npm test                             3108 tests, 2994 pass, 114 fail
```

The 114 failures are pre-existing and unrelated: Android builds, HTTP diagnostics, model
routing, workflow reconciliation. The baseline before this work was 116; two were fixed
in passing (see below).

`tests/mcp-transport.test.ts` includes a real protocol handshake over
`InMemoryTransport` with the official SDK client: `initialize`, `tools/list` with JSON
Schema for every tool, a `tools/call` returning structured content, and a denied call
returning `isError: true` rather than a protocol error.

### Fixed in passing

- `src/lib/hosting/railway/client.ts` and `src/lib/cloudflare/dns.ts` used TypeScript
  constructor parameter properties, which Node's strip-only loader rejects. Both were
  unimportable from any test that reached them; `tests/deployment-host.test.ts` had been
  crashing at import and now passes 19/19.
- `src/lib/hosting/secret-sync.ts` mentioned `value_ciphertext` in a comment, which
  tripped a source-scanning invariant that forbids the identifier appearing in that
  file. Rephrased without weakening the comment's meaning.

### Not verified

- **The route has not been exercised over real HTTP.** The transport logic, the
  handshake and the tool pipeline are tested, but no request has been sent to a running
  `/api/mcp`. A staging smoke test is the next step.
- **No live documentation fetch was performed.** The provider is tested against injected
  `fetch` and injected DNS; the real network path is unexercised.
