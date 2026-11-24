# Generation worker migration — Vercel tick → Railway execution

**Status: Railway-only execution and the migration-71 claim boundary are
implemented in code; not live-verified.** No Railway deploy, database migration,
tick, or generation run was executed while producing this change (`AGENTS.md`
forbids agent-run verification). The former `remote` Vercel-tick rollback path
has been removed.

## Before and after

### Before

```text
Railway dispatcher (tiny Node process)
  └─ HTTPS GET https://<vercel-production>/api/internal/generation-worker/tick
       └─ Vercel function: recover → claim → verify owner → run pipeline
```

Generation **executed on Vercel**. Railway only scheduled it.

### After (target)

```text
Mavly platform API on Vercel
  └─ admission writes the durable row to `project_runs` (Supabase)
       └─ Railway worker service
            ├─ starts this same app on 127.0.0.1 only
            ├─ GET http://127.0.0.1:3100/api/internal/generation-worker/tick
            │    Authorization: Bearer <CRON_SECRET>
            └─ existing pipeline: claim → verify owner → provider → checkpoint
                 → complete / retry / dead-letter / credits
```

Generation **executes on Railway**. Vercel keeps the platform API and the
admission path. No business logic forked: the same route, worker module and
pipeline run on the other host.

### Legacy mode is removed

`MAVLY_WORKER_MODE=remote` and `MAVLY_GENERATION_WORKER_ORIGIN` no longer select
an execution target. The supervisor refuses a legacy origin at startup, the tick
client accepts only the loopback app, and the tick/provider routes refuse every
Vercel process. There is no AWS, Render or Vercel generation fallback.

## What changed

| File | Change |
|---|---|
| `workers/supervisor.mjs` | **New.** Runs the Next.js **standalone server** on loopback, waits for readiness, supervises the child process, drives bounded ticks, serves `/health`, handles `SIGTERM` |
| `workers/generation-poller.mjs` | Railway loopback-only tick client; metrics, bounded concurrency and no standalone remote dispatcher |
| `workers/Dockerfile` | Multi-stage build; ships the traced standalone server + `.next/static` + `public`; non-root; `CMD node workers/supervisor.mjs` |
| `railway.generation-worker.json` | Same Dockerfile builder; health check `/health`, 60 s timeout |
| `.dockerignore` | **New.** Keeps `.env*`, `.next`, `node_modules`, tests and git out of the image |
| `src/app/api/internal/generation-worker/tick/route.ts` | Authorizes only an explicitly declared self-hosted runtime; every Vercel process is refused; still requires the constant-time bearer secret |
| `src/lib/generation/worker-config.ts` | Requires all four Railway runtime IDs, the `MAVLY_GENERATION_WORKER_EXECUTION` marker, and a separate claim secret before worker execution; admission behavior unchanged |
| `supabase/migrations/71_railway_worker_identity_and_aws_retirement.sql` | Adds the private claim-proof hash and proof-gated claim RPC; revokes direct claim access, invalidates all active worker leases, removes known legacy dispatch/AWS publisher functions, and preserves historical publication rows |

Migration 71 is required after migration 70. It does not delete generation
runs, checkpoints, or historical AWS publication rows. It clears every active
worker lease (a stored worker ID cannot prove which host acquired it) and moves
the same runs back to `retry_wait` for Railway retry, subject to the existing
attempt ceiling; an exhausted run remains available through the normal owner
resume flow.
AWS-hosted sites and provider-side resources are external and are not deleted by
this migration.

## Preserved invariants

- `project_runs` remains the only queue and the only job/lease.
- `create_generation_job` admission caps (2/user, 8 global) are unchanged.
- Claims still use `FOR UPDATE SKIP LOCKED`; ownership is re-verified by the
  worker before execution.
- Lease fencing (`claimed_at`, `lease_token`) and 120 s renewal are unchanged; a
  stale worker cannot finalize a run.
- Batch checkpointing, resume-from-verified-hashes, and the 240 s run budget are
  unchanged — self-hosting does not extend the budget.
- Provider selection (OpenRouter), retry classification, `finish_reason: length`
  rejection, cancellation, snapshots, memory, credits and verification ordering
  are unchanged.
- The route still accepts no run/project/owner from the caller and has no body.
- The database claim now requires a Railway-only secret proof and fixed worker
  identity. The direct claim RPC is no longer executable by `service_role`.

## Reliability features

| Concern | Implementation |
|---|---|
| App crash | Supervisor restarts the child with capped backoff (1 s → 30 s, max 5), then exits non-zero so Railway replaces the container |
| Worker crash | Railway `restartPolicyType: ON_FAILURE` (10 retries) |
| Graceful shutdown | `SIGTERM` → stop dispatching, abort in-flight fetches, `SIGTERM` the app, `SIGKILL` after 15 s, exit; a 25 s forced-exit backstop |
| Backpressure | At most `MAVLY_WORKER_MAX_IN_FLIGHT` (1–8, default 4) concurrent ticks; a full slot logs `capacity_reached` and waits for the next interval |
| Health | `/health` on `$PORT`: 200 only while the worker is not stopping and activity is recent; includes child state, tick counts, failures, last duration |
| Metrics/logs | Structured `generation_worker.*` events with status, duration, ticks, failures; never prompts, secrets or run content |
| Duplicate execution | Durable claim + lease fence in SQL; plus the single-mode rule below |

`/health` is liveness, not proof that Supabase, OpenRouter or the queue is
healthy.

## Single-consumer rule (mandatory)

Run **one** Railway generation-execution service. `MAVLY_WORKER_MODE` must be
`runtime`; a legacy remote origin or any other mode fails startup. No Vercel
process may execute the tick. Before deploying, stop/scale away any other
dispatcher. The database fence prevents corruption, but two live consumers
double provider spend and make credit/usage reconciliation confusing.

## Required Railway worker variables

Core: `RAILWAY`-owned? No — these belong to the worker service:

| Variable | Required | Notes |
|---|---|---|
| `MAVLY_WORKER_MODE` | yes (`runtime`) | Any other value fails startup; no remote fallback |
| `MAVLY_GENERATION_WORKER_EXECUTION` | yes (`runtime`) | Route refuses a self-hosted process without it |
| `CRON_SECRET` | yes | ≥ 32 random chars; server-only |
| `MAVLY_GENERATION_WORKER_CLAIM_SECRET` | yes after migration 71 | ≥ 32 random chars, configured on Railway only; store only its SHA-256 hash in the private database table |
| `RAILWAY_PROJECT_ID`, `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_DEPLOYMENT_ID` | provider-set | All four are required by the supervisor and tick boundary |
| `NEXT_PUBLIC_SUPABASE_URL` | yes | Also needed by `next build` |
| `SUPABASE_SERVICE_ROLE_KEY` | yes | Queue, credits, verification, cleanup |
| `OPENROUTER_API_KEY` | yes | Text and image generation |
| `PORT` | provider | Supervisor health only |
| `MAVLY_WORKER_INTERNAL_PORT` | no | Default 3100, loopback only |
| `MAVLY_WORKER_POLL_INTERVAL_MS` | no | 5 000–300 000, default 60 000 |
| `MAVLY_WORKER_MAX_IN_FLIGHT` | no | 1–8, default 4 |

Copy the **values** of every generation-side feature the cohort uses
(verification, verification repair, Android build, image planning, credits,
multi-agent, agent memory, runtime-sandbox cleanup), plus
`MAVLY_INTEGRATION_ENCRYPTION_KEY` / `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY`
where those paths write through the worker client. A missing key makes that stage
fail truthfully; it does not fabricate a result.

**Never** put `RAILWAY_API_TOKEN`, `RAILWAY_WORKSPACE_ID`,
`CLOUDFLARE_API_TOKEN` or a customer credential in this service.

## Cutover

1. Stop/scale down any old generation worker or dispatcher. Review Railway,
   Vercel, Supabase `pg_cron`, Cloudflare and AWS schedules; migration 71 removes
   known in-repository database paths but cannot disable an unknown external
   scheduler.
2. Apply migration 71 after migration 70 through the normal approved process;
   confirm `generation_worker_schema_version()` returns at least 71. Confirm the
   existing account-restriction and enabled-phase markers as usual.
3. Generate a new ≥32-character URL-safe claim secret using the secret-safe
   procedure in `docs/runbooks/generation-worker.md`; keep the raw value only in
   the Railway service's masked environment. Set `MAVLY_WORKER_MODE=runtime`,
   `MAVLY_GENERATION_WORKER_EXECUTION=runtime`, all four provider identity IDs,
   and `MAVLY_GENERATION_WORKER_CLAIM_SECRET` on Railway only. In a privileged
   database session, insert only the secret's SHA-256 hash into
   `mavly_private.generation_worker_claim_authorization`. Do not set the claim
   secret on Vercel or an AWS/legacy worker. Do not set a legacy remote origin.
4. Create/replace the Railway generation service from this repository with
   Config-as-Code `railway.generation-worker.json`, then deploy.
5. Confirm logs: `generation_worker.next_ready`, `generation_worker.started`
   (`mode: runtime`), then `generation_worker.tick_finished`.
6. Confirm no other dispatcher is running, then queue one test generation for
   an internal project. Confirm: the run row
   advances through its normal stages, provider usage is recorded, the workspace
   receives files, a credit hold (if enabled) settles or releases exactly as
   before, and no second attempt appears.
7. Confirm the Vercel tick route returns `401 UNAUTHORIZED` when called with the
   shared secret from Vercel; Vercel is no longer an execution host.

### Cutover failure triage

- `generation_worker.startup_failed` with reason
  `worker_claim_secret_missing`: the supervisor stopped before any database or
  generation write because `MAVLY_GENERATION_WORKER_CLAIM_SECRET` is absent or
  shorter than 32 characters on Railway. Provision the exact secret and its
  matching hash; do not remove or weaken the startup check.
- Tick unavailable with reason `schema_outdated`: migration 71 is not applied or
  the marker is below 71. Apply the approved migration and restart the worker.
- Tick unavailable with reason `worker_claim_not_provisioned`: migration 71 is
  applied, but `mavly_private.generation_worker_claim_authorization` has no row.
  Seed only the SHA-256 hash of the exact Railway secret.
- Tick unavailable with reason `worker_claim_unauthorized`: the hash does not
  match the configured secret, or the worker identity/proof was rejected. Rotate
  or reseed both sides together; never bypass the claim RPC.

## Rollback

There is no generation-execution rollback to Vercel, AWS or Render. Stop or
restart the Railway service; expired leases are recovered and checkpoints are
preserved. Migration 71 revokes the old direct claim RPC, so rolling application
code back to a version that lacks the proof-gated RPC pauses claims until the
matching Railway-aware code is restored. Do not re-grant the old RPC. No queue
row is deleted and no run is redirected to another host.

Migration 71 removes the known AWS publisher and dispatch database procedures,
preserving their historical tables/rows. It does not verify or remove existing
customer AWS sites, S3 objects or CloudFront routes. Check and retire those
resources manually in the AWS account; the Mavly AWS unpublish endpoint now
returns an explicit retired response instead of claiming a successful takedown.

## Unverified

- No Railway build, container start, `next build`, loopback readiness probe,
  tick, or generation was executed.
- The runtime-mode authorization branch and `MAVLY_WORKER_MAX_IN_FLIGHT` parsing
  are covered only by static inspection.
- The Railway identity and claim-proof gates have never been exercised against a
  live Vercel or Railway deployment, and migration 71 has not been applied.
- A human must run typecheck, lint, tests and build before merge.
