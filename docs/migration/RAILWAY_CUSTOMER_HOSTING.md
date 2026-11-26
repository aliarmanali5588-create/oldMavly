# Railway customer hosting

**Status: partially implemented; not live-verified.** This page describes the
target customer-compute architecture and separates it from the parts that do not
exist yet. The authoritative implementation map is
`docs/architecture/hosting-topology.md`.

## Ownership

| Concern | Owner |
|---|---|
| Mavly frontend, dashboard, admin, platform APIs | **Vercel** |
| Customer frontend, backend/API, workers, scheduled jobs | **Railway** |
| Customer PostgreSQL | Railway PostgreSQL is the target; provisioning and data-plane support are not implemented; legacy managed databases remain Neon |
| Customer domains and DNS | **Cloudflare → Railway custom domain** |
| Mavly platform data, auth, queue | **Supabase** |
| Mavly generation worker execution | **Railway** |

Mavly's platform never runs customer compute, and no customer service receives a
Mavly platform credential.

## What is implemented today

| Capability | State | Where |
|---|---|---|
| Create Railway project/environment/service from the owner's private repo | Yes | `src/lib/hosting/customer-hosting/service.ts`, `src/lib/hosting/railway/client.ts` |
| Immutable deploy of an exact commit SHA | Yes | `deployServiceAtCommit` |
| Validated build/runtime profile generation | Partial; source profile and Dockerfile generated | `src/lib/hosting/customer-hosting/profile.ts` |
| Fixed build/start/health settings | Partial; Railway command-clearing behavior requires provider acceptance | `updateServiceInstance` |
| Attach `<project>.mavly.xyz` custom domain | Yes | `createCustomDomain` |
| Cloudflare routing CNAME + `_railway-verify` TXT | Yes | `src/lib/cloudflare/dns.ts` |
| Readiness requires deployment SUCCESS + every DNS record VALID + certificate ISSUED | Yes | `getCustomDomainStatus` |
| Rollback to the stored previous deployment | Yes | `rollbackDeployment` |
| Unpublish removes hostname + Mavly-owned DNS only | Yes | `service.ts` / `dns.ts` |
| Publish admission limit and per-owner authorization | Yes | `src/lib/hosting/publish-limits.ts`, RLS |
| **Mavly-owned runtime values** | **Opt-in** (`MAVLY_RAILWAY_RUNTIME_ENV_ENABLED`) | `runtime-env*.ts` |
| **Saved customer secrets** | **Write-through implemented; migration 60 required; not live-verified** | `customer-hosting/secret-sync.ts` |
| **Customer-supplied custom domain** | **No** | — |
| **Railway PostgreSQL provisioning** | **No** | — |
| **Customer worker service lifecycle** | **No** | — |
| **Automated backups/restore** | **No** | — |
| **Automatic provider cleanup on project deletion** | **No** (deliberate) | — |

The absent rows are not "in progress"; they are unimplemented. Nothing in the UI
may claim them.

## Validated runtime profiles

Before any GitHub repository write, the server inspects persisted source and
accepts only Next.js App Router, Vite, or Expo Web projects with their required
manifest and entry files. Mavly commits a generated Dockerfile using fixed
executable paths rather than customer `build`/`start` scripts and disables
package installation lifecycle scripts. Vite/Expo bundles use a Mavly-owned
static server with path/realpath containment, GET/HEAD-only handling, and SPA
fallback. Custom Docker/Railway configuration, workspaces, ambiguous profiles,
and conflicting reserved generated files fail before source publication.

This is not provider acceptance: command override clearing, Dockerfile selection,
build logs, runtime readiness, and Node image behavior must be confirmed on an
isolated Railway test project. The current status API still does not perform an
independent HTTP health probe.

## Service architecture per generated app

Do not create services that the application cannot use. Mavly's generated
projects are currently static or (Phase 5) Next.js App Router source; there is no
generated long-running worker runtime. The rule is therefore:

1. **Default:** one Railway project, one service, one replica. A static site or a
   single Next.js app does not need a separate API service.
   A validated Next.js App Router deployment runs its authored route handlers in
   that same Railway service. Vite and Expo Web profiles are static-only; their
   SPA fallback is not a backend and does not create an API service.
2. **Only if the persisted source actually contains a separate server process**
   (its own start command and health route) may a second service be created.
   This is a future capability: the current publisher rejects custom runtime
   commands and does not provision separate API services.
3. **Worker service:** only when the project includes a worker entrypoint and its
   own queue configuration. Mavly's `project_runs` queue is **not** a customer
   queue and must never be shared.
4. **Database:** one Railway PostgreSQL database per customer project, never
   shared, when the Railway provider lands. Today the publisher does not create
   PostgreSQL or inject a `DATABASE_URL`; existing Neon-backed projects remain
   on the legacy Mavly data gateway until a separately reviewed migration exists.

Service names, hostnames and repository names are server-derived from the owned
project id (`src/lib/hosting/customer-hosting/naming.ts`); a browser supplies
none of them.

## Runtime configuration contract

Each customer service may receive **only** its own values:

| Variable | Source | Notes |
|---|---|---|
| `PORT` | Mavly, fixed | Provider-assigned port; the app must listen on it |
| `NODE_ENV` | Fixed `production` | |
| `DATABASE_URL` | Not currently provisioned | Railway PostgreSQL provisioning and safe delivery are not implemented |
| `MAVLY_APP_ORIGIN` | Derived hostname | The customer app's own origin |
| Customer app secrets | `project_secrets` | Write-only; plaintext reaches Railway only in the authenticated save request |
| Customer queue config | Per project | Only if the app has its own worker |

**Denylist, enforced in review:** `RAILWAY_API_TOKEN`, `RAILWAY_WORKSPACE_ID`,
`SUPABASE_SERVICE_ROLE_KEY`, `OPENROUTER_API_KEY`, `CLOUDFLARE_API_TOKEN`,
`CRON_SECRET`, `NEON_API_KEY`, any `MAVLY_*` control-plane flag, and any other
project's secret.

Saved production/both project secrets are pushed to the owned Railway service
only during the authenticated save request; values are never read back. Rename
and deletion attempt provider revocation. Migration 60 stores metadata only
(name, environment, sync status, a keyed fingerprint, and a bounded error code); deployment is
blocked while a saved production secret is not marked synced. Secrets saved
before a Railway service exists must be re-saved afterward. The sync path
compares the provider's current value in memory and returns only a mismatch
classification; secret values are never returned or logged. Development secrets
are not sent to production. This path is not live-verified and does not provide
Railway PostgreSQL `DATABASE_URL`, because database provisioning is not
implemented.

## Customer worker lifecycle (target design, unimplemented)

When a generated app has a worker, its lifecycle must be:

provisioning → configuration → start → health probe → queue processing → bounded
retry → failure reporting → graceful shutdown on `SIGTERM` → redeploy on a new
commit → recovery after restart.

Tenant isolation requirements:

- one worker process per customer project; no shared worker pool;
- the worker's queue credentials are that project's own;
- a job payload never identifies another customer;
- restart/redeploy must not duplicate a job (idempotency key + at-least-once
  consumer semantics);
- health and logs are per service, with no cross-project read access.

## Publish sequence (implemented)

```text
POST …/deployments/deploy
  → session + ownership (RLS)
  → global Railway switch + optional canary restriction ('*' refused)
  → GitHub App user token
  → validate persisted source profile before creating a repository
  → ensure private repo + commit project_files + generated Dockerfile → GitHub SHA
  → claim project_deployments (provider = railway)
  → create/reuse project + environment + service
  → clear generic command overrides; set health/restart policy
  → verify every saved production secret is synced (if any)
  → durable migration-72 attempt admission (unique per commit)
   → deploy the exact commit and checkpoint its provider id
  → attach custom domain + Cloudflare CNAME/TXT
  → row = building, url = null; worker reconciles to ready

GET …/deployments/status
  → SUCCESS + all DNS VALID + cert ISSUED → ready + https URL
  → otherwise → building (provider state recorded, no URL)
  → FAILED/CRASHED/REMOVED → error (no fabricated success)
```

Unpublish removes the Railway custom domain and the two Mavly-owned Cloudflare
records; it never deletes the repository, source or the customer's database.

## External prerequisites Mavly cannot satisfy

1. Railway GitHub App installed on the repository **owner**, with the repositories
   Mavly creates selected.
2. GitHub App permission `Administration: Read and write` for private repository
   creation.
3. Cloudflare zone allowlisted and `CLOUDFLARE_ZONE_ID` set to that zone.
4. Railway plan supports the required custom domains and replicas.
5. Wildcard DNS must not shadow a per-project CNAME.
6. If a canary is used at all, keep its explicit project ids disjoint from other
   hosting cohorts; unsetting it allows every eligible owned project.

A missing prerequisite is reported with its own code; it is never a deployment.

## Tenant isolation and security

- The Railway token lives only in Mavly's Vercel server environment.
- Ownership is proved through `public.projects` RLS before any provider call.
- Hostnames are derived from the immutable owned project id; reserved labels are
  refused (`src/lib/reserved-hostnames.ts`).
- The custom domain is attached only after `customDomainAvailable` agrees it is
  not already attached elsewhere.
- Provider metadata is read back from the provider, not trusted from the request.
- Secrets are AES-256-GCM ciphertext at rest and are never logged.

## Rollout gates

| Gate | Requirement |
|---|---|
| 2 | Railway token + workspace verified (`verifyRailwayAccess`); global switch on and either no canary or one test project id |
| 3 | One end-to-end publish of a test project: private repo, exact SHA, DNS VALID, cert ISSUED, HTTPS reachable |
| 5 | Per-customer migration with the previous deployment kept live until acceptance |
| 6 | Retire a legacy path only after every project on it is migrated and its retention window elapsed |

## Not verified

No live Railway, Cloudflare or GitHub call was made from this repository, no
customer was migrated, and no generated app was built end-to-end. TypeScript,
lint, tests and build are human-run per `AGENTS.md` and were not executed while
producing this page.

## Human-run verification

```bash
node --import ./tests/register.mjs --test tests/customer-railway-profile.test.ts
node --import ./tests/register.mjs --test tests/railway-secret-sync-migration.test.ts
node --import ./tests/register.mjs --test tests/railway-client.test.ts
npx tsc --noEmit
npm run lint
npm run build
```

Run provider acceptance only in a staging Railway workspace and a
non-production Cloudflare zone. Use a disposable project id in the optional canary (or leave it unset in an
isolated environment) and never modify production DNS for the test. Verify that Railway clears the existing
command overrides, selects the committed Dockerfile, serves the expected build,
and that a removed/rotated project secret is not present at runtime. Exercise
each profile separately: a Next.js route handler must return its expected
response from the Railway service, while Vite/Expo must serve a deep-link
refresh and static assets without claiming API support. Apply migration 60 only
to the test database before testing secret sync. Do not use a customer database
or production project as a test target.
