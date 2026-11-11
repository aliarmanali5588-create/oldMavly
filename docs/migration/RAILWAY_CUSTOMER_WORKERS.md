# Railway customer workers

**Status: NOT IMPLEMENTED.** No generated application declares a background
worker, and Mavly must not invent a runtime contract to look complete.

## Why there is nothing to provision yet

- Generated projects are static sites or Next.js App Router apps. Neither has a
  long-running worker entrypoint.
- Mavly's `project_runs` queue is **Mavly's** generation queue. It is not a
  customer queue and must never be shared with customer code.
- Phase 13 already establishes that a generated lifecycle/package script is not
  trusted to execute. A worker needs a fixed, validated start command, not an
  arbitrary `npm run <script>` read from customer source.
- No worker framework, queue client or job schema exists in the generated-source
  contract, so there is no safe way to decide "this app needs a worker".

Provisioning a service on a guess would create idle, billable infrastructure and
imply a capability the app does not have.

## Verified primitives that already exist

| Primitive | Where |
|---|---|
| Create a service from the customer's private repository | `createServiceFromRepository` |
| Set a fixed start command / restart policy / replicas | `updateServiceInstance` |
| Deploy an exact commit | `deployServiceAtCommit` |
| Read deployment status | `getDeployment` |
| Set service variables (verified API) | `upsertServiceVariables` |
| Delete a service | `deleteService` |

These are enough to build the lifecycle **once a contract exists**.

## Required contract before implementation

1. **Declaration.** The persisted source declares a worker deterministically,
   e.g. a Mavly-owned descriptor naming an entry file and a fixed command shape.
   The declaration is data; it is validated like generated code.
2. **Fixed command.** Mavly builds the command from the descriptor
   (`node <validated-entry>`), never from a package script.
3. **Own queue.** The worker gets its own queue configuration and credentials,
   scoped to that project. It never receives Mavly's Supabase service-role key,
   `OPENROUTER_API_KEY`, `RAILWAY_API_TOKEN` or another project's credentials.
4. **Database.** The worker receives the same customer `DATABASE_URL` as the app,
   through the write-through design, only when the app has one.
5. **Health and heartbeat.** A health path (or process heartbeat) is required; a
   deployed process is not "running" until it reports readiness.
6. **Graceful shutdown.** `SIGTERM` stops accepting jobs, finishes or requeues
   the current job, then exits within a bounded window.
7. **Idempotency.** Redeploy and restart must not duplicate a job. At-least-once
   plus customer-side idempotency keys is the minimum.
8. **Isolation audit.** A worker can reach only its own service, database and
   queue; cross-tenant access is a release blocker.
9. **Removal.** Only an explicit owner deletion removes the service, after the
   app itself is being removed, and never as a side effect of a request.

## Lifecycle to implement

```text
provision (only with a valid declaration)
  → configure (own env + queue)
  → deploy exact commit
  → health/heartbeat observed
  → queue processing observed
  → retry/failure reporting
  → graceful shutdown on redeploy
  → status synchronized to the deployment row
  → explicit removal on app deletion
```

Every transition must be recorded on a durable row, not inferred from a provider
call succeeding.

## Status and diagnostics

Until implemented, no customer worker status is exposed anywhere. The admin
panel must not show a worker as "healthy" or "configured" for any project. A
missing worker is reported as absent, never as a placeholder success.

## Current limitation to state in the product

A generated app that needs background processing has no supported worker runtime
on Railway today. The app must not claim otherwise, and the migration status page
records this as an open capability.
