# Mavly Generated Backend Runtime — Operations Guide

**Date**: 2026-11-30  
**Intended audience**: Mavly operators and platform engineers.  
**Scope**: control-plane operations only. Generated code runs in the project's isolated Railway service.

## 1. Prerequisites (operator environment)

| Variable | Value | Required? |
|---|---|---|
| `MAVLY_BACKEND_RUNTIME_ENABLED` | `true` | Yes — every control-plane route fails with 503 if unset |
| `MAVLY_RAILWAY_HOSTING_ENABLED` | `true` | Yes — Railway customer hosting must be enabled |
| `RAILWAY_API_TOKEN` | Railway PAT with workspace+project+service scope | Yes |
| `RAILWAY_WORKSPACE_ID` | The Railway workspace containing the project services | Yes |
| `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` | 32 random bytes, base64-encoded | Yes — for env var and webhook secret encryption |
| `MAVLY_INTEGRATION_ENCRYPTION_KEY` | Existing integration key (unchanged) | No, but must exist if integration features are used |
| `NEXT_PUBLIC_SUPABASE_URL` / `NEXT_PUBLIC_SUPABASE_ANON_KEY` | For session-authenticated routes | Yes |
| `SUPABASE_SERVICE_ROLE_KEY` | For trusted server-side RPCs | Needed only by the migration-96 service-role wrappers |

## 2. Migration 96 deployment steps

1. **Apply the migration** (human only, via Supabase admin or `supabase db apply`):
   ```bash
   supabase db apply --file supabase/migrations/96_generated_backend_runtime.sql
   ```
   This creates all tables, column-level RLS policies, SECURITY DEFINER RPCs and the schema marker function.

2. **Verify the schema marker**:
   ```sql
   SELECT public.backend_runtime_schema_version();
   -- should return 96
   ```

3. **Confirm RLS is active** on all new tables. The migration creates policies keyed to `auth.uid()` and the `projects.user_id` boundary.

4. **Restart the Next.js server** so the `createSupabaseBackendRuntimeClient()` factory picks up the new service-role key namespace.

5. **Confirm the service-role RPCs are callable** from the trusted server path (not from a browser). The `backend_runtime_schema_version()` function must return 96 before any control-plane route will respond.

## 3. Runtime feature flag

Every control-plane route first checks `runtimeFeatureState()`:

- If `MAVLY_BACKEND_RUNTIME_ENABLED` is not `true` → 503 with `"The generated backend runtime is disabled."`
- If the flag is set, normal operation proceeds.

The flag is server-only; it must never appear as `NEXT_PUBLIC_*`.

## 4. Enabling on an existing project

For each existing project that should get a runtime:

1. **Generate the source** (if not already done): `generateApp` creates `project_files` and a generation run.
2. **Ensure the project has a supported profile** (Next.js App Router is the only profile with full manifest support today).
3. **Create the runtime manifest** (`mavly.runtime.json`) in the project root:
   ```json
   {
     "schemaVersion": 1,
     "framework": "next-app-router",
     "runtime": "nodejs",
     "runtimeVersion": "22",
     "healthCheckPath": "/api/health",
     "port": 3000,
     "cronJobs": [
       { "id": "daily-report", "schedule": "0 9 * * *", "timezone": "Asia/Kolkata", "endpoint": "/api/internal/cron/daily-report", "enabled": true }
     ],
     "webhooks": [{ "id": "payment-events", "path": "/api/webhooks/payment", "enabled": true }]
   }
   ```
4. **Deploy**:
   ```http
   POST /api/backend-runtime/{projectId}/deploy
   ```
   - Body: `{ }` (empty; the route reads the manifest from the project files)
   - Response: 200/202 with runtime view, deployment URL, health status, and any warnings.
   - The route internally:
     - Validates the manifest
     - Calls `publishRailwayProject` (private GitHub repo + immutable commit + Railway service)
     - Syncs environment variables (planned → Railway service variables)
     - Persists cron declarations into `runtime_cron_jobs`
     - Reports `healthy` when the reconciler phase is `ready` + URL verified

5. **Post-deploy verification**:
   ```http
   GET /api/backend-runtime/{projectId}/status
   ```
   Returns the runtime view with status `healthy` (if the reconciler reports ready), the deployment URL, and the manifest summary.

## 4. Managing environment variables

| Action | Route | Notes |
|---|---|---|
| List variable names/visibility | `GET /api/backend-runtime/{projectId}/env` | Returns key + visibility only (plain/secret). Ciphertext never returned. |
| Add/update a variable | `POST /api/backend-runtime/{projectId}/env` | Body: `{ key, value, visibility }`. Value is encrypted at rest; re-sync required for Railway injection. |
| Remove a variable | `DELETE /api/backend-runtime/{projectId}/env/:id` | Deletes the Mavly row; the Railway variable must be cleaned up manually or via the sync path. |
| Sync all variables to Railway | The `upsertRuntimeEnvironmentValue` route also attempts `injectRuntimeEnvironment` (compare planned vs. provider values). If any value does not match after upsert, the route reports the gap as a warning but does not block. |

**Reserved names**: `MAVLY_`, `RAILWAY_`, `SUPABASE_`, `VERCEL_`, `NEON_`, `E2B_`, `CLOUDFLARE_`, `TOTALUM_` are always rejected at the route layer with 422.

## 5. Managing cron jobs

| Action | Route | Notes |
|---|---|---|
| List declared jobs | `GET /api/backend-runtime/{projectId}/cron` | Returns job_key, schedule, timezone, endpoint, enabled flag. |
| Enable/disable a job | `PATCH /api/backend-runtime/{projectId}/cron/:id` | Body: `{ enabled: boolean }`. Updates both Mavly row and owner-visible state. |
| Run a job manually | `POST /api/backend-runtime/{projectId}/cron/:id/run` | Signs the request with the project's `RUNTIME_CRON_SECRET` and POSTs to the declared endpoint. The app must verify the same signature. |
| View execution history | `GET /api/backend-runtime/{projectId}/cron/:id/executions` | Bounded page (default 50); shows scheduled_for, started_at, completed_at, status, attempt, response_code, error_summary. |

**Limit**: per project max `max_cron_jobs_per_project` (default 20, configured in `runtime_settings`). Adding a job beyond the limit returns 422.

## 6. Managing webhooks

| Action | Route | Notes |
|---|---|---|
| Register a webhook | `POST /api/backend-runtime/{projectId}/webhooks` | Body: `{ endpoint }`. Response shows the webhook key and, **once**, the plaintext secret. The secret is encrypted after this single reveal. |
| Remove a webhook | `DELETE /api/backend-runtime/{projectId}/webhooks/:id` | Deletes the Mavly row; delivery history is also removed. |
| Accept an inbound webhook (operator/integration) | `POST /api/runtime-ingress/{webhookKey}` | Body: raw event. Requires `x-mavly-signature: t=<seconds>,v1=<hex>`. Persists a durable delivery row, then delivers to the project's runtime (bounded retry). Returns 202 with `{ accepted: true, duplicate: false }`. |
| View delivery history | `GET /api/backend-runtime/{projectId}/webhooks/:id/deliveries` | Paginated; shows received_at, status, attempt, response_code, error_summary. |

**Signature scheme**: `x-mavly-signature: t=<unix-seconds>,v1=<hex HMAC-SHA256>` over the exact raw request body.  
**Replay window**: default 300 seconds (configurable via `RUNTIME_INGRESS_RATE_WINDOW_MS` — actually that's the rate-limit window; the timestamp tolerance is 5 minutes hardcoded in `verifyWebhookSignature`).  
**Idempotency**: caller's `x-mavly-event-id` if present, otherwise `sha256:<hex of raw body>`. Duplicate events are acknowledged without a second delivery.

## 7. Runtime lifecycle events

| Event type | When it is recorded |
|---|---|
| `deploy_requested` | When `POST /deploy` is received |
| `deploy_started` | When Railway accepts the deployment (phase `deploying`) |
| `deploy_succeeded` | When the reconciler phase becomes `ready` and URL is verified |
| `deploy_failed` | When Railway reports a terminal failure, or health probe fails, or env sync fails |
| `health_check` | Emitted during the reconciler tick; carries provider phase + health result |
| `cron_run` | When a manual cron execution completes |
| `webhook_received` | When a webhook is accepted for durable delivery |
| `webhook_delivered` | When delivery to the runtime succeeds |
| `webhook_failed` | When delivery fails after max retries |
| `config_changed` | When an env var or cron/webhook declaration is added/updated/removed |
| `lifecycle` | For restart, rollback, stop (informational) |

All events are owner-visible via `GET /api/backend-runtime/{projectId}/logs?severity=info|warning|error` and are size-bounded (metadata ≤ 4096 bytes, messages ≤ 500 bytes). No secret values or raw payload bodies are ever stored.

## 7. Rollback procedures

### Roll back to a previous Railway deployment

1. `POST /api/backend-runtime/{projectId}/rollback`
   - The route calls `rollbackRailwayProject(projectId)`, which reads `railway_previous_deployment_id` from the deployment row and performs a durable rollback (migration 76 stale-evidence clearing).
   - The control plane then updates `project_runtimes` to point at the new current deployment and the old one becomes `previous`.
   - Response includes the new runtime view.

### Remove a runtime entirely (project deletion path)

The runtime does **not** have a separate destroy endpoint. Instead:

1. Delete the project through the normal Mavly project deletion flow.
2. This enqueues a durable cleanup job (migration 76) that:
   - Snapshots provider ids from the Railway service
   - Removes the Railway service/project
   - Removes Mavly-owned Cloudflare CNAME/TXT records
   - Deletes the `project_runtimes` row and all derived rows (`runtime_environment_variables`, `runtime_cron_jobs`, `runtime_webhooks`, `runtime_events`, etc.)
3. The GitHub private repository and its source commit are **preserved** (not deleted).

## 8. Common operator tasks

| Task | Command / Route |
|---|---|
| Check runtime health | `GET /api/backend-runtime/{projectId}/status` |
| List all runtimes for a user | `GET /api/backend-runtime/{projectId}/config` (then inspect `projectId` across projects) |
| Add a runtime variable | `POST /api/backend-runtime/{projectId}/env` |
| Remove a runtime variable | `DELETE /api/backend-runtime/{projectId}/env/:id` |
| Enable a cron job | `PATCH /api/backend-runtime/{projectId}/cron/:id` with `{ enabled: true }` |
| Disable a cron job | `PATCH /api/backend-runtime/{projectId}/cron/:id` with `{ enabled: false }` |
| Register a webhook | `POST /api/backend-runtime/{projectId}/webhooks` |
| Remove a webhook | `DELETE /api/backend-runtime/{projectId}/webhooks/:id` |
| View runtime logs | `GET /api/backend-runtime/{projectId}/logs` |
| Sync env to Railway (manual) | The `upsertRuntimeEnvironmentValue` route attempts `injectRuntimeEnvironment`; if gaps appear, they are reported as warnings. |
| Apply migration 96 | `supabase db apply --file supabase/migrations/96_generated_backend_runtime.sql` |
| Verify schema marker | `SELECT public.backend_runtime_schema_version();` should return `96`. |

## 9. What to monitor

| Metric | Alert threshold | Source |
|---|---|---|
| `project_runtimes.status` stuck at `deploying` > 10 min | Investigate Railway reconciler logs; check DNS/certificate provider state. | `project_runtimes` + reconciler |
| `runtime_events` severity `error` count rising | Check for repeated deploy_failed / health_check_failed. | `runtime_events` |
| Webhook delivery failures | > 3 consecutive failures for one webhook → investigate endpoint URL and secret. | `runtime_webhook_deliveries` |
| Cron jobs beyond limit | `max_cron_jobs_per_project` exceeded → purge or raise the limit in `runtime_settings`. | `runtime_cron_jobs` count + `runtime_settings` |
| Rate-limit 429 responses | > 120 webhook deliveries per minute from one IP → throttle or inspect. | Route-level rate limiter |

## 10. What to do if something goes wrong

| Symptom | Likely cause | First step |
|---|---|---|
| `503 RUNTIME_DISABLED` | `MAVLY_BACKEND_RUNTIME_ENABLED` not set | Set it and restart the server |
| `503 MIGRATION_REQUIRED` | Migration 96 not applied | Apply migration 96, restart |
| `404 RUNTIME_NOT_FOUND` | Project has no runtime yet | Deploy first via `POST /deploy` |
| `409 RUNTIME_NOT_DEPLOYED` | Runtime exists but has no Railway service | Deploy first, or check provider status |
| `422 RUNTIME_ENV_KEY_INVALID` | Variable name is not uppercase+underscores, or is reserved | Choose a different name (not `MAVLY_`, `RAILWAY_`, etc.) |
| `422 RUNTIME_CRON_LIMIT` | Project has reached max cron jobs | Reduce cron jobs or raise the limit in `runtime_settings` |
| `401 RUNTIME_WEBHOOK_SIGNATURE_INVALID` | Bad signature header on webhook ingress | Check `x-mavly-signature: t=<ts>,v1=<hex>` over exact raw body |
| `502 RUNTIME_PROVIDER_ERROR` | Railway did not accept the deployment / env sync | Check Railway status, token, workspace; reconciler logs |
| `500 MIGRATION_INTERNAL` | Database RPC error | Check RPC signatures; ensure service-role client has correct key |
