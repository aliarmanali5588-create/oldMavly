# Railway PostgreSQL implementation

**Status: NOT IMPLEMENTED — blocked on an unverified provider capability.**
Neon remains the only wired customer-database provider.

This is not a scheduling choice. A production database cannot be provisioned
from an unverified API shape, and no provider credential exists in this
environment to verify it.

## What was verified against Railway's public documentation

| Operation | Verified | Consequence |
|---|---|---|
| `serviceCreate(input: { projectId, name, source: { image } })` | Yes | Creates a service from an image — **with no volume** |
| `variableCollectionUpsert`, `variableUpsert`, `variableDelete`, `variables` | Yes | Implemented in `src/lib/hosting/railway/client.ts` |
| `serviceDelete(id)` | Yes | Implemented; not called by any path yet |
| `customDomainCreate` / `customDomain` / `customDomainAvailable` | Yes (existing code) | Used by the publish path |
| **PostgreSQL template + volume attachment** | **No** | The blocker |

Railway's public "deploy postgres via API" guidance is that an image-only
service does not create a real Postgres service with a volume; the documented
route is a template deployment (`templateDeployV2`) whose template identifier and
volume behaviour must be confirmed against the live account. Neither the template
id nor `volumeCreate` input shape could be verified here, and this repository
must not invent mutations.

Provisioning Postgres without a persistent volume would lose every customer row
on redeploy. That is unacceptable, so no provisioning code was written.

## What must be implemented (with live verification)

1. **Provisioning primitive**
   - Deploy Postgres into the customer's Railway project (template or
     image + volume mounted at the data directory).
   - Confirm a volume exists and is attached before reporting success.
   - Read the service's credentials without logging them.
   - Validate the URL: `postgresql://`, host, database, user, password.
   - Wait for readiness by connecting, not by a deployment status alone.
2. **Registry**
   - Add a new additive migration after the current latest migration (60): allow
     `provider = 'railway'`, add a provider-neutral resource id and provider
     region, and keep every historical Neon row readable. Migration 59 is the
     customer-host-routing migration and migration 60 is Railway secret-sync
     metadata; neither changes the managed-database provider.
   - New owner/service RPCs that accept a provider; do **not** reinterpret an
     existing `neon_project_id` row as Railway.
   - A durable migration-state row per project (state, backup reference, source
     provider, target provider, checksums, retry count) so an interrupted
     migration resumes instead of restarting.
3. **Provider abstraction**
   - `ManagedDatabaseProvider` interface: `nameFor`, `find`, `create`,
     `connectionUri`, `delete`.
   - Neon implementation wrapping the existing client (unchanged behaviour).
   - Railway implementation using the verified primitive.
   - Provider selection from server-only configuration; Neon remains the default
     until migration finishes.
4. **Application wiring**
   - `ensureManagedBackend` selects the provider; existing Neon rows keep their
     path.
   - `DATABASE_URL` is injected into the customer service only through the
     save-time/write-through design in `RAILWAY_ENVIRONMENT_INJECTION.md`.
5. **Deletion**
   - Only through an explicit, owner-authorized lifecycle operation with a
     verified backup and a retention window. Never from a page request.

## Neon → Railway migration state machine (required)

```text
discovered → backup_verified → target_provisioned → restored → validated
  → cutover_ready → cutover_done → rollback_window → decommissioned
                    ↳ failed (source retained, no cutover)
```

Rules:

- `backup_verified` requires a dump **and** a successful restore into a scratch
  database.
- `validated` requires schema diff empty, per-table row counts equal, indexes,
  constraints, extensions and the migration ledger matching.
- `cutover_done` requires a read/write test through the application path.
- The source database is never deleted in the same change as the cutover.
- Every transition is idempotent and records the actor and timestamp.

The full operator procedure is in `CUSTOMER_DATABASE_MIGRATION_REPORT.md`.

## Why nothing was migrated

- No `NEON_API_KEY`, Railway token or Supabase service-role key is available.
- The Railway PostgreSQL primitive is unverified (above).
- `AGENTS.md` forbids agent-run tests/builds, so a new provider could not be
  validated.
- No customer database can be enumerated, backed up or compared.

## Acceptance checklist (all currently unchecked)

- [ ] Postgres template/volume path confirmed on the live account.
- [ ] Migration 59 applied and reversible (additive only).
- [ ] Provider abstraction with Neon parity tests.
- [ ] One internal project provisioned, schema applied, read/write verified.
- [ ] One customer migrated with a verified backup and rollback window.
- [ ] Provider status visible in the owner/admin surfaces without credentials.
