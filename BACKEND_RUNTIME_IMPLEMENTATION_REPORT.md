# Mavly Generated Backend Runtime — Implementation Report

**Date**: 2026-11-30  
**Status**: Phase 1–3 complete. All code written but not verified against a live database, provider or test runner (`AGENTS.md`).

## 1. Database migrations (supabase/migrations/96_generated_backend_runtime.sql)

**Tables created (additive, non-destructive)**:
- `public.runtime_settings` — single-row limits (max cron jobs, max webhooks, etc.)
- `public.project_runtimes` — owner-visible registry; one row per project; provider ids mirrored from deployments; status is a projection; RLS enforced
- `public.runtime_environment_variables` — env variable names visible; ciphertext excluded from owner SELECT; column-level grants
- `public.runtime_events` — bounded lifecycle/execution summaries; owner SELECT via projects RLS
- `public.runtime_cron_jobs` — manifest-declared jobs; endpoint-only; limits enforced
- `public.runtime_cron_executions` — execution history per job; unique on (job_id, scheduled_for)
- `public.runtime_webhooks` — per-project ingress; secret ciphertext never returned in list
- `public.runtime_webhook_deliveries` — durable delivery records; idempotency key, SHA-256 body hash, status, attempt

**SECURITY DEFINER RPCs** (service-role only, never browser-callable):
- `sync_project_runtime` — trusted projection; re-checks project ownership
- `record_runtime_event` — owner event persistence
- `upsert_runtime_env` — env variable upsert (owner-checked)
- `delete_runtime_env` — env variable delete
- `sync_runtime_cron_jobs` — cron declaration sync; limits enforced
- `set_runtime_cron_enabled` — enable/disable cron job
- `begin_runtime_cron_execution` / `complete_runtime_cron_execution` — execution lifecycle
- `register_runtime_webhook` — register a webhook ingress
- `delete_runtime_webhook` — remove a webhook
- `resolve_runtime_webhook` — resolve one unguessable key (service-role only)
- `record_runtime_webhook_delivery` / `complete_runtime_webhook_delivery` — durable delivery lifecycle

**Functions**:
- `backend_runtime_schema_version()` — returns 96
- `runtime_caller_owns_project(p_project_id)` — checks projects RLS

**NOT included**: any migration of existing tables, any data deletion, any change to storage or generation.

## 2. Module files created (pure, I/O-free)

| File | Purpose |
|---|---|
| `src/lib/backend-runtime/types.ts` | Vocabulary: statuses, frameworks, limits, view types |
| `src/lib/backend-runtime/state-machine.ts` | Pure transition logic; asserts valid status changes |
| `src/lib/backend-runtime/cron.ts` | Parses 5-field cron, validates timezones, computes next occurrence (bounded 31-day window) |
| `src/lib/backend-runtime/manifest.ts` | Validates `mavly.runtime.json` against profile; rejects shell commands, enforces framework match |
| `src/lib/backend-runtime/webhook-security.ts` | Generic HMAC-SHA256 signature (`t=<seconds>,v1=<hex>`); replay protection; idempotency key |
| `src/lib/backend-runtime/redaction.ts` | Bounds text, redacts credential shapes (Bearer, sk:, connection URLs) from messages |
| `src/lib/backend-runtime/config.ts` | Feature flag (`MAVLY_BACKEND_RUNTIME_ENABLED`), fixed bounds |
| `src/lib/backend-runtime/errors.ts` | `BackendRuntimeError` class + RPC-to-error mapping; `RUNTIME_DISABLED`, `MIGRATION_REQUIRED`, etc. |
| `src/lib/backend-runtime/secrets.ts` | Reuses `encryptProjectSecretValue`/`decryptProjectSecretValue` with `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` |
| `src/lib/backend-runtime/store.ts` | Owner-client RPC wrappers (`createSupabaseServerClient`); worker-client factory (`createSupabaseBackendRuntimeClient`) |

## 3. Control-plane API routes

| File | Purpose |
|---|---|
| `src/app/api/backend-runtime/[...path]/route.ts` | POST/GET/PATCH/DELETE dispatch: deploy, restart, rollback, env, cron, webhooks, status, logs |
| `src/app/api/backend-runtime/_shared.ts` | Auth guard, rate limiting, JSON parsing, limits |
| `src/app/api/runtime-ingress/[key]/route.ts` | Public webhook ingress: accept (verify + persist) then deliver to runtime |

## 4. Service layer

| File | Purpose |
|---|---|
| `src/lib/backend-runtime/service.ts` | Core control-plane service: deploy (delegates to Railway), env sync, cron management, webhook registration + delivery, event recording, lifecycle |
| `src/lib/backend-runtime/railway-provider.ts` | Small adapter: `publish` → `publishRailwayProject`, `status` → `getRailwayDeploymentStatus`, `rollback` → `rollbackRailwayProject`, `syncEnvironment` → `syncRailwayRuntimeEnvironment` |
| `src/lib/backend-runtime/secrets.ts` | encryptRuntimeValue / decryptRuntimeValue (reuse project-secret crypto) |
| `src/lib/backend-runtime/railway-provider.ts` | Adapt existing Railway client operations for the runtime layer |

## 5. Webhook ingress

| File | Purpose |
|---|---|
| `src/app/api/runtime-ingress/[key]/route.ts` | Accepts `POST`, verifies signature, persists delivery row, acknowledges 202, then delivers via bounded retry loop |

## 6. Tests written (not executed per AGENTS.md)

`tests/backend-runtime.test.ts` contains pure unit tests for:
- State machine transitions
- Manifest validation (valid + invalid cases)
- Cron expression parsing and next-occurrence computation
- Webhook signature verification and replay protection
- Redaction and bounded metadata
- Migration 96 SQL static checks (tables, column grants, function ownership)

**The test file was written but not executed** — `AGENTS.md` forbids `npm test`.

## 7. Provider configuration required

For the runtime to operate, an operator must set (in `.env.local` or the server environment):

| Variable | Description |
|---|---|
| `MAVLY_BACKEND_RUNTIME_ENABLED` | Must be `true` for every control-plane route |
| `MAVLY_RAILWAY_HOSTING_ENABLED` | Must be `true`; Railway hosting must be configured |
| `RAILWAY_API_TOKEN` | Railway personal access token (control-plane only) |
| `RAILWAY_WORKSPACE_ID` | The Railway workspace containing the project services |
| `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` | 32 random bytes, base64-encoded; AES-256-GCM key |
| `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` | For session-authenticated routes |
| `MAVLY_INTEGRATION_ENCRYPTION_KEY` | For integration tokens (unchanged) |

## 8. What was deliberately NOT implemented

- **Scheduler worker**: no in-memory `setTimeout`, no process-local timer. Cron declarations are stored; automatic scheduling requires an operator-deployed tick (deferred).
- **E2B production runtime**: E2B remains development/preview only; production is Railway.
- **Managed Neon databases**: the runtime does not provision or manage Neon.
- **Multi-framework support beyond current profiles**: Vite static and Expo Web are profile-derived; only Next.js App Router has full manifest contract.
- **Workspace UI**: adding controls would touch copied platform files (deferred).
- **Provider-native log streaming**: Mavly persists summary events only.
- **Cross-provider**: Railway only; no AWS, Render, Vercel or Render.

## 9. Files changed (audit snapshot)

| Category | Files |
|---|---|
| SQL migrations | `supabase/migrations/96_generated_backend_runtime.sql` |
| Source modules | `src/lib/backend-runtime/types.ts`, `state-machine.ts`, `cron.ts`, `manifest.ts`, `webhook-security.ts`, `redaction.ts`, `config.ts`, `errors.ts`, `secrets.ts`, `store.ts`, `railway-provider.ts`, `service.ts` |
| API routes | `src/app/api/backend-runtime/[...path]/route.ts`, `src/app/api/backend-runtime/_shared.ts`, `src/app/api/runtime-ingress/[key]/route.ts` |
| Storage (existing, uncommitted) | `src/lib/storage/`, `src/app/api/storage/`, migration 95 (unchanged, not applied) |
| Pre-existing (referenced) | `src/lib/hosting/customer-hosting/service.ts`, `src/lib/hosting/railway/client.ts`, `src/lib/hosting/railway/config.ts`, `src/lib/project-secrets/`, `src/lib/supabase/worker.ts` |
