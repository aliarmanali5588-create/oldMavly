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
| Customer PostgreSQL | **Railway PostgreSQL** (target; Neon is still wired) |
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
| Fixed build/start/health settings | Yes | `updateServiceInstance` |
| Attach `<project>.mavly.xyz` custom domain | Yes | `createCustomDomain` |
| Cloudflare routing CNAME + `_railway-verify` TXT | Yes | `src/lib/cloudflare/dns.ts` |
| Readiness requires deployment SUCCESS + every DNS record VALID + certificate ISSUED | Yes | `getCustomDomainStatus` |
| Rollback to the stored previous deployment | Yes | `rollbackDeployment` |
| Unpublish removes hostname + Mavly-owned DNS only | Yes | `service.ts` / `dns.ts` |
| Publish admission limit and per-owner authorization | Yes | `src/lib/hosting/publish-limits.ts`, RLS |
| **Per-service runtime env injection through the Railway API** | **No** | — |
| **Customer-supplied custom domain** | **No** | — |
| **Railway PostgreSQL provisioning** | **No** | — |
| **Customer worker service lifecycle** | **No** | — |
| **Automated backups/restore** | **No** | — |
| **Automatic provider cleanup on project deletion** | **No** (deliberate) | — |

The absent rows are not "in progress"; they are unimplemented. Nothing in the UI
may claim them.

## Service architecture per generated app

Do not create services that the application cannot use. Mavly's generated
projects are currently static or (Phase 5) Next.js App Router source; there is no
generated long-running worker runtime. The rule is therefore:

1. **Default:** one Railway project, one service, one replica. A static site or a
   single Next.js app does not need a separate API service.
2. **Only if the persisted source actually contains a separate server process**
   (its own start command and health route) may a second service be created.
   Never infer one from the prompt.
3. **Worker service:** only when the project includes a worker entrypoint and its
   own queue configuration. Mavly's `project_runs` queue is **not** a customer
   queue and must never be shared.
4. **Database:** one Railway PostgreSQL database per customer project, never
   shared, when the Railway provider lands.

Service names, hostnames and repository names are server-derived from the owned
project id (`src/lib/hosting/customer-hosting/naming.ts`); a browser supplies
none of them.

## Runtime configuration contract

Each customer service may receive **only** its own values:

| Variable | Source | Notes |
|---|---|---|
| `PORT` | Mavly, fixed | Provider-assigned port; the app must listen on it |
| `NODE_ENV` | Fixed `production` | |
| `DATABASE_URL` | That project's Railway PostgreSQL | Encrypted at rest in Mavly; never returned to a browser |
| `MAVLY_APP_ORIGIN` | Derived hostname | The customer app's own origin |
| Customer app secrets | `project_secrets` | Write-only, decrypted only for injection |
| Customer queue config | Per project | Only if the app has its own worker |

**Denylist, enforced in review:** `RAILWAY_API_TOKEN`, `RAILWAY_WORKSPACE_ID`,
`SUPABASE_SERVICE_ROLE_KEY`, `OPENROUTER_API_KEY`, `CLOUDFLARE_API_TOKEN`,
`CRON_SECRET`, `NEON_API_KEY`, any `MAVLY_*` control-plane flag, and any other
project's secret.

Injection is not implemented. Adding it requires: a Railway
`variableCollectionUpsert` call with a **service-scoped** token or the workspace
token, an allowlist enforced in code, a write-only path from encrypted storage,
and an audit record that stores variable **names** only. That work must not ship
without a live smoke test.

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
  → Railway cohort check (explicit ids; '*' refused)
  → GitHub App user token
  → ensure private repo + commit project_files → GitHub commit SHA
  → claim project_deployments (provider = railway)
  → create/reuse project + environment + service
  → fixed build/start/health settings
  → deploy the exact commit
  → attach custom domain + Cloudflare CNAME/TXT
  → row = building, url = null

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
6. Disjoint hosting cohorts per project id.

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
| 2 | Railway token + workspace verified (`verifyRailwayAccess`), cohort non-empty, one test project only |
| 3 | One end-to-end publish of a test project: private repo, exact SHA, DNS VALID, cert ISSUED, HTTPS reachable |
| 5 | Per-customer migration with the previous deployment kept live until acceptance |
| 6 | Retire a legacy path only after every project on it is migrated and its retention window elapsed |

## Not verified

No live Railway, Cloudflare or GitHub call was made from this repository, no
customer was migrated, and no generated app was built end-to-end. TypeScript,
lint, tests and build are human-run per `AGENTS.md` and were not executed while
producing this page.
