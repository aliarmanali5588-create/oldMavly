# Generation worker runbook (Railway execution)

Production generation keeps the durable `project_runs` queue and the existing
pipeline. What changed is **where the pipeline executes**: the Railway worker
service now runs it, and Vercel keeps only the platform API and admission.

```text
Railway worker service (one replica, Railway-only execution)
  ├─ MAVLY_WORKER_MODE=runtime (the only accepted value)
  ├─ supervisor starts this app on 127.0.0.1:3100 (not publicly reachable)
  └─ every 60 s (≤ 4 ticks in flight by default)
       GET http://127.0.0.1:3100/api/internal/generation-worker/tick
         Authorization: Bearer <CRON_SECRET>
           └─ recover → claim one run (worker_id `railway-generation-worker`)
                → verify owner → existing pipeline
                → checkpoint / complete / retry / dead-letter / settle
```

There is no remote dispatcher and no AWS, Render or Vercel fallback. A legacy
remote origin or any mode other than `runtime` fails startup.

`project_runs` is the queue; Mavly does not use Supabase `pgmq` or `pg_cron`.
Migration 16's `FOR UPDATE SKIP LOCKED` claim, random lease fencing, bounded
retry and recovery remain authoritative. Multiple ticks work on different jobs;
the database never lets two workers own the same live run. **Still run only one
consumer** — the fence prevents corruption, not double provider spend.

The worker preflight requires generation-worker schema marker 75 and account
restriction marker 49. The exact-model readiness gate also requires migration
68, which stores the Railway worker's model-list outcome for at most 90 seconds.
Migration 71 adds the Railway-only claim proof, fences the database claim
boundary, and retires the legacy AWS publisher and generation-dispatch paths.
Forward-only migration 75 makes the proof comparison fixed-length and advances
the marker to 75. Apply 71 after migration 70 and 75 after the attachment
hardening migration 74 through the normal Supabase process. The worker refuses
claims until both its schema preflight and the claim-proof setup succeed.

## Required configuration (Railway-only)

| Variable | Purpose |
|---|---|
| `MAVLY_WORKER_MODE` | `runtime` |
| `MAVLY_GENERATION_WORKER_EXECUTION` | `runtime`; the tick route refuses a self-hosted process without it |
| `CRON_SECRET` | ≥ 32 random characters, server-only |
| `MAVLY_GENERATION_WORKER_CLAIM_SECRET` | Separate ≥ 32-character Railway-only secret; required by the migration-71 claim RPC |
| `NEXT_PUBLIC_SUPABASE_URL` | Queue endpoint; also needed by `next build` |
| `SUPABASE_SERVICE_ROLE_KEY` | Claim, credits, verification, cleanup |
| `OPENROUTER_API_KEY` | Text and image provider; Railway's key is authoritative for production generation |
| `PORT` | Supervisor `/health` only (Railway-provided) |
| `MAVLY_WORKER_INTERNAL_PORT` | Loopback app port, default 3100 |
| `MAVLY_WORKER_POLL_INTERVAL_MS` | 5 000–300 000, default 60 000 |
| `MAVLY_WORKER_MAX_IN_FLIGHT` | 1–8, default 4 |
| `RAILWAY_PROJECT_ID`, `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_DEPLOYMENT_ID` | Required provider-injected identity; the supervisor and tick reject missing identity |

The fixed claim identity is `railway-generation-worker`; it is not supplied by an
environment variable or request. The database claim RPC additionally requires
the secret proof stored only as a SHA-256 hash in the private
`mavly_private.generation_worker_claim_authorization` table. Migration 75 replaces
the hash comparison with a fixed 64-character XOR accumulation; migration 71 is
not rewritten.

The four Railway IDs are provider-injected environment assertions checked for
presence and format. They are **not** a Railway-issued attestation and cannot by
themselves prove which host is calling. Execution authority is the combination of
the loopback tick gate, the missing `VERCEL_ENV` identity refusal, and the
database-held claim proof. Positive Railway detection also drives worker dispatch
without requiring `VERCEL_ENV`; Vercel production remains an admission source only,
never an execution host.

Generate the secret on a trusted operator workstation, without printing it:

```bash
umask 077
claim_file="$(mktemp "${TMPDIR:-/tmp}/mavly-worker-claim.XXXXXX")"
openssl rand -hex 48 | tr -d '\n' > "$claim_file"
wc -c < "$claim_file"
claim_hash="$(openssl dgst -sha256 -r "$claim_file" | awk '{print $1}')"
printf 'Hash to seed (64 hex chars, not a secret): %s\n' "$claim_hash"
```

The length output must be at least 32 (96 for this command). Copy the file's
contents directly into the Railway service's masked
`MAVLY_GENERATION_WORKER_CLAIM_SECRET` variable; do not `cat` it into a shared
terminal, CI log, repository file or ticket. After applying migration 71, seed
only the hash in a privileged database session:

```sql
insert into mavly_private.generation_worker_claim_authorization (singleton, secret_sha256)
values (true, '<claim_hash_from_above>')
on conflict (singleton) do update
set secret_sha256 = excluded.secret_sha256, updated_at = now();
```

Confirm the marker and that one authorization row exists; the private table is
not readable by `service_role`:

```sql
select public.generation_worker_schema_version();
select singleton, updated_at from mavly_private.generation_worker_claim_authorization;
```

Remove the local secret file after the Railway variable is saved:

```bash
rm -f "$claim_file"
unset claim_hash claim_file
```

If a different secret is already present on Railway or in the database, rotate
both together; a hash produced from a previous secret will fail closed. Do not
configure this secret on Vercel or an AWS/legacy worker. The separate
`CRON_SECRET` continues to authenticate the loopback HTTP tick.

The Railway credential is authoritative for production generation. The
diagnostic uses that credential,
reports only a short fingerprint, checks key authentication, and checks whether
OpenRouter's authenticated user-model listing includes exactly
`deepseek/deepseek-v4.1-flash`. This is a non-generation check; it does not prove a
paid completion. The Railway worker performs it before every claim, and the text
adapter repeats the check before each paid request. Vercel holds no generation
worker credential and cannot execute or diagnose this route.

Also copy the values for every generation-side feature the cohort uses. The
service must **not** receive `RAILWAY_API_TOKEN`, `RAILWAY_WORKSPACE_ID`,
`CLOUDFLARE_API_TOKEN`, `NEON_API_KEY`, or any customer credential.

The tick client accepts only an exact loopback literal. A legacy remote origin or
any non-`local` client mode fails at startup; it never follows redirects and never
logs the secret.

The scheduler is work-conserving: after a tick that actually processed a job, it
refills the freed slot immediately instead of waiting for the next poll. An empty
queue or an unavailable/errored worker still waits the full interval, so a broken
deployment never hot-loops. The database claim (`FOR UPDATE SKIP LOCKED`, plus the
per-user and global execution caps from migration `63`) remains the concurrency
authority; the poller only decides when to look for the next ready job.

### Railway service setup

1. Create **one** Railway service from this repository with Config-as-Code
   `railway.generation-worker.json` (Dockerfile `workers/Dockerfile`), but keep it
   stopped until the cutover steps below are complete.
2. Stop/scale down every other generation dispatcher. Review Railway, Vercel,
   Supabase `pg_cron`, Cloudflare and AWS worker schedules; migration 71 removes
   the known in-repository database paths but cannot disable an unknown external
   scheduler.
3. Apply migration 71 after migration 70, then forward-only migration 75 after
   74; confirm `select public.generation_worker_schema_version();` returns `75`.
4. Generate a new ≥32-character claim secret, set
   `MAVLY_GENERATION_WORKER_CLAIM_SECRET` on Railway only, and seed its SHA-256
   hash using the privileged SQL above.
5. Set the remaining variables above, then deploy. The image builds the app; the supervisor
   starts it on loopback and exposes only `/health` on `$PORT`.
6. Confirm `/health` is 200 and logs show `generation_worker.next_ready`,
   `generation_worker.started` with `mode: runtime`, and
   `generation_worker.tick_finished`.
7. Confirm no other generation worker is running. The Vercel tick route may stay
   deployed for other platform reasons, but it refuses every Vercel process and
   is not a fallback execution target.

`/health` is a liveness check: it proves the supervisor is alive and the loopback
app answered recently. It is **not** proof that Supabase, OpenRouter or the queue
is healthy. Use the CRON-authenticated `/api/internal/generation-worker/provider-check`
on the Railway loopback route for runtime identity, credential fingerprint,
authentication, and exact-model listing outcome; use the authenticated admin
queue view and logs for queue state.

## Deployment and rollback

Deploy Railway-only (details in `docs/migration/GENERATION_WORKER_MIGRATION.md`):

1. Stop/scale down any other dispatcher before starting the Railway worker.
2. Deploy with `MAVLY_WORKER_MODE=runtime` and
   `MAVLY_GENERATION_WORKER_EXECUTION=runtime`, all four Railway runtime IDs,
   and the Railway-only claim secret; do not configure a legacy remote origin.
3. Queue one internal test generation and confirm the run, provider usage,
   snapshot and credit behaviour are unchanged.

Rollback is operational only: restart or stop/scale the single Railway service.
Expired leases are recovered and verified checkpoints are preserved on resume.
No generation job is redirected to Vercel, AWS or Render, and no queue row is
edited.

Migration 71 is forward-only for application compatibility: it revokes direct
service-role access to `claim_generation_job`, requires the Railway-only proof,
and removes the legacy AWS dispatch functions. Rolling back application code
therefore pauses worker claims until the matching Railway-aware version is
restored; do not re-grant the old RPC or restore an AWS dispatcher.

Migration 71 also retires Mavly's AWS frontend publication and unpublish RPCs
while preserving their tables and historical rows. It cannot remove an
already-published external AWS site, S3 object or CloudFront route. AWS
unpublish now fails explicitly without changing the saved deployment state;
operators must confirm and remove any remaining external AWS resources in the
AWS account. Do not mark an AWS deployment as removed based only on Mavly's
historical row.

## Local development and previews

Local development and Vercel Preview deployments execute generation inline
through the existing `after()` path. They need no worker variables. The tick
route refuses every Vercel process, including Vercel Production; a self-hosted
process is admitted only when `MAVLY_GENERATION_WORKER_EXECUTION=runtime` and
`NODE_ENV=production` are set and the four Railway runtime IDs are present.

## Bounds, retries and recovery

- Each tick claims at most one job. The generation budget is 240 s and is
  unchanged by self-hosting; if it ends mid-run the run returns to `retry_wait`
  with verified checkpoints and the next tick resumes it.
- Migration 71 clears every in-flight worker lease because a stored worker ID
  cannot prove which host acquired it. It returns the same runs to `retry_wait`;
  run IDs and verified checkpoints remain intact. Inline runs are not changed.
- The worker renews its 420 s fenced lease every 120 s. Batches and checkpoints
  are persisted atomically.
- Retryable failures use the bounded 15–300 s backoff with jitter. Expired leases
  are recovered; exhaustion dead-letters without deleting checkpoints.
- Shutdown stops new dispatches, aborts in-flight requests, stops the app
  (`SIGTERM`, then `SIGKILL` after 15 s) and exits; a 25 s forced exit is a
  backstop. Database fencing and lease recovery protect any run that outlives the
  process.
- The supervisor restarts a crashed app with capped backoff (1 s → 30 s, max 5),
  then exits non-zero for Railway's `ON_FAILURE` restart policy.
- **Fair ordering.** A tick claims one generation job first. When the oldest
  claimable verification in the deployment cohort has gone
  `VERIFICATION_STARVATION_BOUND_MS` (120 s) without progress, the tick advances
  one verification instead and does not claim generation in that tick. The wait
  is derived from the row's own `updated_at` (written by claim, renew, release
  and stage notes), so it survives worker restarts and every worker instance
  reads the same evidence; an unreadable head keeps generation first. The
  decision is logged as `generation.scheduler.turn` with `status`
  (`generation` / `verification`), `reason` and `queueLagMs`. This changes which
  queue a tick advances — never how many jobs it claims, and never a capacity
  cap. A verification turn that finds nothing hands the tick to generation only
  when it used at most 30 s, leaving room for the 240 s generation budget inside
  the 300 s route; otherwise the tick ends and the next one retries.
- One tick may advance an Android build, credit settlement or runtime cleanup
  only through the existing queue ordering.

## Pause and drain

- **Pause:** stop/scale the Railway worker service to zero. Do not delete queue
  rows or unset secrets. New production runs stay queued.
- **Drain:** let active runs finish, then stop. Expired leases recover on resume.
- **Resume:** start the service; it dispatches immediately, then on the cadence.
- Confirm no legacy external trigger (Cloudflare Worker/Cron, other Railway
  dispatcher) is enabled. This repository contains none; external dashboard state
  is not verified here.

## Host-side provider key verification

The admin health page checks whichever server answered the admin request (usually
Vercel). It cannot prove the Railway worker's copy is valid, and the internal
worker diagnostic now refuses every Vercel process. Diagnose only the Railway
worker. The diagnostic reports the credential state, a non-reversible SHA-256
fingerprint and the result of a bounded, non-billable `GET /api/v1/key`; it never
returns the key.

**Railway worker — registered endpoint on the worker's own HTTP server.** The
supervisor registers the exact `GET /provider-check` path next to `/health` and
proxies it to the loopback Next.js route with the worker's own environment:

```bash
curl -sS -H "Authorization: Bearer $CRON_SECRET" \
  "https://<railway-worker-host>/provider-check"
# or, from inside the service:
curl -sS -H "Authorization: Bearer $CRON_SECRET" \
  "http://127.0.0.1:${PORT:-8080}/provider-check"
```

The same diagnostic is also reachable directly on the loopback app (which is what
the health endpoint proxies):

```bash
curl -sS -H "Authorization: Bearer $CRON_SECRET" \
  "http://127.0.0.1:${MAVLY_WORKER_INTERNAL_PORT:-3100}/api/internal/generation-worker/provider-check?expectFingerprint=sha256:564d9db6458f"
```

`sha256:564d9db6458f` is the operator-provided value associated with the
investigated `User not found` report. Replace it only with a separately verified
expected fingerprint for a different incident. Read:

- `data.runtime.kind` = `railway` and a non-null `data.runtime.identity` bound to
  the Railway project/environment/service/deployment;
- `data.credential.state` = `configured`;
- `data.credential.fingerprint` equals the expected fingerprint and
  `data.fingerprintMatches` = `true` when it is supplied;
- `data.check.status` = `valid` and `data.modelAccess.status` showing exact
  `deepseek/deepseek-v4.1-flash` availability.

A matching fingerprint proves only that the same value is deployed, not that the
key is valid or that a paid completion will succeed. Before the loopback app has
answered, the proxy returns `503 NEXT_NOT_READY`; never treat a Vercel response as
worker evidence.

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| Container exits at startup | Missing/weak `CRON_SECRET`, missing `MAVLY_GENERATION_WORKER_EXECUTION`, missing/short `MAVLY_GENERATION_WORKER_CLAIM_SECRET`, invalid `PORT`/internal port, or Next binary missing | Fix variables; never copy control-plane secrets into this service |
| `generation_worker.startup_failed` reason `worker_claim_secret_missing` | `MAVLY_GENERATION_WORKER_CLAIM_SECRET` is absent or shorter than 32 characters on Railway | Provision the secret and matching database hash with the procedure above; do not bypass the proof check |
| Tick `unavailable` reason `worker_claim_not_provisioned` (database error `WORKER_CLAIM_NOT_CONFIGURED`) | Migration 71 is applied, but no hash is seeded in `mavly_private.generation_worker_claim_authorization` | Seed the SHA-256 hash of the exact Railway secret in a privileged database session |
| Tick `unavailable` reason `schema_outdated` | Migration 75 not applied or marker below 75 | Apply migration 75 through the approved process, then restart the worker |
| Healthy process, every tick `401` | Marker or `NODE_ENV` wrong, secret mismatch, or the app started without the marker | Set `MAVLY_GENERATION_WORKER_EXECUTION=runtime`, `NODE_ENV=production`, and one exact `CRON_SECRET` |
| `/health` 503 | App not ready, stopping, or no activity for 10 min | Check `generation_worker.next_*` logs and the loopback port |
| Logs show `next_not_ready` | Build output or env missing, or the app failed to bind | Inspect app stderr; confirm the image built and `NEXT_PUBLIC_*` values were present at build |
| Runs stay `queued` | Worker stopped/unhealthy, or schema preflight `unavailable` | Check `/health`, startup logs and migrations 16/32/49/71/75 |
| Tick `unavailable` | Supabase credentials or schema marker missing | Fix worker variables/migrations |
| Runs enter `retry_wait` | Retryable provider/timeout/persistence failure | Bounded retries resume from checkpoints; inspect safe run error metadata |
| Chat completion returns HTTP 401 while `/provider-check` succeeds | The key check validates `/api/v1/key`, not the specific chat-completion response path | Inspect the failure-only `generation.provider_response_diagnostic` event for model, phase, sanitized error and allowlisted response-origin headers. An OpenRouter-specific request ID can be correlated with OpenRouter support/activity; `server`, `via` and generic request IDs are clues, not proof of origin. Missing IDs do not establish that an intermediary generated the response. |
| Run dead-lettered | Attempt budget exhausted | Owner resumes from the workspace; checkpoints preserved |
| `capacity_reached` | `MAVLY_WORKER_MAX_IN_FLIGHT` slots busy | Bounded backpressure. This is worker-slot saturation, not admission: the database backlog and the 2/user · 8-global execution caps remain authoritative |
| Runs stay `queued` behind a large backlog | Worker slots are all executing | Expected bounded drain; raise `MAVLY_WORKER_MAX_IN_FLIGHT` (≤ 8) only with provider quota headroom. Migration `63` is what allows the backlog to exist |
| `generation.scheduler.turn` keeps reporting `verification_starvation` | Verification rows are waiting behind generation, or the head row cannot be claimed | Expected bounded fairness for a real backlog; if it repeats while verification looks idle, inspect for an unclaimable row (provider mismatch, cohort removal, schema marker) |
| `next_exited` repeats | App crash loop | Inspect stderr; the supervisor stops after 5 restarts so Railway can replace the container |

No retry, pause or rollback deletes an accepted run, checkpoint or message.

## Verification status

No Railway deployment, container start, `next build`, loopback probe, live tick,
OpenRouter fingerprint comparison or end-to-end generation was executed while
producing this change. Typecheck, lint, tests and build are human-run per
`AGENTS.md`.
