# Mavly Generated Backend Runtime — Architecture

**Date**: 2026-11-30  
**Status**: Phase 1 complete. The architecture is additive over existing Railway customer hosting; it does not replace it.

## 1. Overview diagram

```
                    MAVLY CONTROL PLANE (Next.js / Supabase anon session)
                         |
               /api/backend-runtime/[projectId]/...
                         |
               +-------------+--------------+
               |            |              |
       Runtime API          Scheduler        Webhook API
               |            |              |
               +-------------+--------------+
                         |
                   project_runtimes registry
               (migration 96: SQL, RLS, RPCs)
                         |
               +-------------+--------------+
               |            |              |
    Railway Provider    Manifest validation    Environment/secret sync
    (existing service)   (manifest/manifest)     (project_environment_variables)
                         |
               +-------------+--------------+
               |            |              |
           Isolated Railway              Durable cron/webhook
           service per project           declarations + delivery records
               |            |              |
           /api/v1/...          /api/internal/...    /api/runtime-ingress/{key}
       Generated backend           Cron executions      Webhook deliveries
       application code            (recorded, not          (signature + idempotency)
                                         executed)
```

## 2. Execution domains (as specified)

### A. Mavly Control Plane

Responsible for runtime provisioning, deployment orchestration, environment variable
management, cron scheduling, webhook registration, log collection and usage tracking.

- **Auth + ownership**: every route authenticates the session via `getCurrentUser()` and
  verifies project ownership through `projects` RLS.
- **Registry**: the `project_runtimes` table (migration 96) is the owner-scoped read model.
  Provider ids (`railway_project_id`, `railway_service_id`, etc.) mirror the durable
  `project_deployments` row; they are written only by the trusted service after proof.
- **Manifest**: `mavly.runtime.json` is the versioned contract. It declares `framework`,
  `buildCommand`, `startCommand`, `healthCheckPath`, `port`, `cronJobs` and `webhooks`.
  The planner validates it against the profile (Next.js App Router, Vite static or Expo Web).
  Invalid manifests are refused without silent fallback.
- **Cron**: declared in the manifest, projected into `runtime_cron_jobs`. Manifest parsers
  reject shell commands, enforced timezones and safe endpoint-only paths. Execution is
  triggered by the caller or the hosting tick, with bounded retry and per-project limits.
- **Webhooks**: registered per-project with encrypted secrets (`runtime_webhooks`). Acceptance
  requires a generic HMAC-SHA256 signature (`t=<seconds>,v1=<hex>`) over the exact raw body.
  Replay protection via timestamp window; idempotency via caller-supplied event-id or body SHA-256.
- **Logs**: owner-readable summaries in `runtime_events`; size-bounded, redaction, configurable
  retention. No provider raw body/payload is stored.
- **Limits**: centralized config (`runtime_settings`): max cron jobs, max webhooks, max webhook
  attempts and event metadata bytes, all defaulting to small values that an operator can raise.

### B. Generated Application Runtime

The **one isolated Railway service per project** (existing customer-hosting pipeline, migrations 56/72/76).
- Generated Next.js server code (`app/api/**`) is served by that Railway service.
- **No generated code executes inside the Mavly control-plane process**.
- Runtime env and secrets are injected into the Railway service via variableCollectionUpsert.
- Health is the provider's own HTTPS probe + Railway deployment SUCCESS + DNS + certificate.
- Cron and webhook endpoints are HTTPS paths served by the generated app; they are invoked
  by the control plane after the owner re-verifies the project.
- The app never receives Supabase service-role, Railway API token, Mavly provider keys, or
  E2B credentials. Its DATABASE_URL goes through the managed data gateway (`/api/app/v1/apps/{id}/...`).

## 3. Provider abstraction

- **Production**: Railway customer hosting (the existing path: `publishRailwayProject`,
  `getRailwayDeploymentStatus`, `rollbackRailwayProject`, `unpublishRailwayProject`).
  The control plane adapts these operations (never invents a second provider).
- **E2B**: retained for development, preview and isolated build/test execution; it is **not**
  used for customer production runtime.
- **No second provider**: the architecture explicitly does not add a new deployment engine.

## 4. Database schema (migration 96, additive, non-destructive)

| Table | Key purpose |
|---|---|
| `project_runtimes` | Owner-visible registry; one row per project; provider ids mirrored from deployments; status is a projection |
| `runtime_environment_variables` | Project/env id, key (name), ciphertext, visibility (plain/secret) — ciphertext never readable by an owner |
| `runtime_events` | Bounded, owner-readable lifecycle/execution summaries |
| `runtime_cron_jobs` | Manifest-declared jobs; endpoint only, no shell command |
| `runtime_cron_executions` | Execution history per cron job |
| `runtime_webhooks` | Per-project ingress; secret ciphertext never returned in list |
| `runtime_webhook_deliveries` | Durable delivery records; SHA-256 body hash, status, attempt, idempotency key |
| `runtime_settings` | Single-row limits (max cron jobs, max webhooks, etc.) |

**RLS**: authenticated users SELECT only their own rows (via `user_id = auth.uid()` check in policies). Column-level grants hide the ciphertext. Every write goes through an owner-checked SECURITY DEFINER RPC from migration 96.

## 5. Control-plane routes

| Method | Endpoint | Purpose |
|---|---|---|
| GET | `/api/backend-runtime/{projectId}/status` | Runtime view (status, deployment URL, health, manifest) |
| GET | `/api/backend-runtime/{projectId}/config` | Runtime view + limits |
| GET | `/api/backend-runtime/{projectId}/env` | List variable names/visibility only |
| GET | `/api/backend-runtime/{projectId}/logs` | Paginated, severity-filtered event summaries |
| GET | `/api/backend-runtime/{projectId}/cron` | List declared jobs |
| GET | `/api/backend-runtime/{projectId}/cron/:id/executions` | Execution history |
| GET | `/api/backend-runtime/{projectId}/webhooks` | List registered webhooks |
| POST | `/api/backend-runtime/{projectId}/deploy` | Provision + Railway publish + sync env/cron |
| POST | `/api/backend-runtime/{projectId}/restart` | Redeploy the current Railway service |
| POST | `/api/backend-runtime/{projectId}/rollback` | Roll back to previous Railway deployment |
| POST | `/api/backend-runtime/{projectId}/env` | Add / update a runtime variable |
| POST | `/api/backend-runtime/{projectId}/cron` | Update cron declarations |
| POST | `/api/backend-runtime/{projectId}/cron/:id/run` | Manual cron execution |
| POST | `/api/backend-runtime/{projectId}/webhooks` | Register a webhook |
| PATCH | `/api/backend-runtime/{projectId}/cron/:id` | Enable/disable a cron job |
| DELETE | `/api/backend-runtime/{projectId}/env/:id` | Remove a runtime variable |
| DELETE | `/api/backend-runtime/{projectId}/webhooks/:id` | Remove a webhook |

**All routes** authenticate via `authorizeProjectRequest` then enforce scope via `projects` RLS.
Provider credentials and ciphertext are never returned to a browser.

## 6. Deployment workflow (delegated to existing hosting)

1. Session + project ownership verified
2. `resolveRuntimeManifest(files)` validates the `mavly.runtime.json` contract
3. `hasActiveGeneration(projectId)` refuses if generation is still running
4. `projectFiles(projectId)` reads the generated source
5. `railwayRuntimeProvider.publish(userId, projectId)` delegates to the existing `publishRailwayProject`
   (private GitHub repo + immutable commit + Railway service + Cloudflare hostname + durable reconciler)
6. Provider deployment status is projected into `project_runtimes.status` and `project_deployments.status`
7. `healthy` is reached only when the hosting reconciler's lifecycle phase is `ready` + URL is verified
8. Runtime env variables are synced via `upsert_runtime_env` + `injectRuntimeEnvironment` (up to Railway)
9. Cron declarations are persisted into `runtime_cron_jobs` (manifest parser rejects unsafe payloads)
10. Webhook registrations are persisted into `runtime_webhooks` (secret ciphertext written once, never read back)

## 7. Cron and webhook delivery

### Cron

- Manifest declares jobs with schedule, timezone, HTTPS endpoint and enabled flag.
- No shell command is ever accepted.
- Next-occurrence is computed purely (no in-process timer).
- Manual execution: caller calls `POST /api/backend-runtime/{id}/cron/:id/run`, which signs the
  request with a per-project `RUNTIME_CRON_SECRET` and POSTs to the declared endpoint.
- Automatic scheduling is not claimed unless a scheduler tick is deployed by an operator.

### Webhooks

- Registered per-project with an unguessable key and an encrypted secret.
- Acceptance requires: `x-mavly-signature: t=<seconds>,v1=<hex>` over the exact raw body.
- Replay protection: timestamp within the configured window (default 5 minutes).
- Idempotency: caller's `x-mavly-event-id` or body SHA-256, persisted before acknowledgement.
- Delivery: bounded retry loop (3 attempts, exponential backoff). 4xx refusals are not retried.
- Delivery history is owner-visible through `/api/backend-runtime/{id}/webhooks/:id/deliveries`.

## 8. Security boundaries

| Boundary | Enforcement |
|---|---|
| No generated code in Mavly process | Every route authenticates and delegates; no `eval`/`import`/run |
| Provider credentials never to browser | Server-only env vars; column grants hide ciphertext; RPCs re-check owner |
| Webhook secrets never returned | List returns key/endpoint/enabled only; ciphertext in metadata-only grants |
| No cross-project access | RLS on every table; every RPC re-checks `projects.user_id = auth.uid()` |
| Runtime env names reserved | `runtimeEnvKeyRejectionReason` blocks `MAVLY_`, `RAILWAY_`, `SUPABASE_`, etc. |
| Rate limiting | Route-level per-minute caps (e.g., 120 webhook deliveries per minute) |
| Manifest validation | Invalid/unsupported manifest refuses deployment without silent fallback |
| No arbitrary shell | Cron endpoints are safe /api/... paths; `setTimeout` and raw commands blocked in SQL |

## 9. What is deferred (explicit)

- A scheduler worker loop (durable tick) — this change adds declaration storage only.
- Workspace UI for runtime management (that would touch copied platform UI).
- Provider-native log streaming (Mavly persists summaries only).
- Multi-framework runtime beyond Next.js App Router (Vite static and Expo Web are profile-derived).
- Provider-specific rate limits beyond the documented Mavly defaults.
- Credit integration (Phase 11) — the runtime does not modify the credit system.
- Managed Neon provisioning — the runtime does not provision databases.
