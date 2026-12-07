# Environment variables

This document is the authority for **which service holds which variable**. It was
built by tracing the actual reads in `src/`, `next.config.ts`, `vercel.json` and the
deployment manifests; `.env.example` mirrors it.

No value is recorded here. A secret is named, never printed.

## Deployment targets

| Target | What runs there | Trust boundary |
|---|---|---|
| **Vercel** | Mavly's Next.js app, API routes, admin console, generation admission | Holds platform server secrets |
| **Platform worker** | Railway service → same app on loopback → authenticated tick → durable `project_runs` queue; no Vercel, AWS or Render execution target | Holds Supabase service-role, OpenRouter, `CRON_SECRET`, and a separate Railway-only claim proof; never the Railway/Cloudflare control-plane tokens |
| **Railway control plane** | Mavly server → Railway API | Control-plane credential, server-only |
| **Railway customer runtime** | One customer's frontend/backend/API/worker service | Never receives a Mavly platform secret |
| **Cloudflare** | DNS, wildcard tenant hosts, custom domains | Zone-scoped DNS token |
| **OpenHands benchmark sidecar (experimental)** | Separate Railway Python service → OpenHands SDK → disposable E2B sandbox | Holds the OpenRouter key, E2B key and its own internal bearer; never Supabase, credits, project files or customer data |
| **Neon** | Managed customer databases used through Mavly's data gateway | Org-scoped provisioning key; connection URIs remain server-side |
| **Supabase** | Auth, platform Postgres, RLS, storage, migrations | Platform data only |

---

## Vercel — Mavly platform

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `NEXT_PUBLIC_APP_URL` | Canonical origin; CORS entry and cookie `Secure` decision | yes | no (public) |
| `MAVLY_ALLOWED_ORIGINS` | Extra exact credentialed origins | no | no |
| `MAVLY_ENVIRONMENT` | Admin console environment label | no | no |
| `NEXT_PUBLIC_SUPABASE_URL` | Supabase project URL | yes | no (public) |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Browser client key (RLS-scoped) | yes | no (public) |
| `OPENROUTER_API_KEY` | Standalone image API and non-production inline text generation; production website/Android source generation executes on Railway | only when those Vercel paths are used | **yes** |
| `MAVLY_MAX_PROVIDER_ATTEMPTS_PER_RUN` | 4–40 provider attempts per run | no | no |
| `MAVLY_INTEGRATION_ENCRYPTION_KEY` | AES-256-GCM for GitHub/Figma/Supabase tokens; 32 random bytes, canonical base64 or base64url | if integrations used | **yes** |
| `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` | AES-256-GCM for project secrets | if secrets used | **yes** |
| `CRON_SECRET` | Authenticates the Railway worker's loopback tick and diagnostics | yes, in production | **yes** |
| `MAVLY_VERCEL_DEPLOYMENTS_ENABLED` | Retired customer Vercel publishing; setting it no longer enables a path | no | no |
| `VERCEL_API_TOKEN` | Legacy customer Vercel REST credential; not used by active customer publishing | no active runtime use | **yes** |
| `VERCEL_TEAM_ID` | Vercel Sandbox/Android build context where configured; legacy customer deployment metadata | only for those sandbox/build features | no |
| `VERCEL_PROJECT_PREFIX` | Retired customer Vercel project-name prefix | no active runtime use | no |
| `VERCEL_OIDC_TOKEN` | Verification sandbox auth (preferred) | only for the sandbox | **yes** |
| `VERCEL_TOKEN` | Verification sandbox access-token auth | only if OIDC absent | **yes** |
| `VERCEL_PROJECT_ID` | Verification sandbox project | only for the sandbox | no |
| `E2B_API_KEY` | E2B runtime, admin connection check, and operator-run template build | when any is used | **yes** |
| `MAVLY_RUNTIME_SANDBOX_TEMPLATE` | Exact E2B template name or ID; required, no fallback | when E2B is used | no |
| `GITHUB_APP_CLIENT_ID` / `_SECRET` / `GITHUB_OAUTH_REDIRECT_URI` | GitHub App connect/push/import and private deployment sources. The redirect must be an exact absolute `https://<host>/auth/github/callback` with no trailing slash/query/hash, matching the App registration; all four values (including the shared encryption key) belong in the Vercel runtime | no; absent or malformed ⇒ truthful 503 with safe reason codes | client id no; **secret yes** |
| `SUPABASE_OAUTH_*` | Retired customer-Supabase surface | no | **yes** |

`VERCEL_API_TOKEN` and `VERCEL_TOKEN` are different credentials and are not
interchangeable: the first drives deployment API calls, the second authenticates
Sandbox execution. Neither may be renamed with a `NEXT_PUBLIC_` prefix.

The canonical E2B runtime setting is `MAVLY_RUNTIME_SANDBOX_TEMPLATE`; Mavly
does not read `E2B_TEMPLATE_ID` and does not default to the provider's `base`
template. Set `E2B_API_KEY` and the explicitly approved template value in the
server-side Vercel Environment Variables for the deployment that will run the
check or runtime. The template build script in `infra/e2b/` also reads
`E2B_API_KEY` from the operator's environment; building a template does not
change Vercel configuration. Never add `E2B_API_KEY` to a `NEXT_PUBLIC_*`
variable or expose it in browser code. See
[`infra/e2b/README.md`](../infra/e2b/README.md) for the pinned template and build
procedure.

### Live runtime preview (Phase 13) settings

All are optional; the defaults below apply when unset. They are parsed and bounded
in `src/lib/runtime-sandbox/config.ts`, and an out-of-range value is clamped or
reported as a configuration problem — never silently accepted.

| Variable | Purpose | Default (bounds) |
|---|---|---|
| `MAVLY_RUNTIME_SANDBOX_ENABLED` | Master switch for new previews | off |
| `MAVLY_RUNTIME_SANDBOX_PROJECTS` | Optional temporary restriction list; empty or `*` = every eligible project | empty |
| `MAVLY_RUNTIME_SANDBOX_PORT` | Fixed dev-server port | `5173` |
| `MAVLY_RUNTIME_SANDBOX_MAX_LIFETIME_SECONDS` | Provider/DB lifetime | `1800` (120–3600, must exceed every phase budget) |
| `MAVLY_RUNTIME_SANDBOX_IDLE_SECONDS` | Activity-extension window (not an inactivity timeout) | `600` |
| `MAVLY_RUNTIME_SANDBOX_CREATE_TIMEOUT_SECONDS` | Deadline for the provider create *call* only. The sandbox lifetime handed to the provider is always `MAX_LIFETIME_SECONDS`, never this value. | `120` (max 300) |
| `MAVLY_RUNTIME_SANDBOX_INSTALL_TIMEOUT_SECONDS` | `npm install` budget | `120` |
| `MAVLY_RUNTIME_SANDBOX_STARTUP_TIMEOUT_SECONDS` | Readiness poll budget | `60` |
| `MAVLY_RUNTIME_SANDBOX_PROVIDER_TIMEOUT_SECONDS` | One control-plane provider call | `20` (1–60) |
| `MAVLY_RUNTIME_SANDBOX_SWEEP_BUDGET_SECONDS` | Worker cleanup-sweep wall clock | `20` (1–60) |
| `MAVLY_RUNTIME_SANDBOX_MAX_ACTIVE_PER_USER` | Per-user active sandboxes | `2` (1–5) |
| `MAVLY_RUNTIME_SANDBOX_MAX_ACTIVE_GLOBAL` | Platform-wide active ceiling (**operator assumption**, confirm against the E2B account) | `20` (1–200) |
| `MAVLY_RUNTIME_SANDBOX_CREATIONS_PER_WINDOW` | Per-user creation budget inside the window | `10` (1–100) |
| `MAVLY_RUNTIME_SANDBOX_CREATION_WINDOW_SECONDS` | Creation-rate window | `3600` (60–86400) |
| `MAVLY_RUNTIME_SANDBOX_QA_EVIDENCE` / `..._QA_BUILD` | Subordinate QA evidence / owner-triggered build | off |

### OpenHands benchmark (experimental, admin-only)

Mavly's Next.js app holds only the sidecar origin and its internal bearer. The
OpenRouter key and E2B key belong to the **separate Python sidecar service**
(`openhands-bench/`), never to Vercel, never to a `NEXT_PUBLIC_*` variable and
never to the E2B sandbox. No database or migration is involved.

| Variable | Where | Purpose | Required | Secret |
|---|---|---|---|---|
| `MAVLY_OPENHANDS_BENCH_ENABLED` | Vercel | Master switch for the admin route | off | no |
| `MAVLY_OPENHANDS_BENCH_URL` | Vercel | Sidecar https origin (http only for localhost outside production) | when enabled | no |
| `MAVLY_OPENHANDS_BENCH_TOKEN` | Vercel **and** sidecar | Internal server-to-server bearer, ≥ 32 chars | when enabled | **yes** |
| `MAVLY_OPENHANDS_BENCH_TIMEOUT_SECONDS` | Vercel | Per sidecar call (5–30, default 15) | no | no |
| `MAVLY_OPENHANDS_BENCH_WAIT_SECONDS` | Vercel | Admin request wait (30–280, default 240) | no | no |
| `MAVLY_OPENHANDS_BENCH_POLL_MS` | Vercel | Poll interval (1000–10000, default 3000) | no | no |
| `MAVLY_OPENHANDS_BENCH_MAX_PROMPT_CHARS` | Vercel | Prompt cap (200–8000, default 6000) | no | no |
| `E2B_API_KEY` | sidecar only | Disposable E2B sandboxes | yes | **yes** |
| `MAVLY_OPENHANDS_BENCH_E2B_TEMPLATE` | sidecar only | Experimental template id from `infra/e2b-openhands/`; no default | yes | no |
| `MAVLY_OPENHANDS_BENCH_MAX_*`, `..._WALL_CLOCK_SECONDS`, `..._E2B_*` | sidecar only | Agent/build/sandbox bounds and optional E2B rate inputs | no | no |

The sidecar also reads its own `OPENROUTER_API_KEY` (documented above for the
Vercel image/inline path; use an independently scoped key on the sidecar). It
is fixed to `deepseek/deepseek-v4.1-flash`.

See `openhands-bench/.env.example` for the complete sidecar list and
`docs/runbooks/openhands-benchmark.md` for deployment and rollback.


### Optional feature flags (Vercel)

All are off unless set, and all cohort values must be explicit project ids —
`*` and an empty entry are refused.

| Variable | Feature |
|---|---|
| `MAVLY_HOSTING_MODE`, `MAVLY_SHARED_HOSTING_PROJECTS` | Retired shared tenant hosting; values do not enable serving |
| `MAVLY_FULLSTACK_HOSTING_ENABLED`, `MAVLY_FULLSTACK_HOSTING_PROJECTS` | Retired customer Vercel full-stack hosting; values do not enable deployment |
| `MAVLY_VERIFICATION_SANDBOX_ENABLED`, `..._PROVIDER`, `..._PROJECTS` | Isolated verification |
| `MAVLY_VERIFICATION_REPAIR_ENABLED`, `MAVLY_VERIFICATION_MAX_REPAIRS` | Bounded repair |
| `MAVLY_RUNTIME_SANDBOX_*` | Phase 13 live preview |
| `MAVLY_BUSINESS_INTEGRATIONS_ENABLED`, `..._PROJECTS`, `..._RPC_SECRET` | Razorpay for generated apps |
| `MAVLY_AGENT_MEMORY_ENABLED`, `MAVLY_AGENT_MEMORY_PROJECTS` | Agent memory |
| `MAVLY_NORMAL_GENERATION_AGENTS_ENABLED`, `..._PROJECTS`, `..._MAX_INVOCATIONS`, `..._MAX_REWORK_CYCLES` | Opt-in Architect/Reviewer/Tester attachment to worker-dispatched normal generation; explicit cohort only |
| `MAVLY_DEPLOYMENT_APPROVAL_REQUIRED`, `..._TTL_MINUTES` | Deployment approval gate; legacy `MAVLY_MULTI_AGENT_PROJECTS` project entries remain approval-gated only |
| `MAVLY_CREDITS_ENABLED`, `..._PROJECTS`, `..._GENERATION_COST` | Credit enforcement |
| `MAVLY_IMAGE_PLANNING_ENABLED` and the `MAVLY_IMAGE_*` bounds | Planned imagery |
| `MAVLY_ANDROID_BUILD_ENABLED`, `..._PROJECTS`, `..._IMAGE`, `..._ARTIFACT_BUCKET`, `..._VCPUS` | Android debug builds |
| `MAVLY_OPENHANDS_BENCH_ENABLED`, `..._URL`, `..._TOKEN` | Experimental admin-only OpenHands benchmark sidecar |

---

## Platform worker (Railway-only execution)

The Railway service builds this app, binds it to `127.0.0.1`, and calls the tick
route over loopback. Generation executes only on Railway. `MAVLY_WORKER_MODE`
must be `runtime`; a legacy remote origin or any other value fails startup.

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_WORKER_MODE` | `runtime` only | yes on Railway | no |
| `MAVLY_GENERATION_WORKER_EXECUTION` | `runtime`; authorizes a self-hosted tick | yes in runtime mode | no |
| `PORT` | Supervisor liveness endpoint | provider-set | no |
| `MAVLY_WORKER_INTERNAL_PORT` | Loopback app port (default 3100) | no | no |
| `MAVLY_WORKER_POLL_INTERVAL_MS` | Tick cadence, 5 000–300 000 | no | no |
| `MAVLY_WORKER_MAX_IN_FLIGHT` | Concurrent bounded ticks, 1–8 | no | no |
| `CRON_SECRET` | Bearer secret for every tick; ≥ 32 random characters | yes | **yes** |
| `MAVLY_GENERATION_WORKER_CLAIM_SECRET` | Railway-only proof required by migration 71's fenced generation claim RPC and reused by migration 72's hosting claim RPCs; ≥ 32 random characters, with only its SHA-256 hash stored in the private database schema. Migration 75 makes the stored-hash comparison fixed-length; the Railway IDs are presence/format assertions, not provider attestation. | yes after migration 71 | **yes** |
| `NEXT_PUBLIC_SUPABASE_URL` | Queue endpoint (also build-time) | yes | no |
| `SUPABASE_SERVICE_ROLE_KEY` | Lease-fenced queue access, credit settlement, verification, cleanup | yes | **yes** |
| `OPENROUTER_API_KEY` | Production website/Android generation and planned image stage | yes | **yes** |
| `RAILWAY_PROJECT_ID`, `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_DEPLOYMENT_ID` | Required Railway runtime identity for worker admission and model-verification evidence | provider-set | no |

Copy the generation-side feature flags and the integration/project-secret
encryption keys the enabled phases need; a missing key makes that stage fail
truthfully. Vercel keeps the platform API and admission path, so it retains its
own platform variables.

The Vercel and Railway `OPENROUTER_API_KEY` values are independent credentials;
do not assume they match or copy one between services without owner approval.
Railway's key is authoritative for production website/Android generation. The
worker checks OpenRouter's authenticated, non-generation user-model listing for
the exact `deepseek/deepseek-v4.1-flash` ID before claiming work, and the text
adapter repeats that check immediately before a paid completion. The
Vercel-hosted diagnostic does not establish Railway access. Use the
CRON-authenticated `/api/internal/generation-worker/provider-check` on each
runtime to report runtime identity, key presence/fingerprint, key authentication,
and exact-model listing outcome without exposing the key or generating text.
Migration `68_engineering_model_verification.sql` is required for the durable
Railway status read/write gate; it has not been applied by this repository
inspection. Whitespace, one pair of surrounding quotes and a `Bearer ` prefix
are removed as paste artifacts; anything else that cannot be transported as a
bearer token is refused locally with a named configuration error instead of
becoming a misleading provider 401.

⚠️ No Supabase `pgmq`/`pg_cron`, AWS, Render or Cloudflare scheduler is used. The
durable queue remains `project_runs`; its claims use `FOR UPDATE SKIP LOCKED`,
lease tokens, bounded retries and recovery. See
`docs/runbooks/generation-worker.md`.

---

## Railway control plane (Vercel server only)

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_RAILWAY_HOSTING_ENABLED` | Gate for customer Railway hosting | no (off) | no |
| `RAILWAY_API_TOKEN` | Workspace token for the Railway public API | only when enabled | **yes** |
| `RAILWAY_WORKSPACE_ID` | Workspace that owns customer projects | only when enabled | no |
| `MAVLY_RAILWAY_PROJECTS` | Optional canary restriction: comma-separated Mavly project ids, `*` refused. Empty/unset = every eligible owned project may publish | no | no |
| `MAVLY_HOSTING_RECONCILE_INTERVAL_MS` | Interval (15000–300000 ms, default 60000) of the Railway worker's customer-hosting reconcile loop | no (default) | no |

These are **not** customer runtime variables. The customer-hosting reconciler and
cleanup worker run on the Railway generation-worker service and use that service's
`SUPABASE_SERVICE_ROLE_KEY` + `CRON_SECRET`; they never need `RAILWAY_API_TOKEN`
inside a customer service. Putting `RAILWAY_API_TOKEN` inside
a customer service would let that customer control every other customer's
deployments.

The dedicated platform dispatcher is separate from this customer-hosting
control plane. It does not need `RAILWAY_API_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY`
or `OPENROUTER_API_KEY`.

---

## Railway customer runtime (injected per service)

| Variable | Purpose | Secret |
|---|---|---|
| `PORT` | Port the customer process listens on | no |
| `NODE_ENV` | `production` | no |
| `DATABASE_URL` | Not currently provisioned/injected for Railway customer services; managed generated-app data still uses the Mavly gateway to Neon | **not currently available** |
| `MAVLY_APP_ORIGIN` | Public origin of the customer's own app | no |
| Customer `project_secrets` | Save-time write-through to the current Railway service after migration 60 | **yes** |

Customer worker queues and credentials are per customer. Mavly's `project_runs`
queue is not a customer queue, and the platform Supabase service-role key is
never injected into a customer service.

---

## Supabase platform configuration

| Variable | Purpose | Where it lives |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Project URL | Vercel + worker |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Browser key | Vercel |
| `SUPABASE_SERVICE_ROLE_KEY` | Queue/credit/verification mutations | Vercel server + worker only |
| `MAVLY_MANAGED_BACKENDS_RPC_SECRET` | Server-only proof for the data gateway RPCs | Vercel server |

Migrations are applied in numeric order; see the list in `AGENTS.md`.
Migration 60 stores Railway secret-sync metadata only; it does not provision a
Railway database or add a customer application schema to Mavly's Supabase
project.

---

## Cloudflare

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_CLOUDFLARE_DNS_ENABLED` | Gate for automated DNS | no (off) | no |
| `CLOUDFLARE_API_TOKEN` | Zone-scoped `DNS:Edit`; add `Workers Routes:Edit` only for edge routing | only when enabled | **yes** |
| `CLOUDFLARE_ZONE_ID` | Zone that owns `mavly.xyz` | only when enabled | no |
| `CLOUDFLARE_ZONE_NAME` | Zone name, must be allowlisted | only when enabled | no |
| `MAVLY_CLOUDFLARE_ALLOWED_ZONES` | Explicit zone allowlist | only when enabled | no |
| `MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED` | Opt-in exact-host Cloudflare Worker routing for Railway projects | no (off) | no |
| `MAVLY_CUSTOMER_ROUTING_RPC_SECRET` | Proof for migration 59 owner-verification and protected-route RPCs; >=32 characters | when verifying a custom domain or enabling edge routes | **yes** |

A zone not named in `MAVLY_CLOUDFLARE_ALLOWED_ZONES` is refused. The DNS writer
only creates or deletes CNAME records it wrote (comment `mavly-tenant`) and
refuses to re-point an existing hostname at a different origin. Edge routing
also requires the token's `Workers Routes:Edit` permission. Owner-verification
calls can be used with the edge-routing flag off, provided the proof secret and
migration are configured. The flag attaches an exact
`<project>.mavly.xyz/*` route; the Worker config has no wildcard route so
existing shared-hosting and legacy hosts are not intercepted. The flag must
remain off until migration 59, the route proof, and the Worker deployment are
ready. Customer-owned domains can be TXT-verified, but remain unrouted until
Cloudflare custom-hostname ingress is separately configured; the code fails
closed rather than proxying to a domain-controlled origin.

---

## Neon managed customer databases

Neon is the customer database for this deployment path. Customer applications
call Mavly's data gateway; they never receive a Neon connection URI or a
`DATABASE_URL`. The gateway requires a ready backend, verified schema, and
matching `MAVLY_APP_GATEWAY_ORIGIN`.

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_MANAGED_BACKENDS_ENABLED` | Gate for managed databases | no (off) | no |
| `MAVLY_NEON_AGENT_PLAN_APPROVED` | Operator confirmation of Neon approval | only when enabled | no |
| `NEON_API_KEY` | Org-scoped provisioning key | only when enabled | **yes** |
| `NEON_ORG_ID` / `NEON_REGION_ID` | Target org and region | only when enabled | no |
| `MAVLY_MANAGED_BACKENDS_PROJECTS` | Explicit project cohort (legacy allowlist or allowlisted enrollment cohort) | only when enabled | no |
| `MAVLY_MANAGED_BACKENDS_ENCRYPTION_KEY` | AES-256-GCM for connection URIs | only when enabled | **yes** |
| `MAVLY_APP_GATEWAY_ORIGIN` | Absolute origin of the data gateway | only when enabled | no |
| `MAVLY_MANAGED_BACKENDS_RPC_SECRET` | Server-only gateway proof (≥32 chars) | only when enabled | **yes** |
| `MAVLY_MANAGED_BACKENDS_ENROLLMENT_MODE` + cohort/rollout values | Who may auto-enroll | no | no |

Apply migrations 30 and 35 before enabling managed backends. Provisioning is
worker-owned and also requires the production worker credentials and the
operator-approved Neon plan. The Railway customer publisher refuses source
that requires a direct `DATABASE_URL`; only the existing Mavly data API path is
supported for customer application data.

---

## Removed variables

| Variable | Why it is gone |
|---|---|
| `MAVLY_AWS_WORKER` | No AWS worker is configured; migration 71 retires legacy AWS claim paths |
| `MAVLY_AWS_FRONTEND_HOSTING_ENABLED` | AWS publisher RPCs are retired by migration 71; historical rows are preserved |
| `MAVLY_AWS_S3_BUCKET`, `MAVLY_AWS_REGION` | No active Mavly S3 publisher; existing external sites are not managed |
| `MAVLY_AWS_CLOUDFRONT_KEY_VALUE_STORE_ARN` | No active Mavly CloudFront route writer |
| `MAVLY_AWS_FRONTEND_HOSTING_PROJECTS` | No AWS publication cohort |
| `MAVLY_RENDER_WORKER`, `MAVLY_RENDER_WORKER_DISABLED` | Render was removed; the Railway worker executes generation |
| `MAVLY_CLOUDFLARE_WORKER`, `MAVLY_CLOUDFLARE_WORKER_DISABLED` | No Cloudflare scheduler is configured in this repository |
| `TOTALUM_VCAAS_API_KEY`, `VCAAS_API_KEY`, `TOTALUM_API_URL` | Totalum integration removed long ago |

`TOTALUM_SOURCE_TAGS` is **not** a Mavly platform variable: it is read inside a
generated app's own build config. It is intentionally absent from `.env.example`.

---

## Production checklist

- [ ] Vercel: app URL, Supabase public pair, and `OPENROUTER_API_KEY` only when
      standalone image generation or non-production inline text generation is used; both
      encryption keys, `MAVLY_ENVIRONMENT`.
- [ ] Railway worker: `MAVLY_WORKER_MODE=runtime`,
      `MAVLY_GENERATION_WORKER_EXECUTION=runtime`, `CRON_SECRET`,
      `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`,
      `OPENROUTER_API_KEY`, and `railway.generation-worker.json`.
- [ ] Vercel Production: platform variables only; the worker tick route must
      refuse every Vercel process.
- [ ] Supabase: migrations applied in order; the service-role key is scoped to
      the platform project only, including migration 68 before the model status
      gate is enabled.
- [ ] Railway: workspace token stored in Vercel secrets only;
      `MAVLY_RAILWAY_HOSTING_ENABLED` set with any optional canary named explicitly;
      Railway GitHub App installed on the repository owner.
- [ ] Cloudflare: DNS token limited to `DNS:Edit` on one allowlisted zone
      (`Zone:DNS:Edit`, and the zone is allowlisted).
- [ ] Neon: approval recorded before `MAVLY_NEON_AGENT_PLAN_APPROVED` is set;
      the database, schema, and gateway all report ready before a data-backed
      project is published.
- [ ] None of the values above appear in a committed file, a log, or a
      `NEXT_PUBLIC_` name.

## Customer infrastructure (Railway PostgreSQL, workers, queue, backups)

Server-only, owned by the Vercel platform runtime. Migration 62 is required for
every row here; without it the API returns `MIGRATION_REQUIRED`.

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_RAILWAY_POSTGRES_ENABLED` | Create real Railway PostgreSQL services | no (off) | no |
| `MAVLY_RAILWAY_POSTGRES_REGION` | The only allowed Railway region for customer databases | when enabled | no |
| `MAVLY_RAILWAY_POSTGRES_IMAGE` | Pinned `postgres:<tag>` image; `latest` refused | when enabled | no |
| `MAVLY_RAILWAY_POSTGRES_VOLUME_PATH` | Absolute data-volume mount path | when enabled | no |
| `MAVLY_RAILWAY_POSTGRES_INGRESS` | `private` (default) or `public_proxy` | no | no |
| `MAVLY_RAILWAY_POSTGRES_PUBLIC_INGRESS_ACK` | Explicit acknowledgement before public ingress | for public_proxy | **yes** |
| `MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED` | Confirms the volume primitive on the live account | before provisioning | **yes** |
| `MAVLY_RAILWAY_POSTGRES_BACKUPS` | Require a verified backup before cutover | no | no |
| `MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY` | AES-256-GCM key for every database reference | when enabled | **yes** |
| `MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION` | Version written on new references | no (1) | no |
| `MAVLY_CUSTOMER_INFRA_ENCRYPTION_PREVIOUS_KEYS` | `version:key` rotation map (decrypt only) | during rotation | **yes** |
| `MAVLY_CUSTOMER_BACKUP_BUCKET` | Private Storage bucket for database archives | for migrations/backups | no |
| `MAVLY_CUSTOMER_BACKUP_RETENTION_DAYS` | Backup retention window | no (14) | no |
| `MAVLY_CUSTOMER_WORKERS_ENABLED` | Enable customer worker deployment | no (off) | no |
| `MAVLY_CUSTOMER_WORKER_HEALTH_TIMEOUT_MS` | Bounded health probe timeout | no (8000) | no |
| `MAVLY_CUSTOMER_QUEUE_CONCURRENCY` | Jobs a customer worker may run at once | no (1) | no |
| `MAVLY_CUSTOMER_WORKER_RPC_SECRET` | Server-only proof for the worker queue endpoint | for workers | **yes** |
| `MAVLY_CUSTOMER_DATA_PLANE_INGRESS` | `private` refuses unreachable private hosts from Vercel | no (private) | no |

The Railway customer-infrastructure API is a separate, opt-in capability and
is not called by the standard customer publisher. Standard customer application
data stays on the managed Neon path above and is accessed only through Mavly's
data gateway.

## Independent generation engine (opt-in, cohort-scoped)

Server-only, intended for the Mavly Railway application/worker and the separate
OpenHands Bench Railway service. With every variable unset, generation is
unchanged and the platform pipeline runs exactly as before. **Keep the feature
disabled:** production dispatch is not wired, and the Bench create endpoint
fails closed with `EGRESS_POLICY_UNAVAILABLE` until deny-all sandbox egress
enforcement, offline dependency-cache coverage and the rest of staging acceptance
are verified against the deployed service.

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_GENERATION_ENGINE_ENABLED` | Master kill switch; when on, eligible new websites route automatically | no (off) | no |
| `MAVLY_GENERATION_ENGINE_PROJECTS` | OPTIONAL canary restriction; empty means every eligible project | no (automatic) | no |
| `MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS` | Explicit per-project opt-out; always wins | no | no |
| `MAVLY_GENERATION_ENGINE_URL` | Actual public HTTPS root origin assigned to the Bench service by Railway | when enabled | no |
| `MAVLY_GENERATION_ENGINE_TOKEN` | Internal bearer, ≥32 chars | when enabled | **yes** |
| `MAVLY_GENERATION_ENGINE_TIMEOUT_SECONDS` | Per-call timeout (5–30) | no (15) | no |
| `MAVLY_GENERATION_ENGINE_POLL_MS` | Status poll interval (1000–15000) | no (2000) | no |
| `MAVLY_GENERATION_ENGINE_MAX_WAIT_SECONDS` | Platform-side wait for one run (30–280) | no (240) | no |
| `MAVLY_GENERATION_ENGINE_MAX_PROMPT_CHARS` | Prompt bound (200–8000) | no (6000) | no |

Routing is automatic once the engine is fully configured: an empty
`MAVLY_GENERATION_ENGINE_PROJECTS` authorizes every eligible project, a
non-empty value is an exact canary allowlist, and
`MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS` always wins. Eligibility is narrow on
purpose: website, new/`create` mode, standard strategy, a framework Mavly's
finalization can verify (Next.js App Router), and a bounded prompt. Android,
updates, Expo and 3D stay on the platform pipeline. The enabled flag remains
the emergency kill switch.

The OpenHands Bench service uses the separate names
`MAVLY_OPENHANDS_BENCH_TOKEN`, `OPENROUTER_API_KEY`, `E2B_API_KEY`, and
`MAVLY_OPENHANDS_BENCH_E2B_TEMPLATE` (plus its optional
`MAVLY_OPENHANDS_BENCH_*` limits; see `openhands-bench/.env.example`). Set
`MAVLY_OPENHANDS_BENCH_TOKEN` to the same secret value as
`MAVLY_GENERATION_ENGINE_TOKEN`; do not share the OpenRouter or E2B keys with
Mavly. Use Railway's real assigned HTTPS origin; never substitute a guessed
host or commit any of these values.

## Railway Sandboxes (evaluated, not in the production path)

Server-only. The adapter is not registered as a verification provider; this
block is read only by the admin diagnostic until a host-level egress control
exists. Railway has no per-host egress allowlist and no deny-all-while-alive
mode, so it cannot preserve the current verification egress policy without an
explicit, recorded operator decision.

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_RAILWAY_SANDBOX_ENABLED` | Enable the diagnostic path | no (off) | no |
| `MAVLY_RAILWAY_SANDBOX_TOKEN` | Project-scoped sandbox token (preferred) | when enabled | **yes** |
| `RAILWAY_API_TOKEN` | Account token (needs `RAILWAY_ENVIRONMENT_ID`) | alternative | **yes** |
| `RAILWAY_ENVIRONMENT_ID` | Environment for an account token | with account token | no |
| `MAVLY_RAILWAY_SANDBOX_IDLE_MINUTES` | Idle timeout (1–120) | no (30) | no |
| `MAVLY_RAILWAY_SANDBOX_CPU` | vCPU (0.5–8) | no (2) | no |
| `MAVLY_RAILWAY_SANDBOX_MEMORY_GB` | Memory GB (0.5–16) | no (2) | no |
| `MAVLY_RAILWAY_SANDBOX_EGRESS_ACK` | Must be exactly `1`; accepts the egress gap | when enabled | **yes** |
