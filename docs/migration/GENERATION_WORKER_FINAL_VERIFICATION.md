# Generation worker — final verification

**Status: code complete; NOT deployed and NOT runtime-verified.** No Railway
credential exists in this environment, and `AGENTS.md` forbids agent-run builds,
servers and tests.

## What already exists (implemented earlier, unchanged here)

| Piece | File |
|---|---|
| Railway service definition (Dockerfile builder, `/health`, 60 s) | `railway.generation-worker.json` |
| Multi-stage image shipping the standalone Next.js server, non-root | `workers/Dockerfile` |
| Supervisor: loopback app, readiness, child restarts, bounded ticks, graceful shutdown | `workers/supervisor.mjs` |
| Tick client: loopback-only target, metrics, bounded concurrency | `workers/generation-poller.mjs` |
| Route authorization: explicit self-hosted runtime marker only; all Vercel processes refused | `src/app/api/internal/generation-worker/tick/route.ts` |
| Execution marker + config + explicit `railway-generation-worker` identity | `src/lib/generation/worker-config.ts` |

Execution flow:

```text
Vercel platform API → Supabase project_runs (durable admission)
  → Railway supervisor → loopback tick (Bearer CRON_SECRET)
    → existing worker: recover → claim → verify owner → pipeline → checkpoint
      → complete / retry / dead-letter / credits
```

## Why deployment did not happen

- No `RAILWAY_API_TOKEN` / workspace, no Supabase service-role key, no OpenRouter
  key, and no Railway service to deploy into.
- The image has never been built here; `next build` and a container start are
  prohibited to this agent.
- Claiming a live generation would require production Supabase data.

## Exact deployment steps (operator)

1. Confirm migrations 16, 32 and 49 are applied (worker preflight refuses
   otherwise).
2. Create **one** Railway service from this repository with Config-as-Code
   `railway.generation-worker.json`.
3. Set variables before the first build (they are needed at build time for
   `NEXT_PUBLIC_*`):
   `MAVLY_WORKER_MODE=runtime`, `MAVLY_GENERATION_WORKER_EXECUTION=runtime`,
   `CRON_SECRET`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`,
   `OPENROUTER_API_KEY`, plus the generation-side feature flags/keys the cohort
   uses.
4. Deploy. Confirm `/health` returns 200 and logs show
   `generation_worker.next_ready`, `generation_worker.started` (`mode: runtime`),
   and `generation_worker.tick_finished`.
5. Confirm no other dispatcher is running (single consumer).
6. Queue one internal test generation. Verify the run advances, provider usage is
   recorded, files persist, checkpoints exist, and a credit hold settles or
   releases exactly once.
7. Restart the service mid-run. Verify the lease expires and the next tick
   resumes from checkpoints with no duplicate finalization.

## Verification checklist (all unchecked)

- [ ] Image builds; standalone server present
- [ ] Container runs as non-root
- [ ] Loopback readiness probe succeeds
- [ ] Railway health check goes green
- [ ] Supabase connection and schema preflight succeed
- [ ] Job claimed with a fenced lease
- [ ] OpenRouter request succeeds
- [ ] Files/checkpoints persisted
- [ ] Credit settlement correct
- [ ] Cancellation and retry observed
- [ ] Restart recovery observed
- [ ] No duplicate execution

## Rollback

There is no Vercel execution rollback: the remote dispatcher and remote origin
were removed, and the tick route refuses every Vercel process. Recovery is
operational only — stop and restart the Railway service, or scale it down to
pause. Expired leases are recovered and verified checkpoints are preserved; no
queue row is edited and no generation job is redirected to another host.
