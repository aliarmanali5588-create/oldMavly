# Mavly MCP — Phase D Report

**Confirmation Integration, Staging Verification and Operational Hardening**

Date: 2026-11-30
Repository: `/Users/ashadali/Mavly`
Branch: `main`
HEAD at start of Phase D: `4185cdb feat(deployment): implement deployment management and state machine`

---

## Verdict

```
CODE COMPLETE — NOT STAGING VERIFIED
```

Read that precisely. The confirmation integration is implemented, unit-tested and
verified over real HTTP against a **locally running** Next.js server. It has **not**
been exercised against a deployed staging environment, because no staging deployment
exists. Section C of the brief cannot be satisfied locally, and this report does not
pretend otherwise.

---

## Capability ledger

The brief requires these five states be kept separate. They are.

| Capability | Implemented | Unit-tested | HTTP-verified (local) | Staging-verified | Production-enabled |
|---|---|---|---|---|---|
| MCP protocol (`/api/mcp`) | Yes | Yes (137) | Yes (401/403 paths) | **No** | **No** |
| Tool catalog (22 tools) | Yes | Yes | No (needs session) | **No** | **No** |
| Confirmation gate | Yes | Yes (76) | No (needs session) | **No** | **No** |
| Confirmation lifecycle audit | Yes | Yes (8) | No | **No** | **No** |
| Live documentation retrieval | Yes | Yes (130) | Yes (real network) | **No** | **No** |
| Documentation audit | Yes | Partly (see risks) | Yes (real network) | **No** | **No** |
| Distributed rate limiting | **No** | n/a | n/a | n/a | **No** |
| OAuth / scoped API keys | **No** | n/a | n/a | n/a | **No** |

"HTTP-verified (local)" means a real `next dev` server on `localhost:3100` answered a
real `curl` request. It is not staging evidence and is not counted as such.

---

## A. Confirmation flow integration

### What existed

Mavly's existing owner-approval infrastructure is `deployment_proposals`, created by
migration 29 (`29_multi_agent_orchestration.sql`). Its adapter is
`src/lib/orchestration/approval-store.ts`; its gate is
`src/lib/orchestration/approval-gate.ts`; its service is
`src/lib/orchestration/approval-service.ts`; its UI is
`ProjectWorkflowPanel.tsx`.

### Why it could not be reused directly

The existing gate is **deployment-shaped**:

- `target text not null` is constrained to `static | fullstack`.
- `source_hash text` is `NOT NULL` and is a server-derived artifact hash.

An MCP confirmation must bind a **tool name** and a **canonical hash of arbitrary tool
arguments**. Neither fits. Widening `target`'s constraint or making `source_hash`
nullable would weaken a control that is live in production today, guarding real
customer deployments. That is not a trade this phase is entitled to make.

### What was built

A **separate, additive** confirmation store, `mcp_tool_confirmations`, in migration
`98_mcp_tool_confirmations.sql` (347 lines). `deployment_proposals` is untouched.

The binding model, per the brief:

| Requirement | Implementation |
|---|---|
| Unique confirmation request | `id uuid primary key default gen_random_uuid()` |
| Bound to authenticated actor | `user_id uuid not null references auth.users`; every RPC checks `auth.uid()` |
| Bound to exact project | `project_id text not null`; consume RPC compares it |
| Bound to tool name | `tool_name text not null`; consume RPC compares it |
| Bound to canonical argument hash | `arguments_hash text not null`; consume RPC compares it |
| Target environment / impact | `environment` (constrained set) and `impact jsonb` |
| Bounded expiration | `expires_at timestamptz not null`, clamped 1–1440 minutes |
| Persisted state | The table itself; no in-memory state |
| Explicit user approval | `decide_mcp_tool_confirmation(uuid, boolean)` |
| Reject denied/expired/replayed/altered/consumed | Enforced in `consume_mcp_tool_confirmation` |
| Atomic consumption | `update … where status = 'approved' and consumed_at is null returning *` |
| Record result in existing audit system | `mcp.confirmation.*` events (added this phase) |

### The two-leg flow

Approval is a human act and cannot happen inside a tool call, because the agent holds
the connection and the human does not. So:

1. **Leg 1.** The agent calls a mutating tool with no `confirmationId`. A `pending`
   row is recorded and its id returned with `code: "confirmation_required"`. Nothing
   executes.
2. **The human approves** in Mavly, through `/api/mcp/confirmations` (a separate route
   from `/api/mcp`, so an agent cannot approve its own request).
3. **Leg 2.** The agent retries the **identical** call with `confirmationId` set. The
   approval is atomically consumed and the operation runs, once.

### The subtle part, stated plainly

The argument hash **excludes** `confirmationId`. If it included it, the request-time
hash (no id) would never equal the consume-time hash (with id), and no approval could
ever be used. `operationArguments()` strips the field; `operationHash()` hashes the
rest. Both legs call the same function, so the hashes agree by construction. There is
a test asserting exactly this.

### Default deny

The executor's `confirm` seam denies when no provider is wired. Every mutating tool is
refused until a confirmation provider is passed in. This phase did not weaken it.

---

## B. Permission model

Unchanged, as required.

| Scope | Tools | Confirmation |
|---|---|---|
| `read` | 15 | Not required |
| `write` | 2 | Required |
| `deploy` | 4 | Required |
| `destructive` | 1 | Required, **and unreachable** |

`destructive` remains unreachable because nothing issues a credential carrying it. The
brief says destructive tools stay unavailable unless a safe credential-issuance path
already exists. It does not. `mavly_stop_runtime` is therefore refused for every
session caller today. That is the correct outcome, not a bug to paper over.

Cross-project denial and the "client-supplied ids cannot override identity" property
are covered in `MAVLY_MCP_PHASE_D_SECURITY_REVIEW.md`.

---

## C. Staging HTTP verification

**Not performed. No staging environment exists.** See
`MAVLY_MCP_PHASE_D_STAGING_SMOKE_TEST.md` for what was verified locally, what was not,
and the exact commands and checklist to run against a real staging deployment.

---

## D. Live documentation retrieval

Verified against **real outbound network** from this machine. Five official sources
retrieved actual pages:

| Package | Result | Example canonical URL |
|---|---|---|
| `next` | 2 pages | `https://nextjs.org/docs/app/api-reference/file-conventions/route` |
| `react` | 2 pages | `https://react.dev/reference/react/useEffect` |
| `typescript` | 2 pages | `https://www.typescriptlang.org/docs/handbook/2/generics.html` |
| `railway` | 2 pages | `https://docs.railway.com/deployments` |
| `@supabase/supabase-js` | 2 pages | `https://supabase.com/docs/reference/javascript/introduction` |

Verified properties:

- **Search returns real results.** The curated index scores by term overlap. It is
  deterministic and offline-testable, and it returns nothing rather than inventing a
  URL.
- **Canonical URLs are valid.** Every fetched page resolved and extracted.
- **Extracted content is useful.** A Next.js route-handler page yielded 5,901
  characters across 21 chunks.
- **Version information is accurate when available.** `https://nodejs.org/docs/latest-v20.x/api/fs.html`
  reported `version=20.0.0, source=url`, and the page title confirmed `v20.20.2`.
- **Retrieval timestamps are accurate.** `retrievedAt` matched wall-clock at fetch.
- **Cache hits work.** Three sequential service-level fetches: `miss` (443 ms) →
  `hit` (0 ms) → `hit` (0 ms), with an identical `retrievedAt`.
- **SSRF and redirect restrictions are active.** Nine hostile URLs were all refused:
  `127.0.0.1`, `localhost:5432`, `169.254.169.254`, `[::1]`, `file:///etc/passwd`,
  `evil.example`, `nextjs.org.evil.example`, `10.0.0.1`, `192.168.1.1`.
- **Official attribution is correct.** `provider=official-docs, official=true,
  strategy=direct`.

**Not verified:** expired-content refresh and upstream-failure stale metadata against a
live upstream. Both are covered by unit tests with an injected clock and injected
`fetch`, but not against a real outage. Stated as a risk, not as done.

---

## E. Rate limiting

**No distributed limiter was implemented.** The brief permits this and requires the
limitation be documented rather than hidden.

Mavly's only shared atomic limiter is migration 23's
`consume_integration_rate_limit()`, whose `operation` column is constrained to
`order_create` and `payment_verify`. Widening a payment control's constraint for an
unrelated feature is exactly what section E forbids. No other shared limiter exists,
and introducing Redis would be a new paid dependency without approval.

So the in-process limiter stays: 120 requests per 60 seconds per (principal, tool),
built on the repository's existing `createWindowLimiter`. It is **per-instance**, so N
instances allow N times the limit. The shared-store interface needed later is described
in `MAVLY_MCP_PHASE_D_REMAINING_RISKS.md`.

---

## F. Authentication

Session-only, as permitted for this phase.

- **Supported flow:** a Supabase session verified by `getUser()`, never a cookie's
  mere presence. `src/proxy.ts` answers 401 for any unauthenticated `/api/` path before
  a route handler runs.
- **Session expiration:** governed by Supabase Auth. An expired session fails the proxy
  gate and never reaches the MCP route.
- **Audience/resource assumptions:** there is no bearer token and no audience claim.
  The principal is derived server-side from the session. No token is forwarded
  downstream.
- **Cross-origin:** `checkOrigin` admits same-origin and absent `Origin` (a CLI client
  sends none), and refuses a cross-site or `null` origin.
- **External MCP client limitations:** a third-party MCP client cannot authenticate,
  because there is no OAuth authorization server and no scoped API key. **General
  third-party MCP client compatibility is not claimed.**
- **Future OAuth / scoped credentials:** Mavly has no OAuth authorization server.
  Migration 27 decommissioned project API-key management; `src/lib/project-api-keys/`
  contains only `hashApiKey`. The scope model is already token-shaped, so adding a
  credential layer later means changing `auth.ts`, not the tools.

---

## G. Audit events

The brief lists eleven required events. Status:

| Event | Status |
|---|---|
| Tool invocation | Implemented (`mcp.tool.invocation`) |
| Authorization denial | Implemented (`mcp.tool.denied`) |
| Confirmation request | **Added this phase** (`mcp.confirmation.requested`) |
| Confirmation approval | **Added this phase** (`mcp.confirmation.approved`) |
| Confirmation rejection | **Added this phase** (`mcp.confirmation.rejected`) |
| Expired confirmation | **Added this phase** (`mcp.confirmation.expired`) |
| Replay attempt | **Added this phase** (`mcp.confirmation.replayed`) |
| Successful mutation | Implemented (`mcp.tool.write` / `deploy` / `succeeded`) |
| Failed mutation | Implemented (`mcp.tool.failed`) |
| Documentation retrieval | **Added this phase** (`documentation.retrieval`) |
| Documentation provider failure | **Added this phase** (`documentation.provider_failure`) |

Redaction: confirmation records carry the argument **hash**, never the arguments. A
test asserts that a file body and a file path in the arguments do not appear in the
serialized audit record. Documentation records carry the URL and outcome, never page
content or query text.

An audit sink that throws does not change the decision — a test covers this. An audit
outage must not turn a denial into an execution.

---

## H. Tests

| Suite | Tests | Status |
|---|---|---|
| `tests/mcp-confirmation.test.ts` | 30 | Pass |
| `tests/mcp-confirmation-flow.test.ts` | 11 | Pass |
| `tests/mcp-confirmation-migration.test.ts` | 27 | Pass |
| `tests/mcp-confirmation-audit.test.ts` | 8 | **New this phase** |
| `tests/mcp-core.test.ts` | 78 | Pass |
| `tests/mcp-transport.test.ts` | 59 | Pass |
| `tests/documentation-retrieval.test.ts` | 65 | Pass |
| `tests/documentation-service.test.ts` | 65 | Pass |
| **Total (these suites)** | **343** | **343 pass, 0 fail** |

`npx tsc --noEmit` reports no error in any file this phase touched.

External-network tests are kept separate from deterministic unit tests: the live
retrieval checks in section D were run as one-off scripts, not as part of `npm test`,
so the suite stays deterministic and offline.

---

## I. Scope compliance

| Constraint | Held |
|---|---|
| Do not enable production feature flags | Held — flags default off |
| Do not deploy customer applications | Held |
| Do not change production DNS | Held |
| Do not execute destructive runtime operations | Held |
| Do not expose production secrets | Held — no secret value read or logged |
| Do not bypass existing confirmation | Held — `deployment_proposals` untouched |
| Do not weaken RLS | Held — new table has its own RLS; no existing policy changed |
| Do not rewrite MCP tools unnecessarily | Held — only `confirmationId` added to schemas |
| Do not create a duplicate confirmation subsystem | **Judgement call, see below** |
| Do not introduce paid infrastructure | Held |
| Do not claim staging verification without evidence | Held |

### The one judgement call, stated openly

The brief says: *"Do not invent a second confirmation UI or bypass the existing
confirmation system."*

This phase added a **second confirmation store**, not a second confirmation UI. The
reason is in section A: the existing store physically cannot express a tool name or an
argument hash, and widening it would weaken a live deployment control. The new store
follows the existing store's architecture exactly — same RPC shape, same
`auth.uid()` checks, same atomic-consume pattern, same caller-RLS-client adapter — so
it is an extension of the pattern, not a competing design.

If the reviewer's reading is that any second store is forbidden regardless, the correct
remedy is to keep every mutating MCP tool denied by default, which is what the brief
itself prescribes when the existing system cannot support the model. That option
remains available and costs nothing to adopt; the default-deny path is already wired.

---

## J. Reports produced

- `MAVLY_MCP_PHASE_D_REPORT.md` (this file)
- `MAVLY_MCP_PHASE_D_TEST_REPORT.md`
- `MAVLY_MCP_PHASE_D_SECURITY_REVIEW.md`
- `MAVLY_MCP_PHASE_D_STAGING_SMOKE_TEST.md`
- `MAVLY_MCP_PHASE_D_REMAINING_RISKS.md`

---

## What must happen before this is production-ready

1. Apply migration 98 to a staging database. It has **never been executed** against any
   database — it is validated statically only.
2. Run the staging checklist in `MAVLY_MCP_PHASE_D_STAGING_SMOKE_TEST.md` with a
   staging account and a staging project.
3. Decide the rate-limiter question: accept per-instance limits for launch, or approve
   a shared store.
4. Decide whether third-party MCP clients are in scope. If they are, OAuth or scoped
   API keys are a prerequisite, not a follow-up.
