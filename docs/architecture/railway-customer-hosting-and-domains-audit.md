# Railway Customer Hosting & Domains — Architecture Audit

**Status:** READ-ONLY AUDIT. Nothing in this document has been implemented.
**Date:** 2026-11-25
**Scope:** Evaluate and prepare for (1) customer frontend hosting on Railway and
(2) customer custom domains plus platform subdomains — without changing code,
migrations, providers, DNS, or environment configuration.

> This audit is evidence-based: every claim cites a file/line or a migration.
> Anything that could not be verified (production flags, live provider calls,
> applied migrations, logs) is explicitly marked **UNVERIFIED**. No production
> evidence was invented.
>
> Per `AGENTS.md`, no tests, typecheck, lint, build, dev server, or browser probe
> were run while producing this document, and none are claimed as passed.

---

## Table of contents

- [A. Executive Summary](#a-executive-summary)
- [B. Existing Architecture Findings](#b-existing-architecture-findings)
- [C. Customer Frontend Deployment Audit](#c-customer-frontend-deployment-audit)
- [D. Railway Hosting Architecture Comparison](#d-railway-hosting-architecture-comparison)
- [E. Custom Domain & Subdomain Audit](#e-custom-domain--subdomain-audit)
- [F. Cloudflare + Railway Integration Findings](#f-cloudflare--railway-integration-findings)
- [G. Security & Customer Isolation Audit](#g-security--customer-isolation-audit)
- [H. Database & Backend Readiness](#h-database--backend-readiness)
- [I. Cost & Scaling Risks](#i-cost--scaling-risks)
- [J. Recommended Target Architecture](#j-recommended-target-architecture)
- [K. Mermaid Architecture Diagram](#k-mermaid-architecture-diagram)
- [L. Ordered Implementation Roadmap](#l-ordered-implementation-roadmap)
- [M. Exact Files and Modules Likely to Change](#m-exact-files-and-modules-likely-to-change)
- [N. Unverified Items and Missing Evidence](#n-unverified-items-and-missing-evidence)
- [O. Final Risk Assessment](#o-final-risk-assessment)

---

## A. Executive Summary

**The Railway customer-hosting code exists and is far more complete than the UI
suggests.** There is a real, cohort-gated publish path that:

1. creates a private GitHub repository and commits the project source;
2. creates one Railway project + environment + service per customer project;
3. deploys the exact commit SHA returned by GitHub;
4. attaches `<project>.mavly.xyz` as a Railway custom domain;
5. writes the Cloudflare CNAME and the Railway ownership TXT;
6. only reports the site live after Railway reports `SUCCESS` + DNS `VALID` +
   certificate `ISSUED` + a public HTTPS probe.

**The reason the UI says "No deployment provider is configured" is configuration,
not missing code.** `publishProject` returns `503 BACKEND_NOT_CONFIGURED` whenever
a project is not in the `MAVLY_RAILWAY_PROJECTS` cohort (or
`MAVLY_RAILWAY_HOSTING_ENABLED` is off), because every other customer-hosting
provider is hard-retired. The workspace correctly treats that `code` as permanent
and stops polling.

**The architecture is already Option A** (one Railway project + one service + one
replica per Mavly project), with deterministic, server-derived names and
idempotent re-publish. Option B (shared hosting) is not just unimplemented — it
would require replacing the whole per-service build/domain/secret model and would
reintroduce shared failure domains the current design deliberately avoids.
**Recommendation: keep Option A.**

**Platform subdomains are implemented; customer-owned domains are not routable.**
Registration, TXT ownership proof, global uniqueness, and removal exist
(migration 59 + `POST /api/customer-domains`), but the Cloudflare Worker
deliberately rejects non-`mavly.xyz` hosts, Mavly cannot write into a customer's
DNS zone, and only one DNS/certificate state can be stored per project. The API
answers `awaiting_cloudflare_custom_hostname_ingress` truthfully.

**Biggest real gaps** (all detailed later):

- no provider cleanup when a project is deleted (orphan Railway services, stale
  DNS still serving, slug-reuse conflict);
- no server-side lifecycle advance for a deployment that finishes after the user
  closes the tab;
- no durable build history/logs for Railway;
- no idempotency key for `createProject` (a DB write failure after provider
  creation can orphan a Railway project);
- no schema marker for migrations 56/59/60, so a partial migration is detected
  only at query time.

---

## B. Existing Architecture Findings

| Concern | Verified in code | Notes |
|---|---|---|
| Platform | Vercel Next.js app, `src/proxy.ts` session/API gate | `src/proxy.ts:55-93, 190-222` |
| Generation worker | Railway-only, loopback ticks, private claim proof | `workers/supervisor.mjs`, `src/lib/generation/worker.ts`, migration 71 |
| Auth / queue / metadata | Supabase | `src/lib/supabase/*`, `projects`, `project_runs` |
| Customer DB | Neon via Mavly data API; Railway PostgreSQL code exists but gated | `src/lib/managed-backend/*`, `src/lib/hosting/railway/postgres.ts` |
| DNS | Cloudflare zone `mavly.xyz`, allowlisted token | `src/lib/cloudflare/config.ts`, `dns.ts` |
| Customer compute | Railway project/service per Mavly project | `src/lib/hosting/customer-hosting/service.ts` |
| AWS | retired; no runtime path | migration 71; `docs/ENVIRONMENT_VARIABLES.md` |
| Shared tenant hosting | retired and always disabled | `src/lib/hosting/config.ts:58-64` |
| Customer Vercel hosting | retired; all operations 410/503 | `src/lib/deployments/service.ts:104-106`, `fullstack.ts:499-505` |

### Documentation drift found (important for planning)

- `docs/migration/RAILWAY_CUSTOMER_HOSTING.md` says customer **worker lifecycle is
  "No"** and Railway **PostgreSQL provisioning is "No"**, while code now contains
  `deployCustomerWorker(...)` (`service.ts:629-688`) and a complete gated
  `railway/postgres.ts`. The docs are older than the code; this audit treats code
  as evidence.
- `docs/architecture/hosting-topology.md` says shared tenant hosting is
  "implemented, unchanged"; code returns `false` unconditionally
  (`src/lib/hosting/config.ts:58-64`).
- The same file says readiness does not perform an HTTPS probe; code does
  (`probeCustomerSite`, `service.ts:813-823`).

---

## C. Customer Frontend Deployment Audit

### C.1 Trace of "Publish"

| Step | Evidence |
|---|---|
| 1. User clicks Publish | `src/components/workspace/DeployControl.tsx:271` (`onDeploy`), mounted at `src/app/project/[projectId]/page.tsx:2029` |
| 2. Page handler | `page.tsx:1519-1591` `handleDeploy` → `vcaasApi.deployments.deploy` (`:1535`) |
| 3. Client catalog | `src/lib/vcaas.ts:591-602` → `POST …/deployments/deploy` |
| 4. Route | catch-all `src/app/api/vcaas/[...path]/route.ts`: auth → `classifyVcaasRequest` → `checkRequestIdentity` → `checkProjectAccess` → `handleMavlyVcaasRequest` |
| 5. Dispatch | `src/lib/mavly/api.ts:557-561` → `deployResponse` (`:1467-1488`) → `publishProject` |
| 6. Provider selection | `src/lib/deployments/service.ts:730-784` |
| 7. Railway implementation | `src/lib/hosting/customer-hosting/service.ts:199-698` |

### C.2 Answers to the numbered questions

1. **Clicking Publish** opens the dialog; the dialog's primary action calls
   `onDeploy`, which calls the page handler.
2. **Component:** `DeployControl` (desktop header + mobile header both open the
   same controlled dialog).
3. **Route:** the single `/api/vcaas/[...path]` catch-all; there is no
   `deployments` route directory.
4. **Provider selection:** `publishProject` — Railway for a project in the cohort
   or with an existing Railway row; everything else is retired.
5. **Why "no deployment provider":** `service.ts:778-784` returns
   `503 BACKEND_NOT_CONFIGURED` ("Customer publishing is Railway-only and this
   project is not in the configured Railway hosting cohort"). The UI records the
   exact code and stops (`page.tsx:166-173`, `:772-793`, `:1574-1582`).
   Secondary causes with their own codes: Railway config/cohort
   (`service.ts:203-217`), missing Cloudflare (`:332-349`), missing GitHub App
   (`:351-358`), missing approval support (`:769-775`).
6. **Vercel adapter:** retained source (`src/lib/vercel/*`, `fullstack.ts`) but
   every customer operation refuses before provider mutation.
7. **Railway adapter:** present and wired (`src/lib/hosting/railway/client.ts`,
   958 lines; `service.ts`).
8. **Where files live:** Supabase `public.project_files`, read with the caller's
   RLS client (`src/lib/mavly/store.ts:608-623`); the same rows are pushed to
   GitHub (`github/service.ts:480`).
9. **Transfer to Railway:** private GitHub repo `mavly-app-<20 hex>` inside the
   owner's account, one commit per publish, then `serviceInstanceDeployV2` with
   the returned SHA.
10. **Build/start/env:** server-selected profile (`profile.ts:252-399`) writes a
    Mavly-owned `Dockerfile` (and `mavly-static-server.mjs` for Vite/Expo).
    Railway command overrides are cleared (`service.ts:453-461`). Env is the
    fixed `NODE_ENV`/`PORT`/`MAVLY_APP_ORIGIN` plan, opt-in (`runtime-env.ts`,
    `runtime-env-sync.ts`). Only non-secret runtime env is injected; project
    secrets are save-time write-through (migration 60).
11. **Status/logs/errors:** one `project_deployments` row per project (PK) with
    `status`, `url`, `error_code`, `error_message`, `dns_status`,
    `certificate_status`, `source_commit_sha`. **No Railway build log is stored;
    there is no per-attempt history for Railway**
    (`project_deployment_attempts.provider` allows only `vercel`, migration 20).
12. **Retry/recovery:** no background job. Recovery is (a) user re-publish
    claiming a stale row (15-minute `STALE_CLAIM_MS`, optimistic `updated_at`
    lease — `deployments/store.ts:74-79, 125-217`), (b) status polling
    re-deriving provider truth, (c) unpublish lease release.
13. **Subsequent changes:** same repo, new commit, new deployment on the same
    service; previous id stored for rollback. No duplicate
    project/service/domain (see C.3).
14. **Ownership:** route-level session + scope + `projects` RLS;
    `publishRailwayProject` re-reads the project and compares `user_id` *before*
    any GitHub write (`service.ts:219-230`).

### C.3 Idempotency (verified)

Re-publish reuses persisted ids:

- `railway_project_id` (`service.ts:411-424`)
- environment (`:426-435`)
- service (`:437-446`)
- existing custom domain by listing service domains before creating (`:544-580`)
- repository by deterministic name (`github/service.ts:506-526`)

A second concurrent publish is refused with `409 CONFLICT`.

**Gap:** `createProject` itself has no idempotency key. If the provider call
succeeds but the follow-up DB write fails, the retry sees
`railway_project_id = null` and creates a **second** Railway project. The
repository is safe (deterministic name); the project is not.

---

## D. Railway Hosting Architecture Comparison

| Dimension | **A — one project/service per customer** (current) | **B — shared hosting infrastructure** |
|---|---|---|
| Isolation | Strong: separate service, env, image, domain, logs, rollback | Weak unless you build per-tenant process/container isolation yourself |
| Build isolation | Per-service build of one Dockerfile | Needs an internal build farm + artifact store + tenant routing |
| Failure isolation | One crash cannot affect another tenant | Shared runtime = shared blast radius |
| Resource use | More idle replicas (one per project) | Better density |
| Domains | Native Railway custom domain per service | Requires wildcard ingress + per-tenant host routing you own |
| Env/secrets | Native per service, never mixed | You must implement scoping and audit |
| Updates | Deploy the same service at a new commit | Rebuild/restart a shared process or swap artifacts |
| Ops complexity | Low per tenant, grows linearly | One system, much higher engineering complexity |
| Cost at scale | Linear in active projects | Cheaper per tenant, but you pay in platform engineering |
| Security review | Already modelled and documented | New multi-tenant attack surface (path traversal, process escape, cross-tenant host) |

**Recommendation: keep Option A.** It matches the existing data model
(`project_deployments` holds per-project Railway ids), the per-project GitHub
repo, the per-project secret sync, and the "Mavly never runs customer compute"
invariant. Option B would require a new build system, a new routing tier, and a
new isolation model — none of which exist.

Mitigate Option A's cost with sleeping/idle policy, an orphan reaper, and
per-plan quotas (Phase 7 in the roadmap).

---

## E. Custom Domain & Subdomain Audit

| Question | Finding | Evidence |
|---|---|---|
| Mavly subdomain strategy | `<project_id>.mavly.xyz`, server-derived from the immutable project id; reserved labels refused | `naming.ts:45-55`, `mavly-hostname.ts`, `reserved-hostnames.ts` |
| Custom-domain tables | `project_custom_domains` (hostname PK, project, token, status), `customer_host_routes` (hostname PK, project FK, Railway origin, active/inactive), `customer_host_route_settings` (secret hash) | `59_customer_host_routing.sql:10-50` |
| Ownership verification | `_mavly-verification.<hostname>` TXT = `mavly-verification=<token>`, checked via Cloudflare DoH | `app/api/customer-domains/route.ts:37-56, 152-174` |
| DNS validation | Only TXT ownership; no CNAME/A validation, no re-verification, no expiry | migration 59 (no such fields) |
| SSL/TLS | Per **project**: one `custom_domain_id`, `dns_target`, `dns_status`, `certificate_status` from Railway | `56:40-43`, `service.ts:738-751` |
| Domain-to-project mapping | Global unique hostname; a second project gets `23505 already assigned` | `59:149-163` |
| Ownership checks | Register/remove are owner-scoped in SQL; verify is secret-hash-only | `59:98-197, 276-303` |
| Duplicate domains | Rejected by PK | `59:17` |
| Removal/reassignment | Hard delete of row + route deactivation; Railway domain and customer DNS untouched; no cooldown | `59:276-303` |
| Apex vs `www` | Independent rows, no alias/redirect/canonicalization | no such columns |
| Subdomain collisions | Reserved labels + global hostname PK + `.mavly.xyz` suffix blocked | `59:24-29` |
| Unverified domain routing | Never resolves: resolver requires `verified` | `59:305-327` |
| Deleted/unavailable deployment | Trigger deactivates routes on unpublish/cancel/provider change | `59:52-73` |
| Certificate per custom domain | **Not representable** — one cert state per project row | `56:40-43` |
| Routing for customer domains | **Not implemented on purpose**; API returns `awaiting_cloudflare_custom_hostname_ingress` | `route.ts:227-234`, Worker README `:35-39` |

---

## F. Cloudflare + Railway Integration Findings

### Platform subdomain (implemented, not live-verified)

1. Railway `customDomainCreate` returns the routing target and a verification
   token (`service.ts:563-578`).
2. Cloudflare CNAME `<project>.mavly.xyz` → Railway target, comment
   `mavly-tenant`, **DNS-only unless** `MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED`
   (`dns.ts:233-292`).
3. Cloudflare TXT `_railway-verify.<hostname>` = `railway-verify=<token>`
   (`dns.ts:299-340`).
4. Railway terminates TLS for the hostname; readiness requires `dnsValid` and
   `certificateIssued`.
5. Optional exact-host Worker `<project>.mavly.xyz/*` — no wildcard — resolves
   the host through `resolve_customer_host_route`, builds the upstream URL from
   the DB-stored `*.up.railway.app` origin, sets `Host` to the validated tenant
   host, never follows cross-origin redirects
   (`infra/cloudflare/customer-router/worker.mjs`; README `:9-39`).

### Should Cloudflare remain DNS authority?

Yes. Cloudflare already owns `mavly.xyz`, the token is zone-scoped, and Railway's
custom-domain flow only needs a CNAME + TXT.

**Cloudflare Workers should stay out of the default path** (DNS-only direct to
Railway) because the Worker adds a Supabase dependency per request and another
failure domain; keep it opt-in for proxied/WAF scenarios. That matches the
current default.

### Customer-owned domains — why they cannot work yet

- The customer's zone is not Mavly's zone; Mavly's token cannot create records
  there (`docs/migration/RAILWAY_CUSTOMER_DOMAINS.md`, "DNS-write path").
- The Worker refuses non-`mavly.xyz` hosts, so proxying through Mavly's edge is
  not available.
- Only one Railway domain id and one certificate state are stored per project,
  so multiple custom hosts cannot be attached or reported.
- There is no CNAME/A/TXT validation for the customer's zone, no apex/flattening
  support, and no per-domain readiness evidence.

### Simplest reliable target

Customer-owned DNS points at Railway directly (CNAME for `www`, apex via their
provider's flattening/ALIAS), plus Railway's verification TXT; Railway issues the
certificate. Mavly's role is to attach the domain to the correct service, store
per-domain state, verify DNS + cert + a project marker, and never proxy a
customer-controlled origin.

Cloudflare-for-SaaS custom hostnames is the alternative only if Mavly must own
DNS; it adds cost and dependency and should not be the first step.

---

## G. Security & Customer Isolation Audit

### Existing protections (verified)

| Control | Evidence |
|---|---|
| Server-verified session | `resolveVcaasContext` + `getCurrentUser` |
| Project authorization | `projects` RLS on `(project_id, user_id)`, non-enumerating 403 |
| Publish ownership before provider/GitHub write | `service.ts:219-230` |
| Browser cannot name host/repo/service/ids | `naming.ts`, `cloudflare/dns.ts:88-101` |
| Railway token server-only; no customer injection | `railway/config.ts`, `runtime-env.ts` reserved list |
| GitHub token AES-256-GCM with AAD | `integrations/github/crypto.ts:21-36` |
| Private repository enforced | `github/service.ts:514-525` |
| DNS ownership/conflict rules | `dns.ts:233-292` (refuses re-pointing; refuses foreign records) |
| Route origin from DB, strict regex, no wildcard | migration 59 check; Worker README |
| Host canonicalization in Worker | `worker.mjs:195-207` |
| Health probe SSRF-safe | `site-health.ts` uses `publicUrlRejectionReason`, `redirect: "manual"` |
| Custom-domain ownership + global uniqueness + 10/domain cap | migration 59 |
| No cross-project env reads | `secret-sync.ts`, migration 60 metadata only |
| Per-owner publish admission (best-effort) | `publish-limits.ts` (6/5 min user, 60/5 min instance) |

### Missing or weak (existing, not fixed by this audit)

1. **No provider cleanup on project delete.** `DELETE …/projects/{id}` is
   reachable (`api.ts:510`); project deletion cascades
   `project_deployments`/`customer_host_domains`/routes, but the Railway service,
   Railway custom domain, Cloudflare CNAME/TXT and Worker route are **not**
   removed (documented deliberate). Result: the old site keeps serving, and DNS
   records Mavly owns now point at an untracked service.
2. **Slug reuse conflict.** `project_id` is a global PK with no tombstone
   (`02_create_projects.sql:24`). After deletion, a new user can reuse the slug;
   `upsertTenantCname` then refuses to re-point the leftover record
   (`dns.ts:250-256`), blocking the new owner while the stale site still answers.
   This is an availability/takeover-adjacent risk that needs an explicit decision.
3. **`mark_customer_custom_domain_verified` is not owner-bound in SQL** — it
   authorizes only by the RPC secret hash (`59:184-189`). The route performs the
   owner check, so the end-to-end path is safe today, but the database primitive
   is not the boundary.
4. **Secret hash is a bearer value in the database.** A DB read compromise
   exposes a value that `authenticated` can pass to the verification RPC (same
   class of residual risk already documented for Phase 6/14).
5. **No durable publish admission.** `deploymentOperationLimiter` is per-instance
   memory; a distributed abuser exceeds it.
6. **No audit trail of DNS/provider mutations** (only console logs). No record of
   the Cloudflare record ids Mavly created, so cleanup is by comment lookup.
7. **Unverified hostnames never expire** and reserve the global hostname forever.
8. **`resolve_customer_host_route` is executable by `anon`** (intended) and
   returns project id + Railway origin for any active host — acceptable for
   routing, but it discloses internal origins to anyone who knows a hostname.

### Cross-tenant check

One customer **cannot** currently:

- deploy another customer's project — every path re-checks ownership;
- read another customer's deployment credentials — none are stored per customer;
- attach another customer's domain — hostnames are globally unique and
  registration is owner-scoped;
- modify another customer's mapping — mutation RPCs are owner- or secret-gated;
- read another customer's environment variables — secret metadata is
  owner-selected, values never returned;
- access another customer's artifacts — artifact download is owner-checked.

The service-role key is absent from these flows.

---

## H. Database & Backend Readiness

### Present and sufficient for platform subdomains

- `project_deployments` (owner RLS; provider `railway`; ids, commit SHA, domain
  id, DNS/cert state; column-level UPDATE grants from 20 + 56).
- `project_custom_domains`, `customer_host_routes`,
  `customer_host_route_settings` (migration 59; owner SELECT on domains,
  everything else via SECURITY DEFINER).
- `project_railway_secret_sync` (migration 60, metadata only).
- Schema markers: 15 (shared), 20 (fullstack), 51 (AWS), 62 (customer infra),
  71 (worker).

### Missing for a full hosting product

1. **No Railway attempt/history table.** `project_deployment_attempts.provider`
   only allows `vercel` (`20:205`). Railway has one mutable row and one previous
   deployment id.
2. **No build/deploy log storage** and no log retrieval API.
3. **No idempotency/lease for provider creation** (project/service/domain), only
   for the DB row.
4. **No per-custom-domain DNS/certificate rows**, so 11+ hostnames cannot be
   represented accurately.
5. **No record of Mavly-created DNS record ids**, so unpublish/cleanup relies on
   comment lookup.
6. **No schema marker for 56/59/60.** A partially migrated environment surfaces
   `MIGRATION_REQUIRED` only through query errors.
7. **Domain registration requires an already-ready Railway deployment**
   (`59:129-137`), so a domain cannot be pre-registered before first publish.
8. **`railway_origin` must be `*.up.railway.app`** (`59:43`), so a
   non-`up.railway.app` public origin cannot be routed.
9. **`deployment_kind` has no railway value**; `lifecycle` stays NULL for Railway
   rows.

*(No schema is proposed here as a change; the roadmap names the shapes.)*

---

## I. Cost & Scaling Risks

No Railway or Cloudflare pricing is stated in this repository, so **no cost
figure is asserted**. What is verifiable:

- **One Railway project + one service + `numReplicas: 1` per customer project**
  (`service.ts:418-461`) — an always-on service per project unless a
  provider-side sleep policy is configured; no sleep/scale-to-zero is set in
  code.
- **One build per publish**, no coalescing, no queue, no concurrency cap beyond
  the per-instance admission window.
- **One private GitHub repository per project** in the owner's account.
- **Control-plane call volume per publish:** project lookup/create, environments,
  service create, instance update, variable upsert+verify (opt-in), domain
  list/check/create/status, deploy — several GraphQL calls; a single transient
  5xx is retried once.
- **No quotas, no orphan reaper, no per-plan entitlement** — resource growth is
  unbounded with adoption.
- **Status advance is client-poll driven**; a deployment that finishes after the
  tab closes stays `building` until someone reopens the project. This is an
  observability/recovery bottleneck, not just a UX one.
- **Idle cost risk** is the dominant one for Option A; **build-minute cost** is
  the dominant one for publish frequency.

Bottlenecks: Railway API rate limits, GitHub API limits during large pushes,
Cloudflare per-zone DNS write limits, and the Vercel function duration (a publish
performs GitHub + Railway + DNS synchronously; `maxDuration = 300` on the
catch-all).

---

## J. Recommended Target Architecture

1. **Mavly platform:** unchanged — Vercel (Next.js), Supabase (auth/DB/queue),
   Railway (generation worker only).
2. **Customer frontend hosting:** Railway, **one project + one service per Mavly
   project**, immutable commit-bound deployments, Mavly-owned Dockerfile profile
   (Next App Router / Vite / Expo Web only).
3. **Lifecycle:** GitHub commit → Railway deploy → domain attach → DNS →
   `SUCCESS`/`VALID`/`ISSUED` → HTTPS + marker probe → `ready`. Add a
   **server-side reconciler** (Railway worker or scheduled Vercel job) so
   readiness advances without an open tab, and a **terminal attempt record** per
   publish.
4. **Service architecture:** one service per app; a second service only for a
   declared worker (`mavly.worker.json`); customer queue never reuses
   `project_runs`.
5. **Custom domains:** attach per domain to the same service; store per-hostname
   DNS/cert/readiness; verify ownership by TXT, routing by CNAME/A with
   provider-aware apex handling; Railway terminates TLS. No Cloudflare Worker in
   the customer-domain path.
6. **Platform subdomains:** keep `<project>.mavly.xyz` derived from the immutable
   id; Cloudflare CNAME + Railway TXT; DNS-only by default; exact-host Worker
   only as an opt-in edge.
7. **Cloudflare responsibilities:** authoritative DNS for `mavly.xyz`; own
   Mavly-written records; optional exact-host routing. **Not** the DNS authority
   for customer zones.
8. **Railway responsibilities:** build, run, TLS for attached custom domains,
   deployment status, rollback.
9. **Supabase metadata:** `project_deployments` (current truth), a new Railway
   attempt/history table, per-domain table, DNS record registry, provider
   idempotency key, schema marker for 56/59/60.
10. **Isolation:** unchanged RLS + ownership checks; add provider-cleanup
    authorization and a reaper.
11. **Monitoring/recovery:** reconciler, bounded retries with backoff, orphan
    detector, per-owner quotas, sanitized structured events.

---

## K. Mermaid Architecture Diagram

```mermaid
flowchart TB
  subgraph P["Mavly platform — Vercel + Supabase"]
    UI["Workspace: Publish / Status / Unpublish"]
    API["/api/vcaas/[...path]\nauth → scope → ownership → RLS"]
    SVC["deployments/service.ts\npublishRailwayProject"]
    DB[("Supabase\nproject_deployments\nproject_custom_domains\ncustomer_host_routes")]
    GH["GitHub App\nprivate repo mavly-app-<hash>"]
  end
  subgraph CF["Cloudflare — DNS authority for mavly.xyz"]
    DNS["CNAME <project>.mavly.xyz → Railway target\nTXT _railway-verify.<host>"]
    WRK["Optional exact-host Worker\n<project>.mavly.xyz/* (no wildcard)"]
  end
  subgraph RW["Railway — customer compute (one per project)"]
    RP["Railway project mavly-<slug>"]
    RS["Service app-<hash> — 1 replica\nDockerfile: Next / Vite / Expo"]
    RD["Railway custom domain + TLS"]
  end
  subgraph DATA["Customer data"]
    DBX[("Managed Neon\nvia Mavly data API")]
  end
  UI --> API --> SVC
  SVC --> GH
  SVC <--> DB
  SVC -->|GraphQL control plane| RP
  RP --> RS
  RS --> RD
  SVC --> DNS
  RD --> DNS
  DNS -->|DNS-only (default)| RD
  DNS -->|proxied (opt-in)| WRK --> RD
  RS -. "/api/app/v1/apps/{id}/data" .-> DBX
```

---

## L. Ordered Implementation Roadmap

### Phase 1 — Railway deployment foundation (mostly exists; harden it)

- Add a durable Railway attempt record + schema marker for 56/59/60.
- Add idempotency for `createProject`/`createServiceFromRepository` (persist a
  server-derived key before the provider call; reconcile by name).
- Add a server-side reconciler for `building` rows.
- Files: `service.ts`, `railway/client.ts`, `deployments/store.ts`, new migration.
- Acceptance: two publishes of the same project never create a second
  project/service; a deployment finishing with no open tab reaches `ready`.

### Phase 2 — Customer deployment lifecycle

- Terminal attempts, sanitized error classes, bounded retry with backoff, no
  automatic destructive rollback.
- Files: `service.ts`, `deployments/store.ts`, `api.ts`, `DeployControl.tsx` /
  page copy.
- Acceptance: a failed build never loses the previous live deployment; history is
  readable.

### Phase 3 — Platform subdomain provisioning

- Keep derivation + DNS/TXT; add an explicit DNS-record registry for cleanup.
- Files: `cloudflare/dns.ts`, migration, `service.ts`.
- Acceptance: publish/unpublish/re-publish leaves exactly one CNAME + one TXT,
  all Mavly-owned.

### Phase 4 — Customer custom-domain connection

- Per-domain Railway attach + per-domain state table; `www` and apex handling;
  conflict checks.
- Files: a new service module under `customer-hosting/`, `railway/client.ts`
  (already has domain APIs), `app/api/customer-domains/route.ts`, migration.
- Acceptance: `example.com` and `www.example.com` attach to the same project,
  report independent DNS/cert state, and never route to another project.

### Phase 5 — DNS verification and SSL

- Add CNAME/A/TXT validation, re-verification, expiry, and a project-marker probe
  before `ready`.
- Acceptance: a domain is `ready` only with provider attach + DNS + cert +
  marker.

### Phase 6 — Security and ownership verification

- Make verification RPCs owner-bound; bind domain actions to the server-owned
  provider id; add DNS/provider audit.
- Files: migration 59 successor, `customer-domains/route.ts`,
  `customer-routing/store.ts`.
- Acceptance: an authenticated user cannot verify/attach a hostname they do not
  own, even with a leaked secret hash.

### Phase 7 — Monitoring, recovery, cost controls

- Reconciler job, orphan reaper, per-plan quotas, idle policy, structured events.
- Acceptance: no unbounded growth; every terminal state is observable without a
  client.

### Phase 8 — End-to-end acceptance

- Two isolated test users/projects; publish, domain, rollback, unpublish, delete.
- Acceptance: cross-tenant attempts fail; DNS/cert evidence is real; cleanup
  leaves no Mavly-owned record.

---

## M. Exact Files and Modules Likely to Change

### Backend / hosting

- `src/lib/hosting/customer-hosting/service.ts` (primary)
- `src/lib/hosting/customer-hosting/naming.ts`
- `src/lib/hosting/customer-hosting/profile.ts`
- `src/lib/hosting/customer-hosting/runtime-env.ts`
- `src/lib/hosting/customer-hosting/runtime-env-sync.ts`
- `src/lib/hosting/customer-hosting/secret-sync.ts`
- `src/lib/hosting/customer-hosting/site-health.ts`
- `src/lib/hosting/railway/client.ts`
- `src/lib/hosting/railway/config.ts`
- `src/lib/deployments/service.ts`
- `src/lib/deployments/store.ts`
- `src/lib/cloudflare/dns.ts`
- `src/lib/cloudflare/config.ts`
- `src/lib/customer-routing/config.ts`
- `src/lib/customer-routing/store.ts`
- `src/app/api/customer-domains/route.ts`
- `src/lib/mavly/api.ts`
- `src/lib/vcaas.ts`
- `src/lib/vcaas-scope.ts`

### Frontend

- `src/app/project/[projectId]/page.tsx`
- `src/components/workspace/DeployControl.tsx`
- `src/components/workspace/PublishedModal.tsx`
- `src/i18n/en.ts` (new domain copy)

### Database (proposed only)

- successor migration to 56: Railway attempt/history, idempotency key, schema
  marker
- successor to 59: per-domain DNS/cert state, owner-bound verification, DNS
  record registry, apex/`www` columns
- optional cleanup/audit table

### Infrastructure / docs

- `infra/cloudflare/customer-router/*` (only if custom-domain ingress is chosen)
- `docs/architecture/hosting-topology.md`
- `docs/migration/RAILWAY_CUSTOMER_HOSTING.md`
- `docs/migration/RAILWAY_CUSTOMER_DOMAINS.md`
- `docs/runbooks/customer-hosting.md`
- `docs/ENVIRONMENT_VARIABLES.md`

### Not to change

Generation pipeline, image generation, credits, auth, Mavly's own platform
hosting, Vercel configuration, and existing uncommitted workspace changes.

---

## N. Unverified Items and Missing Evidence

| Item | Status |
|---|---|
| Production `MAVLY_RAILWAY_HOSTING_ENABLED` / cohort values | **UNVERIFIED** — local `.env.local` has the keys with empty values; production Vercel env not accessible |
| Whether migrations 56, 59, 60 are applied in production | **UNVERIFIED** — no DB access (no service-role key locally) |
| Whether Railway/GitHub/Cloudflare credentials are valid live | **UNVERIFIED** — no provider call made |
| Any real Railway build, DNS mutation, certificate issuance | **UNVERIFIED** — repository documents no live acceptance |
| Railway pricing/plan limits | **UNVERIFIED** — external, not in repo |
| Production logs and deployment rows | **UNVERIFIED** — unavailable |
| Worker behavior (`deployCustomerWorker`) live | **UNVERIFIED** — code present, no run evidence |
| Docs vs code drift | Verified in code; docs need correction |

---

## O. Final Risk Assessment

| # | Risk | Severity | Status |
|---|---|---|---|
| 1 | Project deletion leaves Railway service + DNS + Worker route → stale site persists; slug reuse blocked | High | **Missing** |
| 2 | Readiness only advances while a tab is open → deployments appear stuck | High | **Missing** |
| 3 | No idempotency for Railway project creation → orphan project on DB failure | Medium-High | **Missing** |
| 4 | Customer-owned domains registered/verified but not routable | Medium (honest refusal) | **Partial** |
| 5 | Only one DNS/cert state per project → cannot represent multiple domains | Medium | **Missing** |
| 6 | No Railway build logs/history | Medium | **Missing** |
| 7 | No schema marker for 56/59/60 → partial migration detected late | Medium | **Missing** |
| 8 | Verification RPC not owner-bound (route-dependent) | Medium | **Existing weakness** |
| 9 | No provider cleanup authorization/audit | Medium | **Missing** |
| 10 | Per-instance publish admission only | Low-Medium | **Existing weakness** |
| 11 | Unverified hostnames never expire | Low | **Missing** |
| 12 | Railway hosting is cohort-only; UI reports no provider | Informational | **By design** |

**Bottom line:** Mavly's Railway customer-hosting foundation is real and
well-isolated per project. The work to make it a complete product is not a
rewrite — it is lifecycle durability (reconciler, attempts, idempotency),
cleanup/reuse safety, and the custom-domain ingress layer.

**No implementation was performed.** This audit must be reviewed and explicitly
approved before any change.
