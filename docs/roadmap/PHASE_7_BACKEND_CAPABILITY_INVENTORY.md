# Phase 7 — Backend Capability Inventory

Static source audit only. No tests, lint, typecheck, build, server, browser, SQL, migration, deployment or paid call was run. No live Neon, Railway, Supabase or generated-app state was observed.

| Capability | Classification | Evidence | Honest limitation |
| --- | --- | --- | --- |
| Managed Neon provisioning, connection lifecycle and schema application | Fully implemented in code; requires external credentials/infrastructure; not live-verified | `src/lib/managed-backend/config.ts:10,43-60,274-337`; `service.ts:177-378,380-636`; `neon.ts:4,51-99,143-153,224-291`; `crypto.ts:18-66`; `run-agent.ts:1798-1886,1968-2089` | Opt-in; requires migration 30/35/37, Neon Agent Plan approval and server keys. |
| Managed-backend enrollment / authorization | Fully implemented in code; migrations required | `src/lib/managed-backend/enrollment.ts:53-59,235-281`; `enrollment-service.ts:93-302`; `enrollment-store.ts:8-14,93-117,181-209,270-295` | Separate state machine from backend lifecycle; do not merge. |
| Deterministic additive schema management | Fully implemented in code | `src/lib/managed-backend/migrations.ts:1-22,69-118,223-298`; `runner.ts:1-23,190-199,205-370`; `service.ts:275-300` | No destructive statement; schema read-back before ready. |
| Generated-app data API | Fully implemented in code; requires configured gateway | `src/app/api/app/v1/apps/[projectId]/data/[resource]/route.ts:25-55`; `.../[resource]/[id]/route.ts:31-68`; `src/lib/app-data/gateway.ts:1-21,70-114,257-491`; `query.ts:1-12,54-69,86-144,156-240` | No arbitrary SQL from browser; resource names come from validated model. |
| Generated-app end-user auth | Partially implemented | `src/lib/app-data/auth-service.ts:1-19,63-85,128-263`; `auth.ts:58-96,122-174`; `AGENTS.md:438` | Signup/login/logout/session exist; password reset absent. |
| Project secrets / environment-style storage | Fully implemented in code; requires server-only key and migration 11 | `src/lib/project-secrets/service.ts:1-18,170-193,196-348`; `store.ts:1-11,48-49,92-193`; `crypto.ts:1-11,32-70`; `11_project_secrets.sql:3-18,57-71,123-138` | Write-only metadata API; values never returned or injected into static output. |
| Backend provider registry and owner API/UI | Fully implemented in code and exposed | `src/lib/backend-providers/types.ts:20-21,38-48,130-198`; `service.ts:7-13,142-213,221-300`; `store.ts:1-10,86-103,130-191,200-222`; `src/app/api/projects/[projectId]/backend-providers/route.ts:24-30,132-208`; `src/components/workspace/v2/BackendCenter.tsx:226-330` | One active provider enforced by migrations 39/48. |
| Customer-owned infrastructure (Railway Postgres, workers, jobs, backups, Neon→Railway migration) | Backend implemented but not exposed in UI; requires external credentials/infrastructure | `src/app/api/customer-infrastructure/[projectId]/route.ts:1-13,63-76,78-149,151-309`; `src/lib/customer-infra/config.ts:1-12,177-262`; `store.ts:1-15,165-233`; `crypto.ts:1-17,48-134`; `src/lib/hosting/customer-database/service.ts:1-17,87-223`; `neon.ts:1-15,70-175` | No matching UI component found. Migration 62 required. |
| Customer-owned Supabase OAuth connection | Code present but product-retired/unsupported | `src/app/api/projects/[projectId]/supabase/*`; `src/lib/integrations/supabase/broker.ts:1-18,45-74,102-125`; `AGENTS.md:13,537-539` | Do not describe as supported. |
| Railway PostgreSQL as managed-backend provider | Unavailable / not implemented | `supabase/migrations/30_managed_backends.sql:25`; `docs/migration/CUSTOMER_DATABASE_MIGRATION_REPORT.md:164-168`; `AGENTS.md:402-404` | Neon remains the only wired managed provider. |
| Published generated Next.js server runtime exercising the data API | Unavailable in this repo | `AGENTS.md:433-437` | Data API is real but cannot be exercised from a published generated app here. |
| UI-only capabilities | None observed | `BackendCenter.tsx:226-330` calls real owner-checked routes. | No fake UI was found. |

## Security boundaries

- Owner RLS on managed backend registry, secrets and provider rows; ciphertext excluded from grants (`30_managed_backends.sql:71-95`, `11_project_secrets.sql:57-71,123-138`, `39_backend_providers.sql:391-408`).
- Service-role-only backend context and gateway proof (`48_backend_selection_authority.sql:431-435`, `35_managed_backend_runtime.sql:742-799`).
- Connection URIs and customer-infra references encrypted server-side with AAD binding (`managed-backend/crypto.ts:18-66`, `customer-infra/crypto.ts:48-134`).
- Parameterized Mavly-authored SQL only; user-owned rows bound by session user (`app-data/query.ts:54-69,86-144,156-240`).
- CORS origin derived from project id, not request (`app-data/cors.ts:1-35`).
- Caveat: `readActiveProvider()` uses a service-role-only RPC with the public anon client and is documented as expected to fail (`app-data/context.ts:108-152`). It yields "selection unknown" and must not be treated as an enforced boundary without a deliberate design change.

## Implemented safe improvement

`src/app/api/app/v1/apps/_shared.ts` now rejects an oversized declared `content-length` before reading the body, matching the sibling helper at `src/app/api/app/v1/_shared.ts:22-29`. The post-read 32 KB cap remains authoritative for chunked requests. No new dependency, migration, feature or provider change.
