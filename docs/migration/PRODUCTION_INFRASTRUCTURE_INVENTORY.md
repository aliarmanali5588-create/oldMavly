# Production infrastructure inventory

**Status: NOT COLLECTED — every production fact below is `UNVERIFIED`.**

This document is the Gate 1 artifact. It must be filled in from **read-only**
provider APIs before any customer is migrated. It is deliberately not populated
with guesses.

## Why it is empty

The environment this document was prepared in had **no provider credentials**:

- no `RAILWAY_API_TOKEN` / `RAILWAY_WORKSPACE_ID`
- no `VERCEL_API_TOKEN` / `VERCEL_TOKEN`
- no `NEON_API_KEY`
- no `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ZONE_ID`
- no Supabase service-role key or project URL

A presence check for those variable *names* (values were never read or printed)
returned nothing. Without them, production discovery is impossible, and this
repository contains no cached snapshot of provider state.

**Nothing in this file may be treated as a production claim.** Rows are marked
`UNVERIFIED` until an operator with access replaces them with evidence (a
provider response, an id, a timestamp), and secret values are never recorded.

## Authority and method

Reading is permitted; mutation is not. Use read-only calls and record only
non-secret identifiers:

| Source | Purpose | Never record |
|---|---|---|
| Railway GraphQL (`project`, `services`, `deployments`, `domains`, `variables` metadata keys) | services, deployment ids/status, custom domains, variable **names** | variable values, tokens |
| Vercel REST (`/v9/projects`, deployments, domains) | legacy customer project/deployment inventory | env values |
| Neon API (`GET /projects`, `/projects/{id}/branches`, `/databases`) | database ownership, size, region | connection URIs |
| Cloudflare API (`DNS records`, zones) | CNAME/TXT state, proxied flag | API token |
| Supabase SQL (service role, read-only queries) | `projects`, `project_deployments`, `project_managed_backends`, `project_runs`, `project_published_versions` | secrets/ciphertext columns |
| GitHub App installation scope | repo ownership, default branch, HEAD SHA | tokens |

Suggested Supabase reads (read-only; adjust to the applied schema):

```sql
-- Customer projects and their type
select id, name, project_type, user_id, created_at, updated_at
from public.projects order by created_at;

-- Deployment/provider state per project
select project_id, provider, status, deployment_id, repository_full_name,
       commit_sha, url, hostname, created_at, updated_at
from public.project_deployments order by project_id;

-- Managed databases (Neon today; Railway is the target)
select project_id, provider, status, region_id, schema_version,
       created_at, updated_at
from public.project_managed_backends order by project_id;

-- Recent generation activity (queue health, not content)
select status, stage, count(*) from public.project_runs
where created_at > now() - interval '30 days' group by 1,2;
```

Do not select `connection_uri_ciphertext`, secret values, digests or tokens.

## Repo facts (verified by static inspection)

These are code facts, not production state:

- Customer compute: Railway publish/unpublish/status/rollback is implemented in
  `src/lib/hosting/customer-hosting/service.ts`, gated explicitly by
  `MAVLY_RAILWAY_HOSTING_ENABLED`, a valid `RAILWAY_API_TOKEN` and
  `RAILWAY_WORKSPACE_ID`. `MAVLY_RAILWAY_PROJECTS` is an optional canary
  restriction, not a per-project prerequisite.
- Customer DNS: Cloudflare CNAME + `_railway-verify` TXT, both Mavly-owned, in
  `src/lib/cloudflare/dns.ts`.
- Customer databases: **Neon only** today (`src/lib/managed-backend/neon.ts`),
  migration 30 constrains `provider = 'neon'`. Railway PostgreSQL is the approved
  target and is **not implemented** — see
  `CUSTOMER_DATABASE_MIGRATION_REPORT.md`.
- Legacy customer hosting: shared tenant hosting (migrations 14/15) and Phase 5
  full-stack Vercel hosting are preserved, off by default.
- Generation worker: executes **only on Railway** through the loopback tick;
  the legacy Vercel dispatch path has been removed. See
  `GENERATION_WORKER_MIGRATION.md`.
- Platform: Vercel + Supabase; no AWS/Render dependency exists in code.

## Customer-by-customer inventory (template)

Copy one row per project. Use the *public* project id, never a customer secret.

| Field | Value |
|---|---|
| Mavly project id | `UNVERIFIED` |
| Owner (internal reference only) | `UNVERIFIED` |
| Project type (website / Android) | `UNVERIFIED` |
| Current hosting provider (railway / shared / vercel-static / vercel-fullstack / none) | `UNVERIFIED` |
| Deployment id | `UNVERIFIED` |
| Repository + commit SHA | `UNVERIFIED` |
| Frontend status | `UNVERIFIED` |
| Backend/API status | `UNVERIFIED` |
| Worker/scheduled job status | `UNVERIFIED` |
| Database provider + instance id | `UNVERIFIED` |
| Database size / region | `UNVERIFIED` |
| Domain + subdomain | `UNVERIFIED` |
| Cloudflare DNS records (CNAME/TXT, proxied) | `UNVERIFIED` |
| Environment configuration status (names present, values not read) | `UNVERIFIED` |
| Backup status + last verified restore | `UNVERIFIED` |
| Rollback readiness (previous deployment id, previous DB) | `UNVERIFIED` |
| Migration blockers | `UNVERIFIED` |
| Migration eligibility (eligible / blocked / not applicable) | `UNVERIFIED` |

### Project list

| # | Project id | Provider | Domain | DB provider | Eligibility |
|---|---|---|---|---|---|
| — | *(none collected)* | — | — | — | — |

## Migration risk register (repository-derived, to be confirmed live)

| Risk | Why it matters | Mitigation |
|---|---|---|
| Customer deployments on more than one legacy path | A legacy cohort overlap silently routes to one provider | Keep the optional `MAVLY_RAILWAY_PROJECTS` canary, shared-hosting and Phase 5 cohorts disjoint; verify per id |
| Database provider change is not implemented | New customer DBs still target Neon | Do not advertise Railway PostgreSQL until the provider change and its migration are applied and verified |
| Railway GitHub App not installed on the repo owner | Railway cannot build the private source | Confirm installation + `Administration: read/write` before cutover |
| Custom customer domains depend on the customer's DNS and Railway certificate state | Mavly can attach and probe them but cannot write the customer's zone | Confirm migrations 72/76, Railway custom-domain support and the exact CNAME/TXT instructions before enabling the panel |
| Runtime env injection absent | A generated app cannot receive its `DATABASE_URL` through the Railway API yet | Do not claim full-stack customer runtime; see `RAILWAY_CUSTOMER_HOSTING.md` |
| Worker overlap during cutover | Two consumers double provider spend | Exactly one mode; see the worker cutover procedure |
| No Mavly-managed DB backup/restore | Rollback could be impossible | Take and verify a provider backup before any database work |

## Gate 1 exit criteria

- [ ] Every `public.projects` row has an inventory row with a provider and a
      deployment id, or an explicit `none`.
- [ ] Every deployment id resolves to a live provider record (or `error`).
- [ ] Every managed database has an instance id, region and size.
- [ ] Every hostname has its DNS records recorded and resolves.
- [ ] Every environment **name set** is recorded per service (no values).
- [ ] Each project is classified `eligible`, `blocked` with a named blocker, or
      `not applicable`.
- [ ] No secret value appears in this file, a log, or a ticket.
