# Environment configuration

**Authority for variable ownership.** `docs/ENVIRONMENT_VARIABLES.md` remains the
detailed reference; this page is the migration-era register and records what
changed. `.env.example` mirrors this file. No value is recorded anywhere.

## Findings

| Finding | Result |
|---|---|
| Duplicate definition | `VERCEL_TEAM_ID` was listed twice in `.env.example` (deployment API and verification sandbox). Now defined once, with both purposes documented. |
| Browser-exposed secrets | None. Only `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY` and `NEXT_PUBLIC_APP_URL` are public, and none is a secret. No server credential has a `NEXT_PUBLIC_` name. |
| Shared variable across services | `NEXT_PUBLIC_SUPABASE_URL` and `CRON_SECRET` must match where both services use them. `OPENROUTER_API_KEY` is independently scoped: Railway's credential is authoritative for production source generation; Vercel needs its own key only for Vercel-hosted image/inline paths. Do not assume or copy credentials between services. |
| Incorrect ownership (corrected) | The worker previously held **no** Supabase/OpenRouter credential because execution happened on Vercel. In `runtime` mode it must hold them. |
| Retired customer hosting | Mavly's Vercel static/full-stack publishing, rollback and takedown are disabled at the API boundary. Existing rows and provider projects are preserved; their live status requires manual review. `VERCEL_API_TOKEN` is a distinct legacy customer-deployment credential. Do not remove `VERCEL_TOKEN`, `VERCEL_OIDC_TOKEN`, `VERCEL_TEAM_ID` or `VERCEL_PROJECT_ID` without checking Vercel Sandbox and Android build use. |
| Legacy database provider | The `NEON_*` and `MAVLY_MANAGED_BACKENDS_*` variables remain because the only wired customer-database provider is still Neon. They are marked legacy in the template. Do not enable them for a new project. |
| Unused / removed | `MAVLY_AWS_*`, `MAVLY_RENDER_*`, `MAVLY_CLOUDFLARE_WORKER*` and the Totalum names remain removed. No runtime path reads them. |
| Missing | None. A static cross-check of `process.env.*` reads and exported `*_ENV` constants against `.env.example` found only platform-injected names (`NODE_ENV`, `VERCEL_ENV`, `VERCEL_*`) and `TOTALUM_SOURCE_TAGS` (read by a generated app, not Mavly). |
| Local environment file | `.env.local` was **not** read, modified or replaced. It is git-ignored. Compare it manually against `.env.example` before copying anything. |

## 1. Vercel platform (Mavly only)

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `NEXT_PUBLIC_APP_URL` | Canonical origin; CORS entry; cookie `Secure` decision | yes | no |
| `MAVLY_ALLOWED_ORIGINS` | Extra exact credentialed origins | no | no |
| `MAVLY_ENVIRONMENT` | Admin console label | no | no |
| `NEXT_PUBLIC_SUPABASE_URL` | Platform Supabase URL | yes | no |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Browser key (RLS-scoped) | yes | no |
| `OPENROUTER_API_KEY` | Standalone image API and non-production inline text only; not the production source-generation authority | if those Vercel paths are used | **yes** |
| `GITHUB_APP_CLIENT_ID` | GitHub App OAuth | no | no |
| `GITHUB_APP_CLIENT_SECRET` | GitHub App OAuth | no | **yes** |
| `GITHUB_OAUTH_REDIRECT_URI` | GitHub callback | no | no |
| `SUPABASE_OAUTH_*` | Retired compatibility surface | no | **yes** |
| `MAVLY_INTEGRATION_ENCRYPTION_KEY` | AES-256-GCM for integration tokens | if integrations used | **yes** |
| `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` | AES-256-GCM for project secrets | if secrets used | **yes** |
| `MAVLY_BUSINESS_INTEGRATIONS_*` | Razorpay for generated apps | no | `..._RPC_SECRET` **yes** |
| `MAVLY_AGENT_MEMORY_*` | Agent memory | no | no |
| `MAVLY_MULTI_AGENT_PROJECTS` | Legacy project cohort; remains approval-gated only, does not enable orchestration | no | no |
| `MAVLY_DEPLOYMENT_APPROVAL_*` | Deployment approval gate | no | no |
| `MAVLY_CREDITS_*` | Credit enforcement | no | no |
| `MAVLY_IMAGE_*` | Planned imagery | no | no |
| `MAVLY_HOSTING_MODE`, `MAVLY_SHARED_HOSTING_PROJECTS` | Retired shared tenant hosting; ignored for serving | no | no |
| `MAVLY_FULLSTACK_HOSTING_ENABLED`, `..._PROJECTS` | Retired customer Vercel full-stack path; no effect | no | no |
| `VERCEL_OIDC_TOKEN` / `VERCEL_TOKEN` / `VERCEL_PROJECT_ID` | Verification sandbox and Android build | only for those | **yes** |
| `E2B_API_KEY`, `MAVLY_RUNTIME_SANDBOX_*` | Live preview | only if used | **yes** |
| `MAVLY_ANDROID_BUILD_*` | Android debug builds | no | no |
| `MAVLY_VERIFICATION_*` | Verification + bounded repair | no | no |
| `MAVLY_VERCEL_DEPLOYMENTS_ENABLED`, `VERCEL_API_TOKEN`, `VERCEL_PROJECT_PREFIX` | **Retired** customer Vercel publishing; no active path | no | **yes** for legacy token |

## 2. Railway worker (generation execution)

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_WORKER_MODE` | `runtime` (execute) or `remote` (legacy dispatch) | yes | no |
| `MAVLY_GENERATION_WORKER_EXECUTION` | `runtime` authorization marker for the tick route | yes in runtime mode | no |
| `PORT` | Supervisor health endpoint | provider-set | no |
| `MAVLY_WORKER_INTERNAL_PORT` | Loopback app port (default 3100) | no | no |
| `MAVLY_WORKER_POLL_INTERVAL_MS` | Tick interval, 5 000–300 000 | no | no |
| `MAVLY_WORKER_MAX_IN_FLIGHT` | Concurrent ticks, 1–8 | no | no |
| `CRON_SECRET` | Authenticates each tick (≥ 32 chars) | yes | **yes** |
| `NEXT_PUBLIC_SUPABASE_URL` | Queue endpoint (also build-time) | yes | no |
| `SUPABASE_SERVICE_ROLE_KEY` | Claim, credits, verification, cleanup | yes | **yes** |
| `OPENROUTER_API_KEY` | Production source generation and planned image stage; exact-model access is checked from the Railway runtime | yes | **yes** |
| `RAILWAY_PROJECT_ID`, `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_DEPLOYMENT_ID` | Railway-provided runtime identity used to bind model verification status | provider-set | no |
| `MAVLY_MAX_PROVIDER_ATTEMPTS_PER_RUN` | Provider-attempt ceiling | no | no |
| `MAVLY_INTEGRATION_ENCRYPTION_KEY`, `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` | Worker-side writes for enabled phases | if used | **yes** |
| Generation-side feature flags (`MAVLY_VERIFICATION_*`, `MAVLY_ANDROID_BUILD_*`, `MAVLY_IMAGE_*`, `MAVLY_CREDITS_*`, `MAVLY_AGENT_MEMORY_*`, `MAVLY_RUNTIME_SANDBOX_*`) | Must match the platform values for a cohort project | if the feature is on | depends |
| `MAVLY_GENERATION_WORKER_ORIGIN` | **Legacy remote** target (Vercel production origin) | only in remote mode | no |

Never in this service: `RAILWAY_API_TOKEN`, `RAILWAY_WORKSPACE_ID`,
`CLOUDFLARE_API_TOKEN`, `NEON_API_KEY`, `VERCEL_API_TOKEN`, customer secrets.

## 3. Railway control plane (Vercel server only)

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_RAILWAY_HOSTING_ENABLED` | Gate customer Railway hosting | no | no |
| `RAILWAY_API_TOKEN` | Create/deploy customer services | when enabled | **yes** |
| `RAILWAY_WORKSPACE_ID` | Workspace that owns customer projects | when enabled | no |
| `MAVLY_RAILWAY_PROJECTS` | Explicit project cohort; `*` refused | when enabled | no |

## 4. Railway customer runtime (per service)

| Variable | Purpose | Secret |
|---|---|---|
| `PORT` | Port the customer process listens on | no |
| `NODE_ENV` | `production` | no |
| `DATABASE_URL` | That customer's own PostgreSQL URL (Railway PostgreSQL is the target) | **yes** |
| `MAVLY_APP_ORIGIN` | The customer app's public origin | no |
| Customer secrets / queue config | That project only | **yes** |

Injection is not implemented yet. See `RAILWAY_CUSTOMER_HOSTING.md`.

## 5. Supabase platform

| Variable | Purpose | Where |
|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Project URL | Vercel + worker |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Browser key | Vercel |
| `SUPABASE_SERVICE_ROLE_KEY` | Queue/credit/verification mutations | Worker only |
| `MAVLY_MANAGED_BACKENDS_RPC_SECRET` | Server-only data-gateway proof | Vercel server |
| `MAVLY_APP_GATEWAY_ORIGIN` | Absolute data-gateway origin | Vercel server |

## 6. Cloudflare (Vercel server only)

`MAVLY_CLOUDFLARE_DNS_ENABLED`, `CLOUDFLARE_API_TOKEN` (**secret**),
`CLOUDFLARE_ZONE_ID`, `CLOUDFLARE_ZONE_NAME`,
`MAVLY_CLOUDFLARE_ALLOWED_ZONES`. One allowlisted zone; `DNS:Edit` only.

## 7. Neon (legacy customer databases)

`MAVLY_MANAGED_BACKENDS_ENABLED`, `MAVLY_NEON_AGENT_PLAN_APPROVED`,
`NEON_API_KEY` (**secret**), `NEON_ORG_ID`, `NEON_REGION_ID`,
`MAVLY_MANAGED_BACKENDS_ENCRYPTION_KEY` (**secret**), the enrollment/rollout
variables.

Status: still the only wired provider. Railway PostgreSQL is the approved target
but is **not implemented**; see `CUSTOMER_DATABASE_MIGRATION_REPORT.md`.

## 8. Local development

No worker configuration is needed; generation runs inline. `next build && next
start` is a documented local smoke test over http. `TOTALUM_SOURCE_TAGS` belongs
to a generated app's build config, not Mavly.

## Cleanup rules applied (and not applied)

- Renamed nothing that a running deployment reads.
- Removed nothing from a provider environment — this environment has no provider
  access. Provider-side cleanup is listed as blocked in
  `CUSTOMER_MIGRATION_STATUS.md`.
- Did not delete historical migrations, columns or compatibility records.
- Did not touch `.env.local`.
