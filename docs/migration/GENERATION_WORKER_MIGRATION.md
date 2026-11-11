# Generation worker migration — Vercel tick → Railway execution

**Status: implemented in code; not live-verified.** No Railway deploy, npm
install, `next build`, tick, or generation run was executed while producing this
change (`AGENTS.md` forbids agent-run verification).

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

### Legacy mode is preserved

`MAVLY_WORKER_MODE=remote` (or `MAVLY_GENERATION_WORKER_ORIGIN` without a mode)
keeps the old topology working, because the Vercel tick route is unchanged except
for one extra authorized-host branch. That is the rollback path.

## What changed

| File | Change |
|---|---|
| `workers/supervisor.mjs` | **New.** Runs the Next.js **standalone server** on loopback, waits for readiness, supervises the child process, drives bounded ticks, serves `/health`, handles `SIGTERM` |
| `workers/generation-poller.mjs` | Rewritten as a reusable tick client with `local` (loopback) and `remote` (legacy HTTPS) modes; metrics counters; still runnable standalone for remote mode |
| `workers/Dockerfile` | Multi-stage build; ships the traced standalone server + `.next/static` + `public`; non-root; `CMD node workers/supervisor.mjs` |
| `railway.generation-worker.json` | Same Dockerfile builder; health check `/health`, 60 s timeout |
| `.dockerignore` | **New.** Keeps `.env*`, `.next`, `node_modules`, tests and git out of the image |
| `src/app/api/internal/generation-worker/tick/route.ts` | Authorizes either Vercel production (unchanged) or an explicitly declared self-hosted runtime; still requires the constant-time bearer secret |
| `src/lib/generation/worker-config.ts` | Adds `MAVLY_GENERATION_WORKER_EXECUTION` and `isSelfHostedWorkerExecution`; admission behavior unchanged |

No migration is required for this change. The queue, lease, checkpoint, retry,
credit and snapshot schema are untouched.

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

Run **one** generation-execution service:

- `MAVLY_WORKER_MODE=runtime` → this service executes. It must not also point at
  a Vercel tick.
- `MAVLY_WORKER_MODE=remote` → this service only dispatches to Vercel; it starts
  no app.

Before switching to `runtime`, stop/scale away any other Railway dispatcher.
The database fence prevents corruption, but two live consumers double provider
spend and make credit/usage reconciliation confusing.

## Required Railway worker variables

Core: `RAILWAY`-owned? No — these belong to the worker service:

| Variable | Required | Notes |
|---|---|---|
| `MAVLY_WORKER_MODE` | yes (`runtime`) | `remote` is legacy |
| `MAVLY_GENERATION_WORKER_EXECUTION` | yes (`runtime`) | Route refuses a self-hosted process without it |
| `CRON_SECRET` | yes | ≥ 32 random chars; server-only |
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

1. Apply the documented platform migrations (none are new for this change) and
   confirm schema markers required by the worker (16 → 32, 49, and any enabled
   phase's marker).
2. Create/replace the Railway generation service from this repository with
   Config-as-Code `railway.generation-worker.json`.
3. Set variables with `MAVLY_WORKER_MODE=remote` first, plus
   `MAVLY_GENERATION_WORKER_ORIGIN` and the legacy secrets. Deploy and confirm
   `/health` and `generation_worker.started` — this proves the image and network
   path without changing execution.
4. **Stop any other dispatcher.** Confirm `project_runs` is not being claimed by
   two services.
5. Change `MAVLY_WORKER_MODE=runtime`, set
   `MAVLY_GENERATION_WORKER_EXECUTION=runtime`, and remove
   `MAVLY_GENERATION_WORKER_ORIGIN` from this service. Redeploy.
6. Confirm logs: `generation_worker.next_ready`, `generation_worker.started`
   (`mode: runtime`), then `generation_worker.tick_finished`.
7. Queue one test generation for an internal project. Confirm: the run row
   advances through its normal stages, provider usage is recorded, the workspace
   receives files, a credit hold (if enabled) settles or releases exactly as
   before, and no second attempt appears.
8. Leave the Vercel tick route deployed but unused. It is the rollback path.

## Rollback

Set `MAVLY_WORKER_MODE=remote`, restore `MAVLY_GENERATION_WORKER_ORIGIN` to the
Vercel production origin, remove `MAVLY_GENERATION_WORKER_EXECUTION`, and
redeploy — or scale the worker service down and start the previous dispatcher.
Existing leases expire and are recovered; checkpoints are preserved. No queue
row is edited.

## Unverified

- No Railway build, container start, `next build`, loopback readiness probe,
  tick, or generation was executed.
- The runtime-mode authorization branch and `MAVLY_WORKER_MAX_IN_FLIGHT` parsing
  are covered only by static inspection.
- The production Vercel tick, the legacy dispatcher and the new supervisor have
  never run simultaneously in a test.
- A human must run typecheck, lint, tests and build before merge.
