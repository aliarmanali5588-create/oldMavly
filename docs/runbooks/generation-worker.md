# Generation worker runbook (Vercel Cron)

**Current architecture.** The durable `project_runs` queue is consumed by a
bounded Vercel Cron invocation. There is no long-lived worker host, no Render
Blueprint, no Cloudflare scheduler and no AWS resource.

## What runs

```text
vercel.json
  └─ cron "* * * * *"
       └─ GET /api/internal/generation-worker/tick
            ├─ Authorization: Bearer $CRON_SECRET (constant-time, required)
            └─ runGenerationWorkerOnce()
                 recover expired leases → claim one job → verify owner
                 → runAgent (240 s generation budget, lease fenced)
                 → complete / fail / retry / dead-letter
```

One invocation handles **one** generation job. Verification, Android builds and
the credit sweep share an otherwise-empty tick, one stage per tick.

## Why it is bounded and resumable

- The generation pipeline's own budget is 240 s. The route allows 300 s.
- Every batch is written and checkpointed in one transaction.
- A run that cannot finish returns to `retry_wait` with its verified checkpoints;
  the next cron tick claims it and generates only the remaining paths.
- Leases, retries, dead letters, cancellation and credit settlement are unchanged
  from migration 16/31/32.

A tick is **not** a deployment, a QA pass or a completed generation. It is one
bounded step of a durable job.

## Required configuration

| Variable | Where | Purpose |
|---|---|---|
| `CRON_SECRET` | Vercel (server) | Authenticates the cron request. Missing → 401, nothing runs. |
| `SUPABASE_SERVICE_ROLE_KEY` | Vercel (server) | Claims, worker writes, owner re-verification. |
| `NEXT_PUBLIC_SUPABASE_URL` | Vercel | Supabase project URL. |
| `OPENROUTER_API_KEY` | Vercel (server) | Provider calls made by the generation pipeline. |

Production dispatch is automatic when `NODE_ENV=production` and
`VERCEL_ENV=production`. Local development and preview deployments keep the
inline `after()` path.

## Health checks

1. `GET /api/internal/generation-worker/tick` without the bearer header → `401`.
2. With the header and an empty queue → `{"ok":true,"data":{"status":"empty"}}`.
3. `/adminsh/system-health` shows **Generation Worker Queue** as
   `not_configured` when the service-role key is missing.

## Pause and drain

- **Pause:** remove or comment the cron entry in `vercel.json` and redeploy, or
  unset `CRON_SECRET` so every invocation is refused. Runs already admitted stay
  `queued`/`retry_wait`; nothing is deleted.
- **Drain before a migration:** let the queue reach zero, then pause.
- **Resume:** restore the schedule/secret and redeploy. Expired leases are
  recovered automatically.

## Capacity

One job per tick and the existing admission caps (2 per user, 8 global unfinished)
are the concurrency control. A 60-second schedule gives at most one new attempt
per minute; a large generation spanning several 240 s windows takes several
ticks. Do not raise the admission caps to claim higher concurrency.

⚠️ **Attempt windows are bounded by `project_runs.max_job_attempts` (default 3).**
A run that cannot finish within three bounded windows is dead-lettered with its
checkpoints intact; the owner can resume it manually. Raising the column is an
explicit operator decision, not something the worker does automatically.

## Troubleshooting

| Symptom | Likely cause | Action |
|---|---|---|
| Tick returns `401` | `CRON_SECRET` unset or header mismatch | Set the variable; Vercel sends it automatically for cron. |
| Tick returns `unavailable` | Service-role key or Supabase URL missing | Fix the server environment. |
| Runs stay `queued` | Cron not deployed, schedule removed, or deployment not production | Check `vercel.json` and the deployment environment. |
| Runs oscillate `retry_wait` | Provider timeout, truncation or a provider outage | Inspect `error_code`/`error_summary`; the budget shrinks scope rather than repeating the same request. |
| Run dead-lettered | Attempt budget exhausted | Resume manually from the workspace; checkpoints are preserved. |

No run, checkpoint or message is deleted by a retry or a pause.
