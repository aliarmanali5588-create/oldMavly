# Railway Customer Hosting & Domains — Architecture Audit

**Status:** Historical audit snapshot, superseded by the implementation status
below. The Railway hosting, automatic subdomain, custom-domain, durable lifecycle
and cleanup code described here has since been implemented in the repository;
live provider/DNS/certificate verification is still pending operator evidence.
**Date:** 2026-11-25 (audit); 2026-11-26 (implementation-status addendum)
**Scope:** Evaluate customer frontend hosting on Railway and customer custom
domains plus platform subdomains. No production SQL, DNS, provider resource or
credential was changed while producing or updating this document.

> This audit is evidence-based: every claim cites a file/line or a migration.
> Anything that could not be verified (production flags, live provider calls,
> applied migrations, logs) is explicitly marked **UNVERIFIED**. No production
> evidence was invented.
>
> Per `AGENTS.md`, no tests, typecheck, lint, build, dev server, or browser probe
> were run while producing this document, and none are claimed as passed.

---

## Implementation status addendum (current code)

The sections below remain useful as the original evidence trail, but the
following statements supersede any earlier "not implemented", "no lifecycle",
"no history", or "custom domains unsupported" claims:

- **Publish is Railway-only and globally eligible.** `MAVLY_RAILWAY_HOSTING_ENABLED`
  plus `RAILWAY_API_TOKEN` and `RAILWAY_WORKSPACE_ID` enables every owned project
  with a supported runtime. `MAVLY_RAILWAY_PROJECTS` is only an optional canary;
  empty/unset means all projects. Operator blockers are reported as
  `RAILWAY_HOSTING_DISABLED`, `RAILWAY_CONFIGURATION_ERROR` or
  `RAILWAY_PROJECT_RESTRICTED`, not a generic backend error.
- **One project gets one Railway project, environment and frontend service.**
  Names are server-derived, resources are adopted before create, and deployment
  uses the immutable GitHub commit SHA. Owner, plan/runtime readiness, provider
  configuration and per-owner concurrency remain separate gates.
- **A durable attempt lifecycle exists.** Migration 72 records every publish as
  an attempt with history, leases, retries, provider ids, DNS/certificate state
  and HTTPS health evidence. `ready` requires Railway `SUCCESS`, every routing
  record `VALID`, certificate `ISSUED` and Mavly's own HTTPS probe. Migration 76
  is a forward-only hardening after 75 that clears stale evidence on retry,
  derives every public URL from the owned project id, and makes the fenced
  attempt/mapping write atomic.
- **Automatic `project.mavly.xyz` and customer-owned domains are implemented.**
  The service attaches the hostname to the correct Railway service, writes only
  Mavly-owned Cloudflare records, shows exact customer CNAME/TXT instructions,
  stores per-domain state and verifies Railway DNS/certificate plus Mavly HTTPS
  before `ready`. A customer-owned zone is never written by Mavly.
- **Drain and cleanup exist.** Unpublish and project deletion enqueue a durable
  cleanup job that removes Railway domains/service/project and Mavly-owned DNS
  while preserving the GitHub repository and customer-owned DNS records.
- **The UI reads durable state.** The Publish dialog shows backend availability,
  durable phase, bounded progress, history and actionable errors; duplicate
  in-flight commits are refused and polling reads the authoritative status row.

**Still unverified:** migration 72/76 application, live Railway and Cloudflare
calls, certificate issuance, HTTPS probes, rollback, cleanup, custom-domain
ingress, and the production value of `MAVLY_RAILWAY_HOSTING_ENABLED`. No live
deployment or DNS mutation is claimed by this document.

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

**The Railway customer-hosting path is implemented and switch-gated, not
cohort-gated.** It:

1. creates a private GitHub repository and commits the project source;
2. creates one Railway project + environment + service per customer project;
3. deploys the exact commit SHA returned by GitHub;
4. attaches `<project>.mavly.xyz` as a Railway custom domain;
5. writes the Cloudflare CNAME and the Railway ownership TXT;
6. only reports the site live after Railway reports `SUCCESS` + DNS `VALID` +
   certificate `ISSUED` + a public HTTPS probe.

**The reason the UI says "No deployment provider is configured" was an obsolete
per-project cohort gate, not missing code.** `publishProject` used to return
`503 BACKEND_NOT_CONFIGURED` whenever a project was not in the
`MAVLY_RAILWAY_PROJECTS` cohort. Hosting is now enabled for every eligible owned
project by the explicit `MAVLY_RAILWAY_HOSTING_ENABLED` switch; the project list
is an optional canary restriction. Every other customer-hosting provider is
hard-retired.

**The architecture is already Option A** (one Railway project + one service + one
replica per Mavly project), with deterministic, server-derived names and
idempotent re-publish. Option B (shared hosting) is not just unimplemented — it
would require replacing the whole per-service build/domain/secret model and would
reintroduce shared failure domains the current design deliberately avoids.
**Recommendation: keep Option A.**

**Platform subdomains and customer-owned domains are both implemented.** The
automatic hostname is attached to the project's Railway service. Customer-owned
domains use migration 59's owner-scoped registry, an exact ownership TXT proof,
per-domain DNS/certificate rows and a project-specific service attachment; Mavly
shows the exact records but never writes the customer's zone. The opt-in
Cloudflare Worker remains out of the default path and still refuses
non-`mavly.xyz` hosts.

**Residual risks and pending evidence** (historical audit details below are
superseded where they claim missing implementation):

- migration 72/76 have not been applied and no live Railway/Cloudflare/certificate
  probe has been observed;
- Railway project adoption lists at most 100 projects, so a very large workspace
  needs provider-side verification of deterministic name uniqueness;
- a Railway status read or DNS/certificate outage is evidence, not authority:
  only the fenced worker write can promote an attempt to `ready`;
- the immutable GitHub commit is created before durable admission, so a capacity
  refusal can leave an unreferenced commit;
- the reconciliation lease is not renewed mid-tick; slow provider calls can lose
  the lease and correctly retry rather than fake success.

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
4. **Provider selection:** `publishProject` — Railway for an eligible owned project
   or any project with an existing Railway row; everything else is retired.
5. **Why "no deployment provider":** the obsolete cohort refusal returned
   `503 BACKEND_NOT_CONFIGURED`. It is replaced by precise codes:
   `RAILWAY_HOSTING_DISABLED`, `RAILWAY_CONFIGURATION_ERROR`, or
   `RAILWAY_PROJECT_RESTRICTED` (only when an operator canary excludes the
   project). The UI records the exact code and reports the actionable message
   instead of stopping on a generic permanent refusal.
   Secondary causes with their own codes: missing Cloudflare, missing GitHub App,
   or missing approval support.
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
| DNS validation | Ownership TXT is re-proved on verify/refresh, and Railway routing DNS/certificate/probe state is recorded per domain by migration 72 | `customer-domains.ts`, `72_customer_hosting_lifecycle.sql` |
| SSL/TLS | Per hostname in migration 72's domain state; the legacy project row remains a coarse projection and cannot promote a custom domain to `live` | `72_customer_hosting_lifecycle.sql`, `customer-domains.ts` |
| Domain-to-project mapping | Global unique hostname; a second project gets `23505 already assigned` | `59:149-163` |
| Ownership checks | Register/remove are owner-scoped in SQL; verify is secret-hash-only | `59:98-197, 276-303` |
| Duplicate domains | Rejected by PK | `59:17` |
| Removal/reassignment | Hard delete of row + route deactivation; Railway domain and customer DNS untouched; no cooldown | `59:276-303` |
| Apex vs `www` | Independent rows, no alias/redirect/canonicalization | no such columns |
| Subdomain collisions | Reserved labels + global hostname PK + `.mavly.xyz` suffix blocked | `59:24-29` |
| Unverified domain routing | Never resolves: resolver requires `verified` | `59:305-327` |
| Deleted/unavailable deployment | Trigger deactivates routes on unpublish/cancel/provider change | `59:52-73` |
| Certificate per custom domain | Represented per hostname in migration 72's domain state and projected by the workspace | `72_customer_hosting_lifecycle.sql`, `customer-domains.ts` |
| Routing for customer domains | Attached directly to the project's Railway service after ownership proof; Mavly shows exact customer-managed DNS records and proves HTTPS before `live`. The exact-host Worker is optional and off by default | `customer-domains.ts`, `reconciler.ts`, Worker README |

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
4. Railway terminates TLS for the hostname; readiness requires `dnsValid`,
   `certificateIssued`, plus a successful Mavly HTTPS probe.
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

### Customer-owned domains — implemented contract

The customer's zone is still not Mavly's zone, so Mavly never creates records
there. That is now a deliberate workflow rather than a blocker:

- the owner registers the hostname through `POST /api/customer-domains`, which
  stores only Mavly's `_mavly-verification` challenge and does not attach a
  Railway domain;
- after that TXT is resolved and compared by exact value, `verify` attaches the
  hostname to the project's own Railway service and Railway returns the exact
  CNAME target and `_railway-verify` token;
- partial provider facts fail closed with `DOMAIN_PROVIDER_INCOMPLETE` instead of
  inventing DNS instructions;
- Railway's DNS/certificate state is checked independently and re-proves the
  ownership TXT on every refresh before `live`;
- per-domain readiness rows store DNS and certificate state; the hostname becomes
  live only after a successful Mavly HTTPS probe.

The opt-in Cloudflare exact-host Worker remains deliberately out of the default
path and refuses non-`mavly.xyz` hosts; customer domains route directly to
Railway. Cloudflare-for-SaaS custom hostnames would mean Mavly owning the
customer's DNS and is not used.

### Unverified part

No real customer zone, Railway certificate, DNS propagation or HTTPS probe has
been exercised from this repository. The code's instructions and state machine
are implemented; live acceptance remains pending.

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

1. **Provider cleanup is durable but not live-verified.** Project deletion and
   unpublish now enqueue migration 72's cleanup outbox before provider teardown;
   the worker snapshots provider ids, removes Railway domains/service/project and
   Mavly-owned Cloudflare records, and never deletes the GitHub repository or the
   customer's DNS records. No live Railway/Cloudflare cleanup has been observed.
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
5. **Publish admission is durable.** Migration 72 enforces one in-flight attempt
   per project and two other concurrent attempts per owner in a fenceable,
   advisory-locked RPC; the in-memory limiter is only an early UI guard.
6. **Provider mutations have a durable ledger.** Migration 72 records
   provider-operation keys/ids and Cloudflare record ids in the DNS registry, so
   cleanup is no longer based on comment lookup. Live provider state is still
   reconciled by the worker.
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
  71 (worker), 72 (hosting lifecycle), 76 (hosting fencing hardening).

### Implemented after the audit snapshot

1. `hosting_deployment_attempts` and its RPCs provide durable attempt history,
   leases, retries, fenced writes and terminal outcomes for Railway.
2. Provider operations and Cloudflare record ids are persisted for cleanup.
3. `project_custom_domains` carries per-domain ownership and readiness evidence.
4. The worker tick advances attempts after the browser closes; polling only
   presents the authoritative row.
5. Missing migration 72/76 fails closed with `MIGRATION_REQUIRED` in the status
   and reconciler paths.

### Known limitations still worth tracking

- Railway project adoption scans at most 100 projects by exact name.
- Provider IDs are checkpointed by the owner RPC but checked against attempt
  timestamps and project ownership by the worker; a DB read compromise remains a
  residual risk for bearer-value RPC hashes in other subsystems.
- Railway's `*.up.railway.app` origin allowlist is intentional; a different public
  origin requires an explicit routing change.

---

## I. Cost & Scaling Risks

No Railway or Cloudflare pricing is stated in this repository, so **no cost
figure is asserted**. What is verifiable:

- **One Railway project + one service + `numReplicas: 1` per customer project**
  (`service.ts:418-461`) — an always-on service per project unless a
  provider-side sleep policy is configured; no sleep/scale-to-zero is set in
  code.
- **One build per immutable commit**, with same-commit reuse and a durable
  per-owner concurrency cap; the in-memory limiter is only an early guard.
- **One private GitHub repository per project** in the owner's account.
- **Control-plane call volume per publish:** project lookup/create, environments,
  service create, instance update, variable upsert+verify (opt-in), domain
  list/check/create/status, deploy — several GraphQL calls; a single transient
  5xx is retried once.
- **Resource governance is server-enforced but still operator-controlled**:
  durable per-owner concurrency, one project/service per Mavly project, and a
  cleanup outbox; there is no per-plan quota or automatic orphan reaper.
- **Status advance is worker-driven**; polling reads the durable attempt and only
  the fenced reconciler can write `ready`. A slow provider call loses its lease
  and retries instead of blocking a browser tab.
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

| # | Risk | Severity | Current status |
|---|---|---|---|
| 1 | Project deletion leaves Railway service + DNS + Worker route → stale site persists; slug reuse blocked | High | **Implemented** via migration 72 cleanup outbox; live cleanup unverified |
| 2 | Readiness only advances while a tab is open → deployments appear stuck | High | **Implemented** via worker-side fenced reconciler |
| 3 | No idempotency for Railway project creation → orphan project on DB failure | Medium-High | **Mitigated** by deterministic name adoption, provider ledger and immutable attempts; >100-project scan remains a residual |
| 4 | Customer-owned domains registered/verified but not routable | Medium | **Implemented** via per-project Railway service attachment, TXT proof and HTTPS probe; live ingress unverified |
| 5 | Only one DNS/cert state per project → cannot represent multiple domains | Medium | **Implemented** with per-domain rows in migration 72 |
| 6 | No Railway build logs/history | Medium | **Implemented** as durable attempt state/errors; provider build logs are not persisted verbatim |
| 7 | No schema marker for 56/59/60 → partial migration detected late | Medium | **Addressed** by hosting schema markers 72 and 76 |
| 8 | Verification RPC not owner-bound (route-dependent) | Medium | **Route still owner-checked**; database bearer-hash residual remains documented |
| 9 | No provider cleanup authorization/audit | Medium | **Implemented** with owner/worker fences and provider-operation ledger |
| 10 | Per-instance publish admission only | Low-Medium | **Implemented** with durable per-owner/per-project admission |
| 11 | Unverified hostnames never expire | Low | **Unchanged residual** in migration 59 registry |
| 12 | Railway hosting is cohort-only; UI reports no provider | Informational | **Fixed** by explicit global switch plus optional canary |

**Bottom line:** the lifecycle, cleanup, custom-domain and UI gaps identified by
the original audit have code implementations. What remains is live acceptance:
applying migrations 72 and 76, setting the operator switch, and observing real
Railway/Cloudflare/DNS/certificate/HTTPS behavior.

**No live deployment, DNS mutation, provider call or automated verification was
performed while updating this status.**
