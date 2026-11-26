# Hosting topology

**Status: implemented in code, not live-verified.** This file separates what is
wired, what an operator must configure outside the repository, and what has never
been exercised. Nothing here is a claim that a real customer deployment has run.

## The split

```text
MAVLY PLATFORM                          CUSTOMER APPLICATION
────────────────                        ────────────────────
Vercel                                  Railway
  marketing, auth, dashboard,             customer frontend / API service
  workspace, builder, preview,            customer workers / scheduled jobs
  admin, pricing, platform APIs           customer runtime and builds
  generation admission (queue write)      Mavly generation worker EXECUTION
Supabase                                Neon
  auth, RLS, projects/files/runs,           managed customer databases,
  credits, payments, queue, migrations      accessed only through Mavly's
                                            authenticated data gateway
Cloudflare
  mavly.xyz DNS, tenant CNAME,
  Railway ownership TXT
```

⚠️ **Generation execution is Railway-only.** `workers/supervisor.mjs` is the
sole execution entrypoint: the Railway worker service builds this app, binds it
to `127.0.0.1` and calls the authenticated tick route over loopback. The former
Railway→Vercel remote dispatcher has been removed; `MAVLY_WORKER_MODE` accepts
only `runtime`, and the tick/provider routes refuse every Vercel process. See
`docs/migration/GENERATION_WORKER_MIGRATION.md`.

Mavly's platform never runs customer code. Customer services never receive a
Mavly platform secret.

## What is wired

| Area | State | Where |
|---|---|---|
| Publish / republish / status / unpublish UI | Wired to the real handlers | `src/app/project/[projectId]/page.tsx`, `DeployControl.tsx` |
| Publish / status / unpublish API | Provider-neutral dispatch; truthful `503 BACKEND_NOT_CONFIGURED` when nothing is configured | `src/lib/mavly/api.ts`, `src/lib/deployments/service.ts` |
| Railway customer publish | **Wired, not live-verified** when `MAVLY_RAILWAY_HOSTING_ENABLED` is on and the optional `MAVLY_RAILWAY_PROJECTS` canary does not exclude the project | `src/lib/hosting/customer-hosting/service.ts` |
| Customer source profiles | **Implemented in source; provider behavior unverified** — Next App Router, Vite, Expo Web; generated Dockerfile/static server; rejects ambiguous or custom build configurations | `src/lib/hosting/customer-hosting/profile.ts` |
| Private deployment source repository | **Wired** — `mavly-app-<hash>` created private in the owner's GitHub account, every publish a normal commit | `src/lib/integrations/github/service.ts` |
| Immutable deployment | **Wired** — Railway deploys the exact commit SHA returned by GitHub | `deployServiceAtCommit` |
| Cloudflare hostname | **Wired** — Railway-returned CNAME + `_railway-verify` TXT; DNS-only by default. Opt-in exact-host Worker route uses migration 59's trusted mapping | `src/lib/cloudflare/`, `infra/cloudflare/customer-router/` |
| Readiness | **Wired, not live-verified** — Railway deployment `SUCCESS`, all DNS records `VALID`, certificate `ISSUED`, and a bounded HTTPS check of the derived project hostname | `getRailwayDeploymentStatus`, `site-health.ts` |
| Managed data API preflight | **Wired, not live-verified** — data-API source requires a ready backend, verified schema/connection, and matching gateway origin; cross-project API references are refused | `managed-backend-readiness.ts` |
| Customer runtime variables | **Implemented, opt-in** (`MAVLY_RAILWAY_RUNTIME_ENV_ENABLED`) — injects and verifies `NODE_ENV`/`PORT`/`MAVLY_APP_ORIGIN` | `src/lib/hosting/customer-hosting/runtime-env*.ts` |
| Customer secret write-through | **Implemented in source, requires migration 60; not live-verified** — owner save request pushes to the current Railway service, stores metadata only, blocks deploy on unsynced production secrets | `src/lib/hosting/customer-hosting/secret-sync.ts`, `supabase/migrations/60_railway_secret_sync.sql` |
| Railway PostgreSQL provisioning | **Separate opt-in infrastructure capability; not used by the standard customer publisher** | `src/lib/hosting/railway/postgres.ts` |
| Customer worker services | **Not implemented** — no generated-app worker contract exists | `docs/migration/RAILWAY_CUSTOMER_WORKERS.md` |
| Customer-owned custom domains | Registration and TXT ownership verification implemented; **routing not implemented** until Cloudflare custom-hostname ingress is configured and an origin-preserving design is verified | `src/app/api/customer-domains/route.ts`, `docs/migration/RAILWAY_CUSTOMER_DOMAINS.md` |
| Rollback | **Wired** — `POST …/deployments/rollback` uses the stored previous deployment id | `rollbackRailwayProject` |
| Shared tenant hosting | Implemented, cohort-gated, unchanged | `src/lib/hosting/`, migrations 14/15 |
| Vercel static / Phase 5 full-stack | Preserved, off by default | `src/lib/deployments/`, `src/lib/vercel/` |
| Platform generation and hosting workers | **Railway-only** (app on loopback + bounded supervisor with independent generation/hosting schedulers); identity `railway-generation-worker`; no Vercel/AWS/Render dispatch target. The Railway IDs are presence/format assertions, not provider attestation; the database proof is the authority. | `workers/supervisor.mjs`, `workers/generation-poller.mjs`, `workers/hosting-poller.mjs`, `workers/schema-check-proxy.mjs`, `workers/Dockerfile`, `railway.generation-worker.json`, `src/app/api/internal/generation-worker/tick/route.ts`, `src/app/api/internal/hosting-reconciler/tick/route.ts` |
| Zero AWS / zero Render | Removed from runtime, deployment config and dependencies | — |

## The Railway publish sequence

```text
POST …/deployments/deploy
  → auth + ownership (RLS)
  → global Railway switch + optional canary restriction ('*' refused)
  → GitHub App token
  → ensure private repo  (create once, then commit on top of main)
  → push project_files as ONE commit  → GitHub returns commit sha
  → claim project_deployments row (provider = railway)
  → create Railway project + environment + service (repo, branch main)
  → validate source and add the Mavly-owned Dockerfile/runtime helper
  → clear generic build/start overrides and set health/restart policy
  → verify every saved production secret has a synced metadata row
  → durable migration-72 attempt admission (unique per commit)
  → serviceInstanceDeployV2(commitSha) and checkpoint its deployment id
  → customDomainAvailable + customDomainCreate
  → Cloudflare CNAME → Railway routing target
  → Cloudflare TXT  → railway-verify=<token>
  → row = building, url = null; worker reconciles the durable attempt
```

`GET …/deployments/status` then advances the row:

```text
Railway deployment SUCCESS + dnsRecords all VALID + certificate ISSUED
  + bounded HTTPS response from the derived project hostname
  → ready, url = https://<project>.mavly.xyz
anything else
  → building (provider state recorded, still no url)
Railway FAILED / CRASHED / REMOVED
  → error (no fabricated success)
```

Unpublish deletes the Railway custom domain and the two Cloudflare records, then
marks the mapping unpublished. It never deletes the private repository, the
Railway service or the customer's source.

## External prerequisites Mavly cannot satisfy itself

1. **Railway GitHub App installed on the repository owner.** Railway can only
   build a private repository its GitHub App can read. Until it is installed (and
   the repository is selected in the installation scope), Railway rejects the
   source. Mavly reports that failure; it cannot install the app.
2. **GitHub App permission `Administration: Read and write`.** A user-to-server
   token without it cannot create the private repository. The publish path fails
   with `GITHUB_REPOSITORY_PERMISSION`.
3. **Cloudflare zone ownership.** `CLOUDFLARE_ZONE_ID` must be the zone for
   `MAVLY_PUBLIC_DOMAIN` and must be listed in `MAVLY_CLOUDFLARE_ALLOWED_ZONES`.
4. **Railway plan limits.** Custom domains per service and private-registry
   features depend on the Railway plan.
5. **Wildcard DNS.** `*.mavly.xyz` must not shadow the per-project CNAME; a
   specific CNAME takes precedence at Cloudflare.
6. **Disjoint legacy cohorts.** If the optional `MAVLY_RAILWAY_PROJECTS` canary is
   set, a project id must not appear in both it and `MAVLY_SHARED_HOSTING_PROJECTS`
   (or the Phase 5 cohort). Railway is checked first, so an overlap routes to
   Railway; the other configuration is then dead for that project. The retired
   lists no longer serve anything, but keep them disjoint during cleanup.
7. **Edge routing is separately opt-in.** Migration 59, the route-proof hash,
   the Worker script and a Cloudflare token with `Workers Routes:Edit` are
   required before enabling `MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED`. The
   application adds exact per-project Worker routes only. Do not create a
   wildcard route while shared/legacy hosts remain on the existing Mavly
   tenant runtime.

## Known limitations (never presented as working)

- **Runtime configuration injection is partial and opt-in.** `NODE_ENV`, `PORT`
  and `MAVLY_APP_ORIGIN` can be injected and verified when
  `MAVLY_RAILWAY_RUNTIME_ENV_ENABLED` is on. Customer project secrets are
  write-through from their authenticated save requests and are not read back.
  The standard publisher never injects `DATABASE_URL` and refuses source that
  requires direct database credentials. Data-backed applications must use the
  existing Mavly data gateway and cannot publish until the project's managed
  database, schema and gateway are verified ready. The HTTPS probe proves
  public app reachability only; it does not prove a generated API or database
  operation works.
- **Secret write-through is not live-verified.** Apply migration 60, re-save
  secrets after the Railway service exists, and verify rotation/removal in a
  disposable Railway project before enabling it for customers.
- **No automatic provider cleanup on project deletion.** Deleting a Mavly project
  does not delete its Railway project, its Railway service or its GitHub
  repository. That is deliberate (no destructive provider call from a request),
  and it is an operator task.
- **No backup/restore.** Repository history is the source backup; the Railway
  service and the Neon database have no Mavly-managed backup or restore.
- **Custom customer domains are not routable yet.** The owner API stores a
  unique domain and verifies a DNS TXT challenge, but returns
  `awaiting_cloudflare_custom_hostname_ingress`. The Worker refuses non-Mavly
  hostnames. No Cloudflare for SaaS target or customer-zone setup is assumed.

## Customer database lifecycle: what exists

⚠️ Customer database access for this deployment flow uses the managed Neon
backend and Mavly's data gateway. Railway customer services never receive a
Neon connection URI or direct database URL. The publisher checks the backend's
ready state, schema/connection evidence, and stored gateway origin before it
creates or updates a Railway deployment.

- Provisioning is idempotent and reconciled by the server-derived project name;
  an ambiguous create is not blindly retried.
- The connection URI is AES-256-GCM ciphertext bound to `(user, project, registry)`
  and is never selectable by an authenticated user.
- Application schema changes are additive only; the compiler contains no
  `drop`, `truncate`, retype or delete.
- `cleanup_pending` and project deletion never delete the Neon resource.

Not implemented: automatic provider deletion, backup/restore, credential
rotation, password reset and quota enforcement. Those are operator tasks and are
not claimed anywhere in the UI.

## Resource governance

- One Railway project and one service per customer project; `numReplicas: 1`.
- The Railway token is a workspace-scoped control-plane credential, server-only.
- The deployment cohort is an explicit list; `*` is rejected by the parser.
- Publish attempts share the existing per-owner admission window.
- Railway resource limits are readable through `serviceInstanceLimits` for an
  admin view; no limit is silently raised by Mavly.

## Environment ownership

`docs/ENVIRONMENT_VARIABLES.md` is the authority. In particular:

- `RAILWAY_API_TOKEN`, `CLOUDFLARE_API_TOKEN`, `GITHUB_APP_CLIENT_SECRET` are
  **Vercel-side** server secrets.
- A customer Railway service receives only its own non-secret runtime
  configuration. Mavly does not currently inject `DATABASE_URL` through the
  Railway API; generated apps use Mavly's data gateway.
- `SUPABASE_SERVICE_ROLE_KEY` lives on Vercel only (server runtime and bounded worker tick).

## Rollback and recovery

- **Publish path:** `POST …/deployments/rollback` rolls Railway back to the stored
  previous deployment id. Unpublish removes the hostname only.
- **Worker:** the Railway dispatcher is the only configured trigger. Stopping
  it stops new claims; the queue, leases and checkpoints are unchanged, so it
  resumes when restarted.
- **AWS/Render retirement:** migration-51 columns and historical rows remain
  readable. No cloud resource was deleted by this change.

## Acceptance gaps

- No live Railway, Cloudflare or GitHub request has been made from this repository.
- No generated application has been built or deployed end-to-end.
- Neither the Railway worker container nor a production tick has been invoked.

## Durable lifecycle, reconciliation and domains (migrations 72 and 76)

```
Publish ──► GitHub commit (immutable SHA)
        ──► hosting_deployment_attempts (owner-checked begin, per commit)
        ──► Railway project/environment/service (deterministic names;
            existing resource adopted before create)
        ──► Railway deploy of that SHA
        ──► Cloudflare CNAME + Railway TXT (Mavly-owned records)
        ──► Railway custom domain
        ──► deferred: worker reconcile tick
                Railway SUCCESS → DNS VALID → certificate ISSUED → HTTPS probe
                → project_deployments.status = ready
```

- **One authoritative lifecycle vocabulary** lives in
  `src/lib/hosting/customer-hosting/lifecycle.ts` and is shared by the publish
  path, the status read, the reconciler and the workspace (`phase`).
- **The browser is not the engine.** `runHostingReconcilerOnce` claims at most
  two attempts under a lease and advances them from provider facts. Closing the
tab cannot strand a deployment.
- **Provider creation is idempotent by deterministic identity.** A Railway project
  is looked up by `mavly-<slug>` before create; a service is looked up by
  `app-<hash>` before create and reconnected to the exact repository/branch.
  `hosting_provider_operations` records the server-derived operation key.
- **Per-hostname state.** `project_custom_domains` stores the Railway domain id,
  routing target, required records, DNS/certificate state and readiness.
  `live` requires proven ownership + provider DNS + certificate + HTTPS probe.
- **Cleanup is durable.** `hosting_cleanup_jobs` outlives the project row and
  snapshots the provider ids. Unpublish preserves the service; deletion removes
  the Railway service/project but never the customer's GitHub repository or DNS
  zone.
- **Isolation is unchanged.** Owner RPCs re-check `projects (project_id, user_id)`;
  worker RPCs are `service_role` only and lease-fenced; no provider credential is
  stored or returned. Migration 76 additionally derives every attempt hostname and
  public URL from the owned project id, clears stale evidence on retry, and makes
  the fenced attempt/mapping write atomic.
- **Known ordering residual:** the immutable GitHub commit is produced before
  `begin_hosting_attempt`, because admission is keyed by that exact SHA. A
  capacity or concurrency refusal can leave an append-only commit that was never
  deployed; it is not reported live and no attempt row is created. Closing this
  gap requires a separate durable reservation RPC and is not claimed here.

### What is still unverified

- Migrations 72 and 76 have not been applied to any database by this change.
- No Railway project/service/domain, Cloudflare record, certificate or customer
  domain has been created or verified live.
- The hosting worker loop has not been executed; only static inspection exists.
- `npm test`, `npx tsc --noEmit`, `npm run lint` and `npm run build` are human-run
  per `AGENTS.md`; they were not executed while producing this change.

## Manual acceptance checklist

1. Apply migrations through `56_customer_railway_hosting.sql`.
2. Install the Railway GitHub App on the account that owns customer repositories
   and grant it the repositories Mavly creates.
3. Deploy the Railway worker service with `MAVLY_WORKER_MODE=runtime`,
   `MAVLY_GENERATION_WORKER_EXECUTION=runtime`, a ≥32-character `CRON_SECRET`,
   the Supabase service-role key and `OPENROUTER_API_KEY`. Confirm `/health` is
   healthy and the logs show `generation_worker.next_ready` and
   `generation_worker.tick_finished`. Do not configure a remote origin; no
   Vercel/AWS/Render fallback is available.
4. Connect a test owner's GitHub account with repository-creation permission.
5. Leave `MAVLY_RAILWAY_PROJECTS` unset (or, if a canary restriction is active,
   add only the disposable id), set the Railway and Cloudflare variables, and publish.
6. Confirm the repository is **private**, the commit SHA matches the row, Railway
   builds that SHA, and the hostname resolves only after TXT + CNAME.
7. Roll back and confirm Railway's previous deployment becomes current.
8. Unpublish and confirm the hostname stops resolving while the repository and
   Railway service still exist.
