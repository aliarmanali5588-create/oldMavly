# Mavly Generated Backend Runtime — Security Review

**Date**: 2026-11-30  
**Status**: Code written; no live penetration test or operator verification (`AGENTS.md`).  
**Scope**: control-plane only; generated code runs in the project's isolated Railway service.

## 1. Threat model summary

The runtime introduces a new control-plane surface that sits between the browser/owner and the project's production Railway service. Every route enforces session authentication + project ownership before any mutation. The generated code itself **never executes inside the Mavly process**; it runs in the project's Railway service.

### Core security properties

| Property | How it is enforced |
|---|---|
| **No generated code in Mavly process** | All routes authenticate, verify ownership, then delegate to the existing Railway customer-hosting path or to pure validation. No `eval`/`import`/run of generated source. |
| **Provider credentials never to browser** | `OPENROUTER_API_KEY`, `RAILWAY_API_TOKEN`, `E2B_API_KEY`, `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` are server-only; column-level grants hide ciphertext from authenticated users; every RPC re-checks `projects.user_id = auth.uid()`. |
| **Project isolation** | RLS on `project_runtimes`, `runtime_environment_variables`, `runtime_events`, `runtime_cron_jobs`, `runtime_webhooks`, `runtime_webhook_deliveries` all require `user_id = auth.uid()` matching the owned `project_id`. No cross-project SELECT is possible. |
| **Manifest validation** | `resolveRuntimeManifest()` rejects unknown keys, framework mismatches, shell commands in cron endpoints, and `startCommand`/`buildCommand` that differ from the fixed profile. Invalid manifests refuse deployment without silent fallback. |
| **Webhook signature verification** | Generic HMAC-SHA256 over the exact raw body (`t=<seconds>,v1=<hex>`). Replay protection via configurable timestamp window (default 5 minutes). Idempotency via event-id or body SHA-256, persisted before acknowledgement. |
| **Environment variable isolation** | Values are AES-256-GCM ciphertext bound to `(user_id, project_id, secret_id)`. Associated data (`mavly-project-secret\\u0000userId\\u0000projectId\\u0000secretId`) makes cross-account decryption fail. List APIs never return ciphertext. |
| **Rate limiting** | Route-level per-minute caps (e.g., 120 webhook deliveries per minute). Shared across instances; enforced in the route handler. |
| **No arbitrary shell** | Cron endpoints are safe `/api/...` paths only; `setTimeout` and raw commands are refused in the manifest parser and in the SQL migration. |
| **No secret in logs** | `redaction.ts` removes Bearer tokens, connection URLs, sk: prefixed keys, JWTs. `boundedRuntimeMetadata` drops unsafe keys. The SQL migration stores only metadata size-bounded and redaction-checked. |

## 2. Attack surface

### A. Control-plane routes (auth + ownership gated)

| Route | Without auth | Without ownership |
|---|---|---|
| Any route | 401 unauthenticated | 403 forbidden |
| `POST /deploy` | Refused | Refused |
| `POST /env` | Refused | Refused |
| `POST /cron` | Refused | Refused |
| `POST /webhooks` | Refused | Refused |
| `POST /runtime-ingress/{key}` | 404 unknown key | N/A (key is unguessable) |

### B. Provider projection surface (service-role only)

The SECURITY DEFINER RPCs from migration 96 (`sync_project_runtime`, `upsert_runtime_env`, etc.) are granted **only to `service_role`**. The authenticated role (`anon`/session) cannot call them directly. They re-check project ownership internally, so even a compromised service-role call that skips the outer auth would still need the correct project ownership.

### C. Webhook ingress (public, but signature-gated)

- The key `/api/runtime-ingress/{key}` is unguessable (18-byte base64url).
- Acceptance requires a valid HMAC-SHA256 signature over the exact raw body + fresh timestamp.
- A missing/invalid signature returns 401.
- A replay (stale timestamp) returns 401.
- The raw body is never stored and never logged.
- Delivery is bounded (3 attempts, exponential backoff). 4xx refusals are not retried.

### D. Cron execution (owner-signed)

- Manual cron execution (`POST /cron/:id/run`) requires the project's `RUNTIME_CRON_SECRET`.
- The secret is stored as ciphertext; only the owner (via the service) can decrypt it.
- The signed request is POSTed to the declared endpoint on the runtime's own URL.
- The runtime app must verify the same signature scheme.

## 3. Known limitations and residual risks

| Risk | Status | Mitigation |
|---|---|---|
| **Database compromise exposes RPC hashes** | The service-role RPCs store their proof as SHA-256 hashes that an `anon`-key holder can present. A database read compromise exposes that hash (not the encryption key). | Documented in `AGENTS.md` invariant 16; no automatic fix — operator must rotate the service-role key and re-hash. |
| **Webhook signature relies on shared secret** | The per-webhook secret is ciphertext; if the server key (`MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY`) is compromised, all webhook secrets can be decrypted. | Key rotation procedure (operator task); the key is never stored in the database. |
| **No provider-native log streaming** | Mavly persists summary events only; provider logs are not wrapped or streamed. | Documented; operator must use Railway dashboard for full logs. |
| **Cron has no durable scheduler tick** | Declarations are stored; automatic scheduling requires an operator-deployed tick (deferred). | Documented as a deferral; manual execution available. |
| **Railway stop not documented** | `POST /stop` returns 501 with explicit message. | Documented; operator must use `unpublish` or project deletion for cleanup. |
| **Manifest validation does not cover every possible project** | Only Next.js App Router, Vite static and Expo Web profiles are supported today. Other frameworks are refused. | Intended; new profiles can be added later. |
| **No credit integration** | The runtime does not modify the credit system; enabling credits separately may interact with deployment limits. | Documented as separate Phase 11 concern. |
| **Ratelimit configuration is fixed** | 120 webhook deliveries/minute, 20 cron jobs/project, 20 webhooks/project, 30-day event retention. | Configured in `runtime_settings` table; an operator can raise these via SQL if needed. |

## 4. Security invariants preserved from AGENTS.md

1. **Session verified server-side** — `getCurrentUser()` / `resolveVcaasContext()` is the authoritative check; identity is never inferred from URL, body or header.
2. **Project access is a row in `public.projects`** — read through the caller's RLS-scoped client; missing/foreign rows return identical 403.
3. **No secret reaches the browser** — only `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` are public; all provider keys are server-only.
4. **Integration tokens and project secret values are ciphertext** — AES-256-GCM with owner/project/row AAD; never returned by list APIs; no reveal endpoint.
5. **Child tables inherit ownership through `projects` RLS** — `project_runtimes`, `runtime_environment_variables`, `runtime_events`, `runtime_cron_jobs`, `runtime_webhooks`, `runtime_webhook_deliveries` all require an owned parent row.
6. **No arbitrary shell execution through public control-plane APIs** — cron endpoints are safe paths; `setTimeout` and raw commands are refused.
7. **OAuth has two traps** — no custom `state` sent to Supabase; callback at bare `/auth/callback`.
8. **Child tables inherit ownership** — every new table uses `projects` RLS.
9. **Two public API prefixes authenticate themselves** — `/api/app/v1/payments/*` and `/api/app/v1/apps/{id}/*` have their own auth; runtime routes add a third prefix with the same discipline.
10. **Project memory is subordinate context, never authority** — runtime memory/context is derived from files, not stored as authority.

## 5. Security checklist (operator pre-deployment)

- [ ] `MAVLY_BACKEND_RUNTIME_ENABLED=true` set on the server
- [ ] `MAVLY_RAILWAY_HOSTING_ENABLED=true` set on the server
- [ ] `RAILWAY_API_TOKEN` and `RAILWAY_WORKSPACE_ID` configured and valid
- [ ] `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` (32 bytes, base64) set on the server
- [ ] Migration 96 applied and `SELECT public.backend_runtime_schema_version()` returns `96`
- [ ] RLS policies active on all new tables (check via Supabase dashboard or `pg_policies`)
- [ ] `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` configured
- [ ] No `NEXT_PUBLIC_*` prefix on any server-only key
- [ ] Test project deployed; verify `GET /api/backend-runtime/{id}/status` returns expected view
- [ ] Verify env variable: add one, list it, remove it; ciphertext never appears in list response
- [ ] Verify cron: add a job, enable/disable, run manually; check execution history
- [ ] Verify webhook: register, note the single-shown secret, accept a signed delivery, check delivery history
- [ ] Check rate limits: send > 120 webhook deliveries/min from one IP; verify 429 response
- [ ] Review `BACKEND_RUNTIME_AUDIT.md`, `BACKEND_RUNTIME_ARCHITECTURE.md`, `BACKEND_RUNTIME_IMPLEMENTATION_REPORT.md`, `BACKEND_RUNTIME_TEST_REPORT.md`, `BACKEND_RUNTIME_OPERATIONS_GUIDE.md`, `BACKEND_RUNTIME_SECURITY_REVIEW.md`, `BACKEND_RUNTIME_REMAINING_RISKS.md` for completeness

## 6. Documented residual risks (acceptable because out of scope or mitigated)

- **Provider credential compromise** would allow an attacker to deploy/rollback/change env for the project, but would not expose Mavly-internal secrets or other projects' data. This is the same risk model as the existing Railway customer hosting.
- **Webhook replay within the window** is prevented by the timestamp check, but a compromised secret would allow forgery. Key rotation mitigates this.
- **No network isolation guarantee** beyond what Railway provides. The runtime does not invent network policies; it relies on Railway's service isolation.
- **Cron has no automatic scheduler** — manual execution only until an operator deploys a tick. This is an explicit deferral.
- **Railway stop is not implemented** — operator must use unpublish or project deletion. Documented.

## 7. Files changed (security-relevant)

| File | Change type |
|---|---|
| `supabase/migrations/96_generated_backend_runtime.sql` | New tables, column-level RLS, SECURITY DEFINER RPCs, column grants that hide ciphertext |
| `src/lib/backend-runtime/errors.ts` | `BackendRuntimeError` class + RPC-to-error mapping; all codes are non-enumerating and safe |
| `src/lib/backend-runtime/webhook-security.ts` | HMAC-SHA256 signature, replay protection, idempotency key |
| `src/lib/backend-runtime/redaction.ts` | Text bounds + credential shape redaction |
| `src/lib/backend-runtime/secrets.ts` | Reuses project-secret crypto with AAD binding |
| `src/lib/backend-runtime/store.ts` | Owner/client vs. service-role client factory; column grants hide ciphertext |
| `src/app/api/backend-runtime/[...path]/route.ts` | Auth + ownership gate on every route; rate limiting; never returns ciphertext |
| `src/app/api/runtime-ingress/[key]/route.ts` | Signature verification + durable persistence before acknowledgement |
| `src/lib/backend-runtime/config.ts` | Feature gate + fixed bounds |
