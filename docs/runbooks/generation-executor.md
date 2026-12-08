# Generation executor: the two ways to make a run actually execute

**Status:** the durable worker is code-complete and **not deployed**. Until one of
the two paths below is taken, a production launch either refuses at admission or
parks a run in a queue nothing drains.

This document exists because "no executor" must never be a silent state. Read the
first section, pick a path, and the product generates sites.

---

## What "no executor" looks like from the outside

A production launch (`NODE_ENV=production` and `VERCEL_ENV=production`) sets
`dispatch_mode = 'worker'` on the run. The inline path is then deliberately
skipped — `src/lib/mavly/api.ts` only starts `runAgent` when
`run.dispatch_mode !== "worker"`.

So with no worker running there are exactly two outcomes:

| Admission gate | Result |
|---|---|
| fails | `503 MODEL_UNAVAILABLE` before any project exists |
| passes | the run is admitted, nothing claims it, the owner is offered "resume", and resume re-queues into the same empty queue |

The second outcome is the one that reads as "zero websites generated": the UI
spins, the run goes stale, and every retry repeats it.

**A1 already prevents the silent version.** `executorBlock()` in
`src/lib/mavly/api.ts` probes for a live worker before admitting or resuming a
worker-dispatched run, and refuses with `503 EXECUTOR_UNAVAILABLE` and a sentence
an operator can act on. So today the failure is honest. This document is how to
stop seeing it.

### The probe must not depend only on run history

A queue can only prove a worker is alive while runs keep arriving. If admission
is refused because the queue has been quiet for ten minutes, no new run can
create a fresh trace, so a **healthy but idle** worker is declared absent
forever. That is a self-locking probe, not evidence of a dead worker.

`executorBlock()` therefore accepts the worker's own **fresh model-verification
record** (migrations 68/86, written by the Railway worker on every tick before it
claims, 90-second TTL) as primary proof of a live executor, and uses the run
trace as the fallback for a worker whose long job let the 90-second record age
out. In a production launch this record is already required by the
`MODEL_UNAVAILABLE` gate, so a launch that reaches `EXECUTOR_UNAVAILABLE` now
means the worker stopped refreshing that record — not merely that the queue was
quiet.

---

## Path A — deploy the durable worker (the architecture)

This is the real fix. Follow `docs/migration/GENERATION_WORKER_FINAL_VERIFICATION.md`
for the step-by-step; the shape is:

1. **Migrations, in this order.** `68` → `69` → `86` (model verification), then
   `71` → `75` (worker identity and constant-time claim proof). Migration 71
   advances the worker marker and returns every active lease to `retry_wait`; it
   must not be applied by an agent.
2. **Seed the claim-secret hash** through a privileged database session. The
   plaintext secret never enters the database.
3. **Create one Railway service** from this repository with Config-as-Code
   `railway.generation-worker.json`.
4. **Set the worker variables before the first build** (they are needed at build
   time for `NEXT_PUBLIC_*`):
   - `MAVLY_WORKER_MODE=runtime`
   - `MAVLY_GENERATION_WORKER_EXECUTION=runtime`
   - `MAVLY_GENERATION_WORKER_CLAIM_SECRET` (≥ 32 characters)
   - `CRON_SECRET`
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `SUPABASE_SERVICE_ROLE_KEY`
   - `OPENROUTER_API_KEY`
5. **Deploy and confirm** `/health` returns 200 and the logs show
   `generation_worker.next_ready`, `generation_worker.started` with
   `mode: runtime`, and `generation_worker.tick_finished`.
6. **Confirm no second dispatcher is running.** One consumer only.
7. **Queue one internal test generation** and verify the run advances, provider
   usage is recorded, files persist, checkpoints exist, and the credit hold
   settles or releases exactly once.
8. **Restart the service mid-run** and verify the lease expires and the next tick
   resumes from checkpoints with no duplicate finalization.

### Why this path is worth the effort

The worker is the only executor that can finish a large project reliably. It gets
a **570 s** generation budget inside a 600 s container tick
(`workerGenerationBudgetMs(0)`), which is the only budget the pipeline's own
per-phase caps actually fit (see the arithmetic below).

---

## Path B — the documented stopgap: run inline in production

Set **one** variable on the production deployment:

```
MAVLY_GENERATION_INLINE_FALLBACK=1
```

`dispatchModeForProject` (`src/lib/generation/worker-config.ts`) then returns
`inline` in production, and the request's own `after()` continuation executes the
run instead of queueing it.

This deployment then executes the run, so it must also hold a usable
`OPENROUTER_API_KEY` (admission refuses with `BACKEND_NOT_CONFIGURED` otherwise),
and it is deliberately exempt from the Railway-only `MODEL_UNAVAILABLE` evidence
gate — requiring the down worker's verification record would make the fallback
impossible in exactly the outage it exists for.

### What you get

- Sites generate on day one with no Railway service, no claim secret and no new
  migrations.
- A run that exceeds the function limit is **interrupted and resumable**, not
  lost: completed batches are checkpointed, `GENERATION_TIMEOUT` is classified
  retryable, and the owner's resume button re-drives the run inline
  (`resumeRun` + `after(runAgent)`).

### What it costs — read this before choosing it

⚠️ **An inline run cannot fit a full website in one pass.** The route is capped
at `maxDuration = 300` (`src/app/api/vcaas/[...path]/route.ts`), and the inline
generation budget is `GENERATION_BUDGET_MS = 240_000`. The pipeline's own floors
are:

```
manifest 60 s + 3 × batch 150 s + preview 60 s = 570 s required
inline budget                                    = 240 s
shortfall                                        = 330 s
```

(`checkPipelineFitsBudget` treats **3** batches as the minimum, not 2 — that is
its own default and the number the worker asserts against.)

That shortfall is real and it is the reason the worker exists. In practice:

- A **small site** (1–2 batches) finishes inline.
- A **real site** (15–30 files at `MAX_BATCH_FILES 8`, so 3–5 provider calls)
  exhausts the budget, checkpoints what it has, and needs **one resume** to
  finish. The inline path allows exactly one automatic continuation
  (`MAX_INLINE_RECOVERY_ATTEMPTS = 1`) when at least
  `MIN_INLINE_RECOVERY_WINDOW_MS` (90 s) remains; beyond that the owner resumes.

So Path B is honest and functional, but a large project takes two invocations
instead of one. It is a stopgap, not the architecture.

### Do not "fix" the shortfall by raising `GENERATION_BUDGET_MS`

The 240 s value is derived from a platform-enforced 300 s function limit. Raising
it does not buy time; it makes the run overrun the route and get killed with less
saved. The only real fix is Path A, or reducing the work per run (which A6 already
did by removing the required `preview.html` batch).

---

## The budget arithmetic, in one place

| Path | Ceiling | Generation budget | Required by pipeline | Fits? |
|---|---|---|---|---|
| Durable worker | 600 s container tick | 570 s | 570 s | ✅ exactly fits, 0 s shortfall |
| Inline (`after()`) | 300 s route `maxDuration` | 240 s | 570 s | ❌ short by 330 s |

The worker row is verified by `checkPipelineFitsBudget`, which the worker runs at
startup and reports as `pipeline_budget_shortfall` when it does not fit
(`src/lib/generation/worker.ts`). The inline row is why the stopgap above is
described as degraded.

---

## How to tell which path a deployment is on

Read the run row:

```sql
select dispatch_mode, stage, lease_token, next_attempt_at, error_code
from project_runs
order by created_at desc
limit 20;
```

| What you see | Meaning |
|---|---|
| `worker` + `queued`/`retry_wait` + `lease_token is null` | worker-dispatched, nothing claiming → Path A is missing |
| `inline` + `failed` + `GENERATION_TIMEOUT` | Path B, budget exhausted, resumable |
| `inline` + `completed` | Path B, finished in one pass |
| `worker` + `running` + `lease_token` set | Path A is live and working |

That single query settles the executor question in about thirty seconds.
