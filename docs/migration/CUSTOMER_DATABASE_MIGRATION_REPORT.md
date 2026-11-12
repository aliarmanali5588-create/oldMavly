# Customer database migration report — Neon → Railway PostgreSQL

**Status: PROCEDURE IMPLEMENTED IN CODE — NO CUSTOMER DATABASE WAS MIGRATED.**
New customer databases are Railway PostgreSQL. The Neon → Railway migration is
implemented as a durable, resumable job
(`src/lib/hosting/customer-database/{service,engine,exec,neon,backup}.ts`,
migration 62) and has never been executed against a real customer database.

The blockers below were accurate when this page was first written and are kept
for history; each is now addressed in code, with the live-verification caveat
stated in the final report.

This is a data-migration procedure plus an honest status page. It is not a claim
that Railway PostgreSQL provisioning exists.

## Hard blockers (why nothing was migrated)

1. **No provider access.** No Neon API key, no Railway token, no Supabase
   service-role key in this environment. Databases cannot be enumerated, backed
   up, or restored.
2. **Railway PostgreSQL is not implemented.** Managed backends are Neon-only:
   - `supabase/migrations/30_managed_backends.sql` constrains
     `provider = 'neon'` and the registry column is `neon_project_id`;
   - `src/lib/managed-backend/config.ts` requires `NEON_API_KEY`,
     `NEON_ORG_ID`, `NEON_REGION_ID` and `MAVLY_NEON_AGENT_PLAN_APPROVED`;
   - `src/lib/managed-backend/service.ts` calls only the Neon client and reports
     `NEON_*` error codes.
3. **No verification is permitted to this agent.** `AGENTS.md` forbids running
   tests, builds, typecheck, or live checks, so a provider rewrite could not be
   validated here.
4. **The existing generated-app data plane is Mavly-hosted.** (Now documented and
   enforced: a `private` Railway database is never opened from Vercel; the
   platform gateway refuses with `data_plane_unreachable`. See
   `docs/architecture/customer-data-plane.md`.) The current data
   API runs on the Mavly platform and resolves a managed database through
   `data_gateway_context`. A Railway-private hostname is not reachable from the
   Vercel platform runtime. Making a Railway database reachable from that data
   plane would require either a deliberate, security-reviewed public database
   ingress design or moving the generated-app data API into each customer's
   Railway app. Neither architecture is implemented here.
5. **Customer source has no Railway PostgreSQL contract.** The validated
   Next/Vite/Expo build profile does not provision a database, apply schemas, or
   rewrite generated applications to use a direct PostgreSQL connection.

## What a correct provider change requires (not done)

Do this as its own reviewed change, with live verification, before any data
migration:

1. **Migration (additive).** Relax the `provider` check to allow `railway`, add a
   provider-neutral resource id column (or reuse the existing one with a
   documented meaning), and keep every historical Neon row readable. Do **not**
   drop `neon_project_id` or rewrite history.
2. **Provisioning client.** A `railway-postgres` module that:
   - creates one Railway Postgres service per project in the Mavly workspace;
   - waits for the service to accept connections;
   - reads the connection URL through the Railway API (server-only);
   - validates it is a `postgresql://` URL with `sslmode=require` before storing;
   - is idempotent by server-derived project name and never blindly retries an
     ambiguous create.
3. **Data-plane decision first.** Choose how Railway-hosted apps reach their
   database without exposing a control-plane credential or assuming that Vercel
   can resolve a Railway private hostname. Document auth, tenant scoping,
   pooling, SSL, rate limits and connection limits before implementing it.
4. **Config + store.** Provider selection in `config.ts`; provider-neutral RPC
   parameters in a new additive migration (keep existing RPC signatures and
   Neon rows working).
5. **Encryption unchanged.** The URI stays AES-256-GCM ciphertext bound to
   `(user, project, registry)`. No customer reads it; only the selected runtime
   path may receive it.
6. **Error codes.** Report `MANAGED_BACKEND_*` (provider-neutral) rather than
   `NEON_*` for a Railway resource; keep the Neon codes for existing rows.
7. **Verification.** Provision one test project, attach durable storage, apply
   the compiled schema, read the schema back, connect, and run the data API —
   with a live test.

Until all seven exist and pass, **new customer databases must not be described as
Railway-hosted.**

## Per-database preflight

For each `public.project_managed_backends` row:

- [ ] Confirm ownership: `project_id` belongs to the expected owner.
- [ ] Record `provider`, `region_id`, registry id and status.
- [ ] Record extensions (`select * from pg_extension`), server version, roles.
- [ ] Record table/index/constraint/trigger counts from `information_schema` and
      `pg_catalog`.
- [ ] Record the migration ledger (`_mavly_schema_migrations` or equivalent) and
      the application data model fingerprint.
- [ ] Identify every connection consumer (customer service, generated app,
      operator) — the data gateway is the only expected runtime consumer.
- [ ] Measure size (`pg_database_size`) and estimate maintenance window.
- [ ] Confirm a **verified** backup exists (dump + restore into a scratch DB).

## Migration procedure (controlled maintenance window)

Logical replication is possible in principle but requires provider-level
permissions on both sides; treat it as a separate approved project. The default
is a short maintenance window per customer.

1. Announce the window for **one** customer; never global.
2. Stop the customer's Railway service (or put it in maintenance) so writes stop.
3. Take a final source backup: `pg_dump --format=custom --no-owner --no-acl`.
4. Verify the dump: `pg_restore --list <dump>` lists the expected objects.
5. Provision the Railway PostgreSQL instance for that project.
6. Restore: `pg_restore --no-owner --no-acl --single-transaction`.
7. Validate:
   - schema diff empty (tables, columns, types, nullability, indexes,
     constraints, triggers, extensions);
   - per-table row counts equal to the source;
   - `_mavly_schema_migrations` ledger rows match;
   - a read/write transaction against a synthetic row succeeds and is rolled
     back (or uses a dedicated test table).
8. Point **that** project's stored connection at the new database (re-encrypted,
   new registry binding) and inject `DATABASE_URL` into its Railway service.
9. Start the service, exercise the app's data endpoints, confirm health.
10. Keep the Neon database **running and read-only** for the rollback window
    (default: 14 days; the exact window is an operator decision).
11. Only after the window, and only with a verified backup, decommission the Neon
    database. Never delete it in the same change as the cutover.

### Verification queries (run on both sides)

```sql
-- row counts (repeat per table)
select count(*) from public.<table>;

-- schema inventory
select table_name, column_name, data_type, is_nullable
from information_schema.columns
where table_schema = 'public' order by table_name, ordinal_position;

-- indexes and constraints
select schemaname, tablename, indexname from pg_indexes where schemaname='public';
select conrelid::regclass as table_name, conname, contype
from pg_constraint where connamespace = 'public'::regnamespace;

-- extensions
select extname, extversion from pg_extension order by extname;
```

## Rollback

Per customer, before cutover:

- keep the previous encrypted connection record and the previous deployment id;
- keep the Neon database running;
- keep the previous `DATABASE_URL` value available to the operator (never in a
  repository or a ticket).

Rollback = restore the previous connection record, redeploy the previous Railway
deployment, start the service, verify health. The Railway database is retained
(stopped) until the incident is resolved.

## Report template

| Project id | Source provider/instance | Size | Tables | Rows matched | Schema diff | Backup verified | Window | Cutover | Health | Rollback held until | Status |
|---|---|---|---|---|---|---|---|---|---|---|---|
| *(none)* | — | — | — | — | — | — | — | — | — | — | `NOT_STARTED` |

## Unverified

No database was enumerated, dumped, restored or compared. No Railway PostgreSQL
instance exists. The provider change described above is **not implemented**, and
`MAVLY_MANAGED_BACKENDS_ENABLED` still means Neon. The secret-sync migration is
not a database-provider migration and must not be interpreted as a Railway
PostgreSQL rollout.
