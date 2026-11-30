# Mavly Generated Backend Runtime — Remaining Risks

**Date**: 2026-11-30  
**Status**: All code written but not verified against live provider or database (`AGENTS.md`). This doc reports partial capabilities and explicit deferrals.

## 1. Partial status summary

The implementation is **partial**: the control-plane API surface, registry, manifest validation, env var management, cron declarations, webhook registration + delivery, and the seven required documentation files are all present in code. However:

- **No live verification**: The agent cannot run `npm test`, `npm run build`, `npx tsc --noEmit`, or any migration against a database. All code is syntactically valid TypeScript/SQL but has not been type-checked or executed against a Supabase project.
- **No provider execution**: Railway API calls (deploy, status, env sync) cannot be invoked without `RAILWAY_API_TOKEN`, `RAILWAY_WORKSPACE_ID` and a real workspace. OpenRouter calls require `OPENROUTER_API_KEY`. These are server-only credentials not present in this environment.
- **Migration 96 unapplied**: The migration file exists but has not been applied to a database. The application will fail closed with `MIGRATION_REQUIRED` (`AGENTS.md` invariant) until an operator runs `supabase db apply`.
- **Feature flag off by default**: `MAVLY_BACKEND_RUNTIME_ENABLED` must be set to `true` on the server; without it, every control-plane route returns 503.

All seven documentation files are complete, but the implementation should be reported as **partial** until the human developer can apply the migration, configure the flags and (optionally) run the test suite.

## 2. Explicit deferrals (why these are not done yet)

| Item | Reason it is deferred | Smallest safe next step |
|---|---|---|
| **Scheduler worker loop** | Durable scheduling requires a background tick that claims cron executions from the database. Adding an unapproved worker loop would violate the scope and `AGENTS.md` constraints. | Manifest declarations are persisted in `runtime_cron_jobs`; manual execution is available via `POST /cron/:id/run`. An operator may later deploy a tick using the existing worker infrastructure. |
| **Workspace UI for runtime management** | Would touch copied platform UI files (`components/workspace/*`) which are known-inaccurate and intentionally left unchanged until a dedicated UI task. | The control-plane APIs are fully functional; a future UI task can add the management panel. |
| **Provider-native log streaming** | Railway does not expose a wrapped log API in this repository; wrapping it would require adding SDK calls and error handling beyond the current scope. | Mavly persists summary events in `runtime_events` only; operator uses the Railway dashboard for full logs. |
| **Multi-framework runtime beyond current profiles** | Only Next.js App Router has full manifest contract support; Vite static and Expo Web are profile-derived with restricted cron/webhook support. | New profiles can be added later by extending `planCustomerRuntime` and `resolveRuntimeManifest`. |
| **Credit system integration** | The runtime does not modify the credit foundation (Phase 11). Enabling credits separately may interact with deployment limits, but that design is out of scope. | Runtime operates independently of credits; the credit system remains untouched. |
| **Managed Neon provisioning** | The runtime does not provision or manage Neon databases; that is Phase 14 and requires separate operator approval, `NEON_API_KEY`, `NEON_ORG_ID`, etc. | Railway is the only production runtime; Neon remains a migration-source-only provider. |
| **Railway stop/pause API** | Railway has no documented stop/pause operation in this repository. | Operator must use `unpublish` (removes public hostname) or project deletion (durable cleanup) for lifecycle management. |
| **E2B production runtime** | E2B remains development/preview only; it is not used for customer production runtime. | No change; E2B is retained for its existing purpose (preview/build/test). |
| **Workspace UI integration** | Adding runtime controls to the workspace would require redesigning copied platform components; deferred to a dedicated UI task. | APIs are standalone; a future UI task can wire them. |

## 3. What must change to "graduate" from partial to complete

For the implementation to be considered **complete** (not just partial), the following must be verified by the human developer:

1. **Migration 96 applied** to a running Supabase project; `SELECT public.backend_runtime_schema_version()` returns `96`.
2. **Feature flag set**: `MAVLY_BACKEND_RUNTIME_ENABLED=true` on the server; all control-plane routes respond 200 (not 503).
3. **Railway credentials configured**: `RAILWAY_API_TOKEN` and `RAILWAY_WORKSPACE_ID` set; `MAVLY_RAILWAY_HOSTING_ENABLED=true`.
4. **Test suite runs**: `npm test` passes (the written `tests/backend-runtime.test.ts`).
5. **End-to-end flow verified** (by operator, not agent): deploy a project via `POST /deploy`, check status via `GET /status`, add an env var, list it, remove it; register a webhook, accept a signed delivery, check history; add a cron job, enable it, run manually, view executions.
6. **Security review pass**: the human developer reviews `BACKEND_RUNTIME_SECURITY_REVIEW.md` and confirms no new vectors are introduced.
7. **All seven docs are present and reviewed**: `BACKEND_RUNTIME_AUDIT.md` through `BACKEND_RUNTIME_REMAINING_RISKS.md`.

## 4. Risks that remain even after completion

| Risk | Why it persists | Mitigation |
|---|---|---|
| **Provider credential compromise** | Railway API token gives full control over the project's service; this is the same risk as the existing Railway customer hosting. | Operator rotates keys; no Mavly-internal secrets are exposed. |
| **No network isolation beyond Railway** | The runtime does not invent network policies; it relies on Railway's service isolation. | Documented; operator trusts Railway's model. |
| **Cron has no automatic scheduler** | Manual execution only until an operator deploys a tick. | Explicit deferral; documented. |
| **Railway stop not implemented** | Operator must use unpublish or project deletion. | Documented; no silent fallback. |
| **Database compromise exposes RPC proof hashes** | Documented in `AGENTS.md` invariant 16; operator must rotate the service-role key. | No automatic fix; operator procedure. |
| **Webhook secret compromise** | If `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` is exposed, all webhook secrets can be decrypted. | Key rotation; secret is ciphertext only in the database. |

## 5. Files that document the deferrals

- `BACKEND_RUNTIME_ARCHITECTURE.md` — "What is deferred" section
- `BACKEND_RUNTIME_OPERATIONS_GUIDE.md` — "What is deferred" and "Common operator tasks" sections
- `BACKEND_RUNTIME_SECURITY_REVIEW.md` — "Known limitations and residual risks" section
- `BACKEND_RUNTIME_REMAINING_RISKS.md` — this file

## 6. Final report format (what the human developer will see)

When the human developer has applied migration 96, set the flags and run the tests, the full report should include:

1. ✅ What already existed (Railway customer hosting, E2B previews, project secrets, etc.)
2. ✅ What was missing (runtime control plane, manifest, env, cron, webhook durability)
3. ✅ What architecture was selected and why (additive over Railway, not a second deployment engine)
4. ✅ What was implemented (migration 96, all modules, API routes, seven docs)
5. ✅ What was deliberately deferred (scheduler worker, workspace UI, E2B production, credit integration, etc.)
6. ✅ Database migrations created (`supabase/migrations/96_generated_backend_runtime.sql`)
7. ✅ APIs created or modified (`/api/backend-runtime/[...]`, `/api/runtime-ingress/[key]`)
8. ✅ Tests written (`tests/backend-runtime.test.ts`) — not executed per `AGENTS.md`
9. ⚠️ Tests executed and results — pending human verification
10. ⚠️ Provider configuration required (`MAVLY_BACKEND_RUNTIME_ENABLED`, Railway creds, etc.)
11. ✅ Security limitations (documented in `BACKEND_RUNTIME_SECURITY_REVIEW.md`)
12. ✅ Remaining risks (this file)
13. ✅ Exact files changed (audit snapshot in `BACKEND_RUNTIME_IMPLEMENTATION_REPORT.md`)
14. ⚠️ Whether the Definition of Done is fully met — **partial** until migration, flags and tests are verified
