# Customer infrastructure — databases, workers, queue, backups

**Status: implemented in code, off by default, not provider-verified.**

Approved architecture (not a proposal): Mavly runs on Vercel + Supabase; customer
compute and customer PostgreSQL run on Railway; DNS/TLS is Cloudflare. AWS is not
used. Neon is a migration **source** only.

## Components

| Concern | Module | Migration |
|---|---|---|
| Configuration + problem codes | `src/lib/customer-infra/config.ts` | — |
| Envelope encryption with key versions | `src/lib/customer-infra/crypto.ts` | 62 |
| Schema readiness (`SCHEMA_READY` / `MIGRATION_REQUIRED` / `SCHEMA_INCOMPATIBLE` / `SCHEMA_CHECK_FAILED`) | `src/lib/customer-infra/schema.ts` | 62 |
| Service-role RPC wrappers + reads | `src/lib/customer-infra/store.ts` | 62 |
| Railway PostgreSQL lifecycle | `src/lib/hosting/railway/postgres.ts` | 62 |
| Customer worker lifecycle + health | `src/lib/hosting/customer-worker/service.ts` | 62 |
| Customer job queue | `src/lib/hosting/customer-queue/service.ts` | 62 |
| Worker HTTP endpoint | `src/app/api/app/v1/apps/[projectId]/jobs/route.ts` | 62 |
| Neon → Railway migration | `src/lib/hosting/customer-database/*` | 62 |
| Durable backups | `src/lib/hosting/customer-database/backup.ts` | 62 |
| Requirement detection | `src/lib/hosting/customer-infra/requirements.ts` | — |
| Publish orchestration | `src/lib/hosting/customer-hosting/service.ts`, `src/lib/hosting/customer-lifecycle.ts` | 62 |
| Owner API | `src/app/api/customer-infrastructure/[projectId]/route.ts` | 62 |
| Admin visibility | `src/app/api/adminsh/system-health/route.ts` | 62 |

## States

`NOT_CONFIGURED`, `CONFIGURATION_INVALID`, `PENDING`, `PROVISIONING`, `READY`,
`DEGRADED`, `FAILED`, `MIGRATION_REQUIRED`, `PROVIDER_UNVERIFIED`
(`src/lib/customer-infra/types.ts`). The API, the owner route and the admin panel
all use this one vocabulary.

## Invariants

1. **No fabricated provider values.** A resource is `ready` only with provider
   project/environment/service ids and an encrypted reference, enforced in SQL.
2. **`SUCCESS` is not health.** A deployment reaching SUCCESS is a starting
   condition; readiness needs connectivity or a real HTTP probe.
3. **The volume primitive is gated.** `MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED`
   must be set by an operator after live confirmation.
4. **Service-role writes only.** Every mutating RPC is `service_role`-only and
   re-verifies `(project_id, user_id)`.
5. **The customer queue is not `project_runs`.**
6. **Backups are durable and checksum-verified** before any row says `verified`.
7. **Deleted resources stay deleted.** The transition table has no edge from
   `deleted`.

## Enablement order

1. Apply migration 62 (additive; 61 is already applied and immutable).
2. Set `MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY` and `..._KEY_VERSION`.
3. Create the private backup bucket and set `MAVLY_CUSTOMER_BACKUP_BUCKET`.
4. Set the Railway region, pinned image and volume path.
5. Verify the volume primitive on the live account, then set
   `MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED=1`.
6. For workers: `MAVLY_CUSTOMER_WORKERS_ENABLED=1` and
   `MAVLY_CUSTOMER_WORKER_RPC_SECRET`, and issue a project API key with
   `worker:claim`.

See `docs/runbooks/customer-infrastructure.md` for the operator checklist.
