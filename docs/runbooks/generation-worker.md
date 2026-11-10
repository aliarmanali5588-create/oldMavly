# Generation worker runbook (Railway dispatcher)

Production generation keeps its existing durable `project_runs` queue and
worker implementation. A small Railway service dispatches authenticated,
bounded ticks to the Vercel Production API; it does not connect to Supabase or
call an AI provider itself.

```text
Railway dispatcher (one service replica)
  ├─ every 60 s; at most 4 requests in flight
  └─ GET https://<production-origin>/api/internal/generation-worker/tick
       └─ Authorization: Bearer <CRON_SECRET>
            └─ Vercel production route (max 300 s)
                 recover → claim one run → verify owner → run existing pipeline
                 → checkpoint / complete / retry / dead-letter
```

`project_runs` is the queue; Mavly does not use Supabase `pgmq` or `pg_cron`.
Migration 16's `FOR UPDATE SKIP LOCKED` claim, random lease fencing, bounded
retry and recovery remain authoritative. Multiple tick requests can work on
different jobs, but the database will not let them own the same live run. No
queue migration or data rewrite is required for this scheduler change.

The worker preflight requires generation-worker schema marker 32 and account
restriction marker 49. Apply migrations 16, 32, and 49 through the normal
Supabase migration process before enabling the Railway dispatcher; the worker
must not be pointed at an outdated schema.

## Required configuration

Configure these on **Vercel Production**:

| Variable | Purpose |
|---|---|
| `CRON_SECRET` | Shared bearer secret for the Railway dispatcher; generate a random value of at least 32 characters. |
| `SUPABASE_SERVICE_ROLE_KEY` | Server-only queue, worker, and recovery operations. |
| `NEXT_PUBLIC_SUPABASE_URL` | Mavly's Supabase project URL. |
| `OPENROUTER_API_KEY` | Server-only generation provider key. |

Set the *same* `CRON_SECRET` and `MAVLY_GENERATION_WORKER_ORIGIN` on the
dedicated **Railway dispatcher service**:

| Variable | Purpose |
|---|---|
| `CRON_SECRET` | Authenticates each tick; it must exactly match Vercel Production. |
| `MAVLY_GENERATION_WORKER_ORIGIN` | HTTPS origin of the Vercel Production app, with no path, query, or fragment. |

The Railway service must **not** receive `SUPABASE_SERVICE_ROLE_KEY`,
`OPENROUTER_API_KEY`, `RAILWAY_API_TOKEN`, customer credentials, or project
data. The poller rejects non-HTTPS, path-bearing, local, and IP-literal origins,
does not follow redirects, and never logs the secret.

### Railway service setup

1. Create a separate Railway service from this repository; keep its root at the
   repository root.
2. Set its Config as Code file to `railway.generation-worker.json`.
3. Configure only `MAVLY_GENERATION_WORKER_ORIGIN` and `CRON_SECRET` in that
   service's variables. Use one service replica; the bounded queue claim also
   remains safe during restarts or transient overlapping deployments.
4. Confirm `/health` is healthy and inspect structured service logs for
   `generation_worker.started` and `generation_worker.tick_finished`.
5. In Vercel Production, confirm the four required server-side variables are
   present and that the deployment reports `VERCEL_ENV=production`.

The `/health` endpoint is a process-liveness check, not proof that Supabase or
generation is healthy. Tick logs report safe status, duration, recovery counts,
and bounded side-queue status without prompts, credentials, or run content.
Use the authenticated admin queue view and the Vercel/Railway logs to confirm
queue progress.

## Deployment workflow

Keep local `.env` values separate from production dashboard variables. Connect
the Railway dispatcher service to the same GitHub repository and production
branch used by Vercel, and enable its automatic deployments. A push therefore
deploys the Next.js app through Vercel and the dispatcher through Railway as
separate deployments; a successful Vercel deployment alone does not mean the
dispatcher was deployed or is healthy. Before relying on automatic generation,
confirm both deployments are healthy and that the Railway logs show successful
ticks against the Vercel Production origin.

## Local development and previews

Local development and Vercel Preview deployments continue to execute generation
inline through the existing `after()` path. They do not need a Railway poller or
`CRON_SECRET`. The worker tick returns unauthorized outside Vercel Production.
The checked-in `.env.example` leaves credentials blank; local `.env` values are
separate from Vercel and Railway service variables.

## Bounds, retries, and recovery

- The Railway scheduler dispatches once per minute, with at most four tick
  requests in flight. If all slots are occupied, it logs the capacity limit and
  tries again on the next interval.
- One Vercel tick claims at most one generation job. Its generation budget is
  240 seconds; the route limit is 300 seconds and the dispatcher request
  timeout is 310 seconds.
- The worker renews its 420-second fenced lease every 120 seconds. Each batch
  and its checkpoint are persisted atomically.
- Retryable provider/network/persistence failures use the existing bounded
  retry policy and 15–300 second backoff with jitter. Expired leases are
  recovered; exhaustion dead-letters the run without deleting its checkpoints.
- Shutdown stops new dispatches and aborts outstanding HTTP requests. If an
  invocation outlives the dispatcher connection, database fencing and lease
  recovery prevent stale writes and preserve the accepted run.
- Each tick may advance verification, Android build, credit settlement, or
  runtime cleanup only through the existing worker's current queue ordering.

## Pause and drain

- **Pause:** stop the Railway dispatcher service. Do not delete queue rows or
  unset secrets to pause it. New production runs remain queued.
- **Drain:** allow active runs to finish, then stop the service. If it is stopped
  during work, expired leases are recovered when the dispatcher resumes.
- **Resume:** start the Railway service. It immediately dispatches a tick, then
  continues on the fixed cadence.
- Verify that any legacy external Cloudflare Worker/Cron trigger is disabled
  before enabling Railway. This repository contains no Cloudflare worker
  configuration, and this runbook does not verify external dashboard state.

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| Railway container exits at startup | Missing/weak `CRON_SECRET`, invalid origin, or invalid `PORT` | Fix Railway variables; never copy service-role or provider secrets into Railway. |
| Tick returns `401` | Secret mismatch or the request reached a non-production Vercel deployment | Set the exact same secret on Railway and Vercel Production; use the production origin. |
| Tick reports `unavailable` | Vercel lacks the service-role key or Supabase URL, or a required schema marker is missing | Check Vercel Production variables and apply the documented migrations. |
| Runs stay `queued` | Railway service is stopped/unhealthy, origin is wrong, or the Vercel deployment is unavailable | Check `/health`, dispatcher logs, Vercel logs, and the production origin. |
| Runs enter `retry_wait` | Retryable provider, timeout, or persistence failure | The worker retries from verified checkpoints; inspect safe run error metadata. |
| Run is dead-lettered | Durable attempt budget exhausted | Resume through the owner workspace; checkpoints are preserved. |
| `capacity_reached` appears | Four Vercel ticks are already active | This is bounded backpressure; existing admission limits remain unchanged. |

No retry or pause deletes an accepted run, checkpoint, or message. No production
Railway deployment, live tick, queue consumption, or end-to-end generation was
verified while preparing this runbook.
