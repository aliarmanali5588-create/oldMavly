# Runbook — customer infrastructure (Railway PostgreSQL, workers, queue, backups)

**Every step below is human-run. Agents must not execute provider calls, tests,
builds or migrations (`AGENTS.md`).**

## 1. Apply migration 62

```bash
# In the Supabase project (production):
# apply supabase/migrations/62_customer_infrastructure_corrections.sql
```

Migration 61 is already applied and must never be edited or re-run. 62 is
additive: it moves the raw migration URLs into
`project_migration_credential_quarantine` (service-role only), nulls the original
columns, replaces the resource primary key, and adds the queue/backup/marker
objects.

Verify readiness without printing a credential:

```sql
select * from public.customer_infra_schema_state(62);
-- expect: 62 | ready
```

If any legacy migration row exists (`select count(*) from
public.project_migration_credential_quarantine where sealed_at is null;` > 0),
seal it from the server (owner action, `create_migration` is not needed):

- The service function `sealLegacyMigrationCredentials` writes encrypted
  references and erases the quarantine values. Do not copy a raw URL out of the
  database by hand.

## 2. Configure

```bash
MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY=$(openssl rand -base64 32)
MAVLY_CUSTOMER_INFRA_ENCRYPTION_KEY_VERSION=1
MAVLY_CUSTOMER_BACKUP_BUCKET=customer-db-backups   # private bucket
MAVLY_RAILWAY_POSTGRES_ENABLED=1
MAVLY_RAILWAY_POSTGRES_REGION=us-east4
MAVLY_RAILWAY_POSTGRES_IMAGE=postgres:16.4-alpine
MAVLY_RAILWAY_POSTGRES_VOLUME_PATH=/var/lib/postgresql/data
MAVLY_RAILWAY_POSTGRES_INGRESS=private
```

Create the bucket as **private**. No public URL or signed URL is issued for a
backup.

## 3. Verify the provider primitive (once)

With a real Railway token, confirm on the live account:

1. `volumeCreate(input:{projectId,environmentId,serviceId,mountPath})` mounts a
   durable volume at the configured path.
2. `volumeDelete(volumeId)` removes it.
3. `tcpProxyCreate` (public ingress only) returns a host and port.

Only after all three are confirmed:

```bash
MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED=1
```

This flag is a human assertion, not a check Mavly can perform.

## 4. Smoke test (one internal project)

1. `POST /api/customer-infrastructure/<project> {"action":"provision_database"}`
   → expect `status: "provider_unverified"` with private ingress (correct: the
   Vercel runtime cannot probe a private host) or `"ready"` with public ingress.
2. `GET /api/customer-infrastructure/<project>` → the resource row lists real
   provider ids, the volume id, and no connection value.
3. Publish the project. The application's own health check reporting
   `{ "ok": true, "database": true }` is the evidence that promotes the database
   to `ready` (owner action `confirm_database_reachable`).
4. Admin → System health → "Customer Infrastructure Schema" must read `ok`.

## 5. Workers

```bash
MAVLY_CUSTOMER_WORKERS_ENABLED=1
MAVLY_CUSTOMER_WORKER_RPC_SECRET=$(openssl rand -hex 32)
```

1. Add `mavly.worker.json` to the project: `{ "entry": "worker/index.mjs",
   "healthCheckPath": "/healthz", "jobTypes": ["report.generate"] }`.
2. Issue a project API key with scope `worker:claim`.
3. Publish. The worker is created in the **customer's** Railway project using the
   persisted `railway_project_id`/`railway_environment_id`.
4. `POST /api/customer-infrastructure/<project> {"action":"check_worker_health"}`.
   `healthy` means an HTTPS probe returned `{ "ok": true }` — not that Railway
   said `SUCCESS`.

## 6. Migration of one Neon database

```text
create_migration → run_migration → (review evidence) → cutover_migration
                                                     ↘ rollback_migration
```

- `run_migration` needs `pg_dump`, `pg_restore` and `psql` on the executing host.
  A Vercel function has none, so it returns `tool_missing`; run it from the
  Railway worker host or an operator machine that has them.
- The target must be empty. `pg_restore --clean` is never used.
- `cutover_migration` is refused unless the persisted evidence shows schema,
  data and connectivity checks passed.
- The source Neon database is retained. Rollback restores the pre-cutover
  encrypted reference; redeploy the application afterwards
  (`rollbackRailwayProject`).

## 7. Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| `MIGRATION_REQUIRED` | 62 not applied | apply 62 |
| `provider_unverified` on provision | primitive flag missing | complete step 3 |
| `data_plane_unreachable` from `/api/app/v1/.../data` | private ingress | expected; the app serves its own data, or enable public proxy |
| Worker `degraded` with "no public service domain" | Railway did not assign a domain | enable public networking on the worker service |
| `tool_missing` on migration | host lacks pg tools | run on a host with them |
| `401` from the jobs endpoint | missing `worker:claim` scope or worker proof hash mismatch | re-issue the key; re-check `MAVLY_CUSTOMER_WORKER_RPC_SECRET` |
