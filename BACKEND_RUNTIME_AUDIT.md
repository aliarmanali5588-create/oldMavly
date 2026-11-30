# Mavly Generated Backend Runtime — Audit

Date: 2026-11-30
Scope: repository inspection only. No test, lint, typecheck, build, dev server, migration or HTTP probe was run (`AGENTS.md`).

## 1. Executive summary

Mavly **already runs generated server-side code in production**, but only as part of the Railway customer-hosting publish path:

- `src/lib/hosting/customer-hosting/profile.ts` selects a validated **Next.js App Router** runtime (`next build` + `next start -H 0.0.0.0`), a Vite static runtime, or an Expo Web static runtime, and generates Mavly's own Dockerfile.
- `src/lib/hosting/customer-hosting/service.ts` (`publishRailwayProject`) creates a private GitHub repository from the project source, commits an immutable SHA, creates/reuses a Railway project + environment + service bound to that repo, deploys the exact commit, attaches `<project>.mavly.xyz`, and waits on the durable reconciler.
- `src/lib/hosting/customer-hosting/reconciler.ts` advances Railway deployment / Cloudflare DNS / certificate / HTTPS health state in a fenced worker tick.

What is missing is a **runtime control plane**: a persisted runtime registry, a versioned runtime manifest, explicit runtime APIs, environment/secret management, cron, webhook ingress, runtime events/logs and usage limits. This audit proposes adding those as an additive layer over the existing Railway service — not a second deployment engine.

## 2. Existing execution infrastructure

### E2B previews (development only)
`src/lib/runtime-sandbox/` materializes `project_files` into an E2B sandbox, installs dependencies, runs a fixed framework dev server on loopback and exposes the provider preview URL. It is off by default, disposable, never writes back, and is reached through `/api/runtime/[projectId]` (`ensure` only). It is **not** a production runtime and must not be reused for customer traffic.

### Railway customer hosting (production)
- `src/lib/hosting/railway/client.ts` — bounded GraphQL client for projects, services, deployments, variables, domains, rollback, volumes.
- `src/lib/hosting/customer-hosting/service.ts` — publish/status/unpublish/rollback.
- `src/lib/hosting/customer-hosting/reconciler.ts` + `cleanup.ts` — fenced lifecycle and cleanup.
- `src/app/api/internal/hosting-reconciler/tick/route.ts` — authenticated worker tick (`CRON_SECRET` + Railway worker identity + private claim proof).
- `src/lib/hosting/customer-hosting/store.ts` — owner/worker RPC wrappers over migration 72.
- Migration 72 (`hosting_deployment_attempts`) + 76 fencing.
- `src/lib/hosting/customer-hosting/runtime-env.ts` — the reserved-name policy and the only planner for `NODE_ENV`, `PORT`, `MAVLY_APP_ORIGIN`, and `DATABASE_URL`.
- `src/lib/hosting/customer-hosting/secret-sync.ts` + migration 60 — save-time write-through of project secrets to the Railway service with metadata-only fingerprints.

### Customer-owned infrastructure
- `src/lib/hosting/railway/postgres.ts` — Railway PostgreSQL lifecycle (gated, unverified primitive).
- `src/lib/hosting/customer-worker/` + `src/lib/hosting/customer-queue/` + migration 62 — customer workers, the `project_customer_jobs` lease queue and health checks.
- `src/lib/customer-infra/store.ts` — service-role RPC wrappers.

### Managed data/auth gateway
- `src/lib/managed-backend/` + `src/lib/app-data/gateway.ts` — planner data model, additive schema compiler, and the public `/api/app/v1/apps/{id}/data|auth/*` API. Generated apps never receive a database credential; direct `DATABASE_URL` use is refused at publish.

## 3. Existing deployment database shape

- `public.project_deployments` (07, 56) — one row per project; provider (`railway`), Railway project/environment/service/deployment ids, previous deployment, source repo/branch/SHA, custom domain, DNS/certificate state, status, URL.
- `public.hosting_deployment_attempts` (72) — one row per `(project_id, source_commit_sha)` with a lifecycle state machine, leases, retries and cleanup.
- `public.project_deployments` writes are owner-scoped for reads; provider ids are written by the fenced worker RPCs, not the browser.
- `public.project_customer_jobs` (62) — separate from `project_runs`, lease-claimed and idempotent per key.

## 4. Existing secrets and encryption

- Project secrets: `project_secrets` (11), AES-256-GCM with owner/project/row AAD, server-only `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY`; values are never readable by the authenticated role.
- Integration secrets: `MAVLY_INTEGRATION_ENCRYPTION_KEY`.
- Customer infrastructure: `MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY` (32-byte base64, versioned rotation).
- Reserved-name policy for injected runtime env (`runtime-env.ts`) blocks every `MAVLY_`, `RAILWAY_`, `SUPABASE_`, `VERCEL_`, `NEON_`, `E2B_`, `CLOUDFLARE_` name.

## 5. Existing observability

- `project_runs` / `project_run_batches` — generation pipelines.
- `hosting_deployment_attempts` — deployment lifecycle, DNS/TLS/health evidence.
- `agent_activity_events` (80) — agent activity.
- `project_verifications`, Android builds, runtime-sandbox rows.
- `src/lib/observability/` — correlation ids, generation events, redaction.
- There is **no runtime-scoped event/log store** for generated-app deployment, API request, cron or webhook history.

## 6. Previous file-storage work

The generic storage layer (`src/lib/storage/`) and migration 95 exist in the working tree but:
- migration 95 is **not applied**;
- `MAVLY_FILE_STORAGE_ENABLED` is off by default;
- it is not wired into attachments/images/snapshots;
- no test/build was executed.

This task therefore **must not depend on storage APIs**. The backend runtime does not use generic file storage at all.

## 7. Missing capabilities (gap map)

| Requirement | Current state | Gap |
|---|---|---|
| Generated API endpoints | Next.js `app/api/**` routes are served by the Railway service | No control-plane visibility into declared endpoints |
| Server business logic | Runs inside Railway service | No runtime contract/health/restart API |
| Env vars / secrets | Project secrets are synced to Railway at save time | No runtime-scoped env API, no public/private distinction for generated apps |
| Cron | None | No declarations, store, scheduler or execution history |
| Webhooks | Razorpay payment webhooks exist for Mavly billing, not generated apps | No per-app ingress, signing, idempotency or delivery history |
| Runtime logs/status | Hosting attempt lifecycle + provider status | No runtime event log, no app/deployment log API |
| Deploy/restart/lifecycle | Publish/unpublish/rollback via hosting | No runtime deploy/restart/stop control plane |
| Resource isolation | One Railway service per project | No runtime usage/limits registry |
| Failure recovery | Hosting reconciler + cleanup outbox | No runtime-level reconciliation or event history |
| Manifest | None (`mavly.runtime.json` absent) | No validated contract between generation and runtime |

## 8. Provider capability assessment (from the code and current Railway public API surface already wrapped)

Verified in this repository's Railway client:
- project/service/environment creation and listing;
- deploy an exact commit (`serviceInstanceDeployV2`);
- deploy the service's current source (`serviceInstanceDeploy`);
- deployment status and latest deployment list;
- rollback to a deployment (`deploymentRollback`);
- service variables create/update/delete (names only are returned);
- custom domains and certificate/DNS status;
- service delete and project delete.

**Not wrapped / not documented in the repository:**
- a provider-native “stop/pause service” operation;
- a provider log-streaming query;
- provider-side cron scheduling;
- per-service CPU/memory mutation beyond `serviceInstanceLimits` reads.

Everything using those capabilities must report “unsupported” rather than inventing a call. Railway’s own docs must be rechecked by an operator before enabling mutations; the agent cannot make live calls.

## 9. Proposed architecture (adapted to this repository)

```
                    MAVLY CONTROL PLANE (Next.js)
   /api/backend-runtime/[projectId]/{status,deploy,restart,rollback,logs,config,cron,webhooks}
                                |
              runtime manifest (mavly.runtime.json, validated)
                                |
                  project_runtimes registry (migration 96)
                                |
          existing customer hosting: publishRailwayProject / getRailwayDeploymentStatus
                                |
                       ONE Railway service per project
                                |
                   generated Next.js server (app/api/**, server actions)
                                |
              managed data gateway (/api/app/v1/apps/{id}/...)  [no DB credential]
```

Key decisions:
- **No second Railway service and no new provider.** The runtime is the existing hosting service; the registry joins `project_deployments` for provider ids and status.
- **No generated code in the Mavly process.** Deployment and health observation only; generated code runs in Railway.
- **Manifest is additive.** When `mavly.runtime.json` is absent, defaults are derived from `planCustomerRuntime`; an invalid manifest refuses deployment (no silent fallback of a declared command).
- **Cron/webhooks are declared in the manifest and persisted in Mavly.** Webhook ingress is public and signature-verified; delivery is recorded before acknowledgement.
- **Unsupported operations are explicit.** Stop/delete/log-stream are refused or reported `NOT_SUPPORTED` where the provider path is not documented/wrapped.

## 10. Blockers and dependencies

1. **Migration 96** required; not applied.
2. **Railway credentials** and hosting migrations 72/76 required for deploy/status.
3. **Project source must be a supported customer runtime profile** (Next.js App Router today).
4. **No scheduler worker exists for runtime cron.** A durable tick is required; this change does not add an unapproved worker loop (see remaining risks).
5. **Provider-native logs are not wrapped.** Mavly persists lifecycle/execution summaries only.
6. **No runtime UI** is included; adding it would touch the copied workspace UI.
7. `AGENTS.md` forbids running tests/typecheck/build/migrations. Nothing here is verified.

## 11. Audit conclusion

The correct extension point is the existing Railway customer-hosting service plus a new additive registry/manifest/env/event/webhook layer. Replacing E2B or the hosting pipeline would break working behavior and is explicitly out of scope.
