# Final environment audit

**Scope: static inspection only.** No provider environment was read or changed,
and `.env.local` was not opened, modified or backed up (it is untouched).

The authoritative per-variable register is `docs/migration/ENVIRONMENT_CONFIGURATION.md`;
this page records the audit result and what could not be retired.

## Method

- Enumerated `process.env.<NAME>` reads and exported `*_ENV` constants across
  `src/`, `workers/`, `next.config.ts`.
- Diffed that set against `.env.example`.
- Checked every `NEXT_PUBLIC_*` name for a secret meaning.
- Checked whether each legacy block still has a live reader before proposing
  retirement.

## Result

| Check | Result |
|---|---|
| Code-referenced variable missing from `.env.example` | None. Only `NODE_ENV`, `VERCEL_ENV`/`VERCEL_*` (platform-injected) and `TOTALUM_SOURCE_TAGS` (read by a generated app, not Mavly) are absent by design |
| Secret with a `NEXT_PUBLIC_` name | None |
| Duplicate definition | `VERCEL_TEAM_ID` was duplicated in an earlier revision; now one entry with both purposes |
| Conflicting values | None by inspection. `NEXT_PUBLIC_SUPABASE_URL`, `CRON_SECRET`, `OPENROUTER_API_KEY` and generation feature flags intentionally share one value between Vercel and the Railway worker |
| Variable with no documented owner | None |
| New variables this change | `MAVLY_RAILWAY_RUNTIME_ENV_ENABLED` (Vercel control plane, off by default) |

## Ownership (final)

| Service | Owns |
|---|---|
| Vercel platform | App URL/CORS, Supabase public pair, OAuth/GitHub, encryption keys, platform feature flags, verification/E2B/Android credentials, Railway and Cloudflare **control-plane** tokens, legacy Vercel publishing (disabled) |
| Railway generation worker | `MAVLY_WORKER_*`, `MAVLY_GENERATION_WORKER_EXECUTION`, `CRON_SECRET`, Supabase service role, OpenRouter key, generation feature flags/keys |
| Railway customer runtime | `PORT`, `NODE_ENV`, `DATABASE_URL`, `MAVLY_APP_ORIGIN`, that project's own secrets/queue |
| Supabase platform | Project URL, anon key, service role (worker), data-gateway RPC proof |
| Cloudflare | Zone-scoped DNS token, zone id/name, allowlist |
| Neon (legacy) | Existing customer databases only |

## Variables not retired, and why

Retirement requires proving no active path uses them. Each block below still has
a live reader or a preserved path, so removing it now would either break a
rollback or make a truthful error impossible.

| Block | Still read by | Retirement condition |
|---|---|---|
| `MAVLY_VERCEL_DEPLOYMENTS_ENABLED`, `VERCEL_API_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_PREFIX` | Preserved Phase 5 / per-project Vercel publish path | Every customer migrated off it and its rollback window closed |
| `MAVLY_FULLSTACK_HOSTING_ENABLED`, `MAVLY_FULLSTACK_HOSTING_PROJECTS` | `src/lib/hosting/fullstack-config.ts` | No project in the cohort and no retained rollback record |
| `MAVLY_HOSTING_MODE`, `MAVLY_SHARED_HOSTING_PROJECTS` | `src/lib/hosting/config.ts` | Every shared-hosting project migrated |
| `NEON_API_KEY`, `NEON_ORG_ID`, `NEON_REGION_ID`, `MAVLY_NEON_AGENT_PLAN_APPROVED`, `MAVLY_MANAGED_BACKENDS_*` | Managed-backend provisioning + enrollment | Railway PostgreSQL implemented, every database migrated and decommissioned |
| `MAVLY_GENERATION_WORKER_ORIGIN` | Legacy remote dispatcher mode | Railway runtime verified and the rollback window closed |
| `VERCEL_OIDC_TOKEN`, `VERCEL_TOKEN`, `VERCEL_PROJECT_ID` | Verification sandbox and Android debug build | Those workloads independently migrated (they are not customer hosting) |

## Provider-side cleanup

**Not performed.** No provider credentials exist in this environment. Removing
variables from Vercel, Railway, Neon or Cloudflare dashboards, rotating tokens,
or deleting a database is an operator action and is listed as blocked in
`CUSTOMER_MIGRATION_STATUS.md`. Nothing was deleted from any provider.

## Local environment

`.env.local` was not read or written. Before copying anything from
`.env.example`, diff it manually: a local file may contain values for the legacy
paths above that are still needed for local development.

## Re-run checklist for the operator

1. Re-run the static cross-check after any feature removal.
2. For each block in "Variables not retired", prove no path reads it, then remove
   it from every provider dashboard and this template in one reviewed change.
3. Confirm the Railway worker service holds **no** control-plane token.
4. Confirm no customer service holds a platform secret.
5. Confirm no `NEXT_PUBLIC_` name carries a secret.
