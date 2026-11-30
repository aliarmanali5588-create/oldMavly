# HOSTED_FRONTEND_AUDIT.md

**Phase 0 — repository audit of Mavly's hosted-frontend and customer-deployment surface.**
Date: 2026-11-30. Read-only: no deployment records, domains, provider resources or
migrations were altered to produce this document.

> **Headline.** Mavly already has a working, fenced, production-shaped Railway customer
> hosting pipeline. It is substantially more complete than the brief assumes. The real
> gaps are narrow and specific: **provider log retrieval**, **preview/staging
> environments**, **deployment cancel/stop/redeploy as distinct owner actions**, and
> **a provider abstraction that is explicit about capabilities**. Everything else on the
> Definition of Done either already exists or is a UI/API projection over existing state.

---

## 1. What already exists

### 1.1 Control plane vs customer hosting (already correct)

Mavly's own application runs on Vercel (`vercel.json`, `src/lib/vercel/*`). Customer
generated applications run on Railway. There is no path by which Mavly's control-plane
server executes customer frontend code. `src/lib/hosting/customer-hosting/service.ts`
states this as an invariant in its header and the code holds it: the only customer
compute is a Railway service built from a private GitHub repository.

### 1.2 Railway publishing (already implemented, fenced, durable)

`src/lib/hosting/customer-hosting/service.ts` (1,536 lines) exports:

| Export | Behaviour |
| --- | --- |
| `publishRailwayProject` | Full publish: source snapshot → private GitHub repo → immutable commit → Railway project/environment/service → deploy at commit → Cloudflare hostname → durable attempt |
| `getRailwayDeploymentStatus` | **Projection only.** Never promotes provider facts into `ready`; only the worker's fenced write can |
| `unpublishRailwayProject` | Takes the public hostname down; keeps the repository and source |
| `rollbackRailwayProject` | Rollback to the stored previous deployment, as a durable attempt |
| `prepareRailwayProjectDeletion` | Cleanup admission before project deletion |

Key properties already enforced:

- **Immutable source binding.** Every deployment is bound to a GitHub commit SHA and
  Railway is asked to deploy that exact SHA (`serviceInstanceDeployV2` with `commitSha`).
  A later push cannot retroactively change what a recorded deployment means.
- **Idempotency by provider identity.** Railway project/service creation is not naturally
  idempotent, so a deterministic name is looked up *before* creating and an existing
  resource is adopted. A retry after a database write failure cannot create a second
  project or service.
- **Durable attempt lifecycle.** `hosting_deployment_attempts` (migration 72) records one
  row per `(project, immutable commit)`. The Railway worker reconciles it even when the
  user closes the tab. The HTTP request returns `deploying` and never claims the build
  finished.
- **Fenced worker writes.** Only a leased, claim-held, service-role RPC advances an
  attempt. Migration 76 adds stale-evidence clearing and a hostname derived server-side.
- **Provider-operation ledger.** `hosting_provider_operations` (migration 72) records a
  `pending` row *before* a provider create, so a retry can reconcile instead of
  duplicating.

### 1.3 Railway API client (already implemented)

`src/lib/hosting/railway/client.ts` (985 lines) wraps Railway's public GraphQL API at
`https://backboard.railway.com/graphql/v2` with a fixed origin, 15s abort timeout, at most
one retry for rate-limited/5xx, and GraphQL errors treated as non-transient.

Implemented operations: `listProjects`, `findProjectByName`, `createProject`,
`listProjectEnvironments`, `listProjectServices`, `createServiceFromRepository`,
`connectServiceToRepository`, `updateServiceInstance`, `deployServiceAtCommit`,
`getDeployment`, `getServiceInstanceLimits`, `verifyRailwayAccess`,
`listServiceVariableNames`, `verifyServiceVariables`, `upsertServiceVariables`,
`deleteServiceVariable`, `createServiceFromImage`, `deleteService`,
`deployServiceInstance`, `listServiceDeployments`, `listServiceDomains`,
`createCustomDomain`, `getCustomDomainStatus`, `checkCustomDomainAvailable`,
`deleteCustomDomain`, `rollbackDeployment`, `deleteServiceDomain`, `createVolume`,
`listVolumes`, `deleteVolume`, `createEnvironment`, `createTcpProxy`, `deleteTcpProxy`,
`deleteProject`.

### 1.4 Domains, DNS, SSL (already implemented)

- **Cloudflare** (`src/lib/cloudflare/dns.ts`, 375 lines): `upsertTenantCname`,
  `upsertTenantVerificationTxt`, `deleteTenantRecords`, `deleteTenantCname`,
  `upsertTenantWorkerRoute`, `deleteTenantWorkerRoute`, `findTenantRecord`. Bounded,
  fixed-origin, never destructive to unrelated records.
- **Domain lifecycle** (`src/lib/hosting/customer-hosting/customer-domains.ts`, 855 lines):
  `attachCustomerDomain`, `verifyCustomerDomain`, `refreshCustomerDomain`,
  `removeCustomerDomain`, `listCustomerDomainViews`, `primaryCustomerDomainWire`.
- **Ownership proof** (`dns-verify.ts`): TXT ownership record, `verifyOwnershipTxt`,
  `routingEvidence`. Ownership is proven by TXT, not by CNAME resolution alone.
- **Hostname validation** (`hostnames.ts`): `normalizeCustomerHostname`,
  `wwwAliasOf`, `customerDomainInstructions`, `CUSTOMER_DOMAINS_PER_PROJECT = 5`.
- **SSL status** comes from Railway's `customDomain.status.certificateStatus`; `ISSUED` is
  the only value treated as issued. `dnsValid` requires *every* routing record `VALID`.
- **DB schema**: `project_custom_domains` (migration 59, hostname PK, ownership token,
  status), plus migration 72 columns `railway_domain_id`, `dns_target`, `routing_records`,
  `dns_status`, `certificate_status`, `readiness`, `failure_code`, `last_checked_at`.
  `hosting_dns_records` records each Mavly-owned DNS record for safe cleanup.

### 1.5 Health monitoring (already implemented, correctly strict)

`src/lib/hosting/customer-hosting/site-health.ts` probes the project's own
`<project-id>.mavly.xyz` over HTTPS with an 8s timeout, a 2s DNS pre-check, private-range
rejection (`publicUrlRejectionReason`), `redirect: "manual"`, and never reads the body. A
redirect outside the app's own origin is a failure. `evaluateHostingLifecycle` requires
**all four** facts for `ready`: provider `SUCCESS`, DNS valid, certificate `ISSUED`, and a
passing HTTPS probe. A build-only success is never live.

### 1.6 Deployment state machine (already implemented)

`src/lib/hosting/customer-hosting/lifecycle.ts` defines 17 lifecycle states with an
explicit transition table (`canTransition`), monotonic progress values, terminal/in-flight
predicates, failure classification (`classifyHostingFailure`), bounded retry backoff
(`hostingRetryDelaySeconds`, `HOSTING_MAX_RETRIES = 6`), a 1-hour attempt deadline, and
message sanitisation.

### 1.7 Environment variables and secrets (already implemented)

- `src/lib/project-secrets/*`: AES-GCM encryption with a server-only key, metadata-only
  reads, `SECRET_ENVIRONMENTS = ["development", "production", "both"]`.
- `src/lib/hosting/deployment-env.ts`: refuses `NEXT_PUBLIC_*`, `MAVLY_*`, `VERCEL_*` and
  named platform credentials; only `production`/`both` reach production.
- `src/lib/hosting/customer-hosting/runtime-env-sync.ts`: **provider boolean is not
  proof** — it re-reads every variable from Railway and requires an exact match.
- `src/lib/hosting/secret-sync.ts` (350 lines) and migration 60: HMAC-fingerprinted sync
  state, no plaintext or ciphertext in the sync table.

### 1.8 Backend runtime control plane (implemented, migration 96 NOT applied)

`src/lib/backend-runtime/` (11 modules, ~2,900 lines) plus
`supabase/migrations/96_generated_backend_runtime.sql` (985 lines). It is explicitly **not
a second deployment engine**: `railway-provider.ts` delegates `publish`/`status`/`rollback`
to the existing customer-hosting service. It adds `project_runtimes` (a mirror of provider
ids), runtime env metadata, runtime events, cron declarations/executions, webhooks and
deliveries.

**Migration 96 is not applied.** `runtimeSchemaReady()` gates every runtime service call
and the routes fail closed with `MIGRATION_REQUIRED`. This audit does not assume it is
applied, and no code added here depends on it.

### 1.9 Existing API surface

`src/lib/mavly/api.ts` routes project-scoped deployment actions through the `/api/vcaas`
catch-all, after session + ownership checks:

| Method | Path | Handler |
| --- | --- | --- |
| POST | `…/deployments/deploy` | `deployResponse` → `publishProject` → `publishRailwayProject` |
| POST | `…/deployments/unpublish` | `unpublishResponse` |
| GET | `…/deployments/status` | `deploymentStatusResponse` → `getRailwayDeploymentStatus` |
| POST | `…/deployments/rollback` | `rollbackResponse` → `rollbackRailwayProject` |
| POST | `…/deployments/disable` | `disableResponse` → `unpublishRailwayProject` |
| GET | `…/deployments/history` | `deploymentHistoryResponse` (**full-stack only today**) |
| GET | `…/deployments/snapshots` | `deployableSnapshotsResponse` |
| GET/PUT/DELETE | `…/domain` | domain list / attach / remove |

Separately, `/api/backend-runtime/{projectId}/{action}` serves the runtime control plane
(`status`, `config`, `env`, `logs`, `cron`, `webhooks`, deploy/restart/rollback).

### 1.10 Existing UI

`src/components/workspace/DeployControl.tsx` (749 lines) is the publish dialog: live
address with copy/open, what publishing does, cost (1 credit), custom-domain row, and an
"unfinished domain" reminder. Supporting components: `PublishedModal.tsx`,
`v2/ProjectDomainPanel.tsx` (666 lines), `v2/DeployErrorCard.tsx`, `DomainProgress.tsx`,
`DomainModal.tsx`, `DomainConnectGuide.tsx`, `SecretsModal.tsx`.

Status wire shape (`DeploymentStatus` in `src/lib/vcaas-types.ts`) already carries
`status`, `phase`, `progress`, `liveUrl`, `previousLiveUrl`, `canRollback`,
`canUnpublish`, `history[]`, `domains[]`, `availability`, `errorDetails`.

### 1.11 Tests

Existing hosting/deployment tests: `customer-hosting-lifecycle`, `customer-hosting-readiness`,
`customer-railway-profile`, `deployment-host`, `deployments-unpublish`, `fullstack-hosting`,
`hosting-worker-railway-proof`, `railway-client`, `railway-hosting-eligibility`,
`railway-hosting-fencing`, `railway-infrastructure-contract`, `railway-runtime-env`,
`railway-secret-sync-migration`, `shared-hosting-*`, `tenant-host`,
`backend-runtime.test.ts`.

### 1.12 Retired systems (must stay retired)

- **Customer Vercel publishing** — retired at the API boundary (`MAVLY_VERCEL_DEPLOYMENTS.md`).
- **Shared tenant hosting** (`<project-id>.mavly.xyz` static serving) — retired;
  `isSharedHostingProject` and `isSharedHostingRuntimeEnabled` always return `false`
  regardless of environment.
- **AWS** — retired; the `aws` provider value survives only so historical rows parse.

Mavly's own Vercel platform and the Vercel Sandbox verification consumer are **not**
retired and are untouched by this work.

---

## 2. What is missing

Verified by reading the code, not assumed.

| # | Gap | Evidence |
| --- | --- | --- |
| **G1** | **No provider log retrieval.** Railway documents `buildLogs`, `deploymentLogs`, `httpLogs` and `environmentLogs`. None is wrapped in `client.ts`, and no route exposes build or runtime logs. The UI shows a failure summary only. | `grep -n "buildLogs\|deploymentLogs\|httpLogs" src/lib/hosting/railway/client.ts` → no matches |
| **G2** | **No preview/staging environment.** Publishing always targets the project's single Railway environment. `createEnvironment` exists in the client but nothing calls it. There is no `deployment_environments` concept and no preview URL. | `grep -rn "createEnvironment" src/lib` → only the definition |
| **G3** | **No cancel / stop / redeploy as distinct owner actions.** `deploymentCancel`, `deploymentStop`, `deploymentRedeploy`, `deploymentRemove` are documented by Railway and absent from the client. Only rollback and unpublish exist. | no matches in `client.ts` |
| **G4** | **No provider capability declaration.** Callers cannot ask "can this provider roll back / cancel / serve logs / do custom domains?" — they must know Railway specifics. | no capability type exists |
| **G5** | **No normalized provider result type.** `CustomerHostingResult` is Railway-shaped and leaks provider concepts into callers. | `service.ts` return types |
| **G6** | **Deployment history is full-stack only.** `deploymentHistoryResponse` calls `fullstackDeploymentHistory` unconditionally; a Railway project's history is reachable only inside `status.history` (bounded to 8, no pagination, no filters). | `api.ts:2398` |
| **G7** | **No deployment events table.** Lifecycle transitions are visible only as attempt rows. There is no append-only event log with severity for the UI or for audit. | no `deployment_events` anywhere |
| **G8** | **No usage/cost tracking.** No deployment count, build duration, failure count, active service count or domain count is aggregated anywhere. | no such module |
| **G9** | **No `/api/health` contract for generated apps.** Health is a probe of `/` only; there is no standard endpoint contract offered to generated applications. | `site-health.ts` probes `/` |
| **G10** | **Rollback eligibility is coarse.** `canRollback` is `Boolean(railway_previous_deployment_id)`. Railway exposes `canRollback` per deployment and image retention may have expired; neither is consulted. | `wire()` in `service.ts` |

### Explicitly *not* gaps (do not rebuild)

- Immutable source snapshots — done (commit-bound).
- Idempotent deploy requests — done (deterministic names + provider-operation ledger +
  unique `(project_id, source_commit_sha)`).
- State machine with rejected invalid transitions — done.
- Provider status normalization and safe handling of unknown states — done
  (`isFailedProviderDeployment`, `evaluateHostingLifecycle`).
- Reconciliation of stale operations — done (`reconciler.ts`, 598 lines, worker-driven).
- Cross-project isolation — done (RLS on `projects` + owner-checked `SECURITY DEFINER` RPCs).
- Secret encryption, masked display, no plaintext in list APIs — done.
- DNS ownership verification by TXT — done.
- SSL status from provider — done.
- Rate limiting on deployment operations — done (`publish-limits.ts`), though in-memory
  and per-instance (documented limitation).

---

## 3. Reusable components (what the new code builds on)

| Need | Reuse |
| --- | --- |
| Railway transport | `src/lib/hosting/railway/client.ts` `post()` — extend, never duplicate |
| Railway config/eligibility | `src/lib/hosting/railway/config.ts` |
| Lifecycle states | `src/lib/hosting/customer-hosting/lifecycle.ts` |
| Attempt persistence | `src/lib/hosting/customer-hosting/store.ts` |
| Ownership/RLS | `src/lib/supabase/server.ts`, `src/lib/project-ownership.ts` |
| Redaction | `src/lib/backend-runtime/redaction.ts` (`redactRuntimeText`) |
| Secret encryption | `src/lib/project-secrets/*` |
| Health probe | `src/lib/hosting/customer-hosting/site-health.ts` |
| Domain lifecycle | `src/lib/hosting/customer-hosting/customer-domains.ts` |
| Cloudflare DNS | `src/lib/cloudflare/dns.ts` |
| UI conventions | `src/components/workspace/*`, `@/components/primitives` |

---

## 4. Provider capability matrix (verified against Railway's current public API docs)

Source: `https://docs.railway.com/integrations/api/manage-deployments.md` and
`.../manage-environments.md`, retrieved 2026-11-30.

| Capability | Railway | Notes |
| --- | --- | --- |
| Provision project/service | ✅ | `projectCreate`, `serviceCreate` |
| Deploy source at commit | ✅ | `serviceInstanceDeployV2(commitSha)` |
| Get deployment | ✅ | `deployment(id)` — includes `canRedeploy`, `canRollback`, `url`, `staticUrl` |
| List deployments | ✅ | `deployments(input, first)` |
| **Build logs** | ✅ | `buildLogs(deploymentId, limit) { timestamp message severity }` |
| **Runtime logs** | ✅ | `deploymentLogs(deploymentId, limit, filter, startDate, endDate)` |
| HTTP logs | ✅ | `httpLogs(deploymentId, limit)` |
| **Redeploy** | ✅ | `deploymentRedeploy(id)` — rebuilds |
| **Restart** | ✅ | `deploymentRestart(id)` — no rebuild |
| **Rollback** | ✅ *conditional* | `deploymentRollback(id)`; only when `canRollback: true` |
| **Cancel** | ✅ | `deploymentCancel(id)` — building/queued only |
| **Stop** | ✅ | `deploymentStop(id)` |
| Remove from history | ✅ | `deploymentRemove(id)` |
| **Create environment** | ✅ | `environmentCreate(input: { projectId, name, sourceEnvironmentId?, ephemeral? })` |
| Delete environment | ✅ | `environmentDelete(id)` — deletes its deployments too |
| Environment logs | ✅ | `environmentLogs(environmentId)` |
| Staged variables | ✅ | `environmentStagedChanges`, `environmentPatchCommitStaged` |
| Custom domain + DNS records | ✅ | `customDomain`, `customDomainAvailable` |
| Certificate status | ✅ | `customDomain.status.certificateStatus` |
| Health checks | ❌ | No provider health-check resource. Mavly's own HTTPS probe is the only health evidence. |
| Usage/cost per deployment | ❌ | No per-deployment cost query. `serviceInstanceLimits` gives limits, not spend. |

**Consequences, stated plainly:** health is Mavly's probe, not a provider feature, so
"healthy" always means "Mavly observed a correct HTTPS response". Cost metrics cannot be
reported per deployment; only counts and durations can.

---

## 5. Conclusion

The brief's Phase 1–19 is largely already satisfied for Railway. Implementing it again
would duplicate a fenced, tested pipeline and risk the regression the brief itself forbids.

This work therefore:

1. **Preserves** the existing publish/reconcile/rollback pipeline untouched.
2. **Adds** the missing provider operations (logs, cancel, stop, redeploy) to the existing
   Railway client, using only documented operations.
3. **Adds** an explicit provider capability + normalized-result abstraction so callers stop
   depending on Railway specifics.
4. **Adds** preview environments on top of the existing `createEnvironment` operation.
5. **Adds** Railway deployment history with pagination and filters.
6. **Adds** a deployment event log and usage counters.
7. **Adds** the `/api/health` contract for generated applications.
8. **Adds** rollback eligibility that consults the provider instead of guessing.

Everything is additive. No existing route, table, provider resource or domain is modified
or removed.

---

## 6. Implementation status

### Phase 1 — provider abstraction (complete)

`src/lib/deployment/` — 15 modules, all additive, no existing route or table modified.

| Module | Responsibility |
| --- | --- |
| `deployment-provider.ts` | Provider contract, capability declaration, normalized results |
| `railway-deployment-provider.ts` | Thin normalizing adapter over `src/lib/hosting/railway/client.ts` |
| `deployment-state-machine.ts` | Pure validated transition graph |
| `deployment-validation.ts` | Source/profile validation before a provider call |
| `deployment-errors.ts` | Failure catalogue: stage, code, message, fix, retryable |
| `deployment-config.ts` | Server-only flags, all defaulting off |
| `deployment-logs.ts` | Bounded, twice-redacted build/runtime log retrieval |
| `deployment-health.ts` | HTTPS probe with verified/reduced confidence |
| `deployment-rollback.ts` | Provider-verified rollback eligibility |
| `deployment-history.ts` | Cursor-paginated history over Mavly's own attempt rows |
| `deployment-environments.ts` | Preview/staging/production policy |
| `deployment-domains.ts` | Domain status derivation and SSL truth |
| `deployment-manifest.ts` | Immutable deployment manifest and source hash |
| `deployment-service.ts` | Composition; delegates publish/rollback to the existing pipeline |
| `deployment-store.ts` | Migration 77 reads/writes |

**The invariants the code enforces, and why each exists:**

- `normalizeRailwayState("SUCCESS")` → `deploying`, never `active`. Provider success means
  the image shipped; it does not mean DNS is valid, the certificate is issued, or the app
  answers. Only the fenced worker's `evaluateHostingLifecycle` writes `ready`.
- Rollback eligibility comes from Railway's own `canRollback` per deployment, never from
  "it is in our history". `null` is not `false`: an unconfirmed target is not offered.
- Redeploy, restart and rollback are three operations with three explanations. A single
  "retry" that silently rebuilds a broken source is how a working site gets lost.
- Production environment deletion is refused before any provider call is reached.
- `isProductionReady` returns false for a reduced-confidence probe.
- Every flag defaults off; merging the code changes no behaviour until an operator opts in.

### Phase 2 — data model (complete)

`supabase/migrations/77_deployment_surface.sql` — additive, safe to apply while the current
application version is serving.

**Adds:**
- `hosting_deployment_attempts`: `deploy_trigger`, `environment`, `manifest` (all nullable
  or defaulted; existing rows become `publish` / `production`, which is what they were).
- `hosting_deployment_events`: append-only, bounded, structured events. Not a log dump.
- `hosting_deployment_environments`: per-project environment registry.
- `hosting_deployment_usage`: daily counters. Counts and durations only.
- Four service-role-only RPCs; the `authenticated` role keeps SELECT and gains no writes.
- Schema marker advanced to 77.

**Deliberately does not touch:** `begin_hosting_attempt`, `advance_hosting_attempt`,
`apply_hosting_attempt_result`, `reopen_hosting_attempt`, or the unique index
`hosting_deployment_attempts_commit_idx`. Those are the live publish path.

**Known limitation, documented rather than hidden:** the unique key is
`(project_id, source_commit_sha)`, so one commit cannot be deployed to two environments at
once. A preview of a commit already live in production is refused by that key. Lifting it
requires replacing the index and `begin_hosting_attempt` together, coordinated with an
application rollout — a separate forward-only change that must not be folded into an
additive migration.

**Not applied.** Per the repository's rules, an agent does not apply migrations. The
application fails closed without it: `hasDeploymentSurface()` returns false below 77.

### Verification

- `npx tsc --noEmit`: clean.
- 98 new tests, 98 pass (`deployment-state-machine`, `deployment-logic`,
  `deployment-migration`).
- Full suite: 2773 tests, 2657 pass, 116 fail — **identical to the pre-existing baseline**,
  established by running the suite with none of this work present. The failures are
  unrelated (Node 26 strip-only TypeScript loader rejecting a constructor parameter
  property at `src/lib/hosting/railway/client.ts:31`, plus Android, HTTP diagnostics, model
  routing and workflow reconciliation suites).
- Migration 77 was not executed against a database: no local Postgres is available. It is
  validated statically, including assertions that it does not redefine the live publish
  RPCs, does not drop the commit index, deletes no data, and grants no writes to a
  browser-reachable role.

### Remaining

Phase 3 (state-machine integration into the service and routes), provider log wiring,
preview environment routes, the deployment management UI, and applying migration 77 in a
real environment.
