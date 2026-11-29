# Phase 8 — Workload and Capacity Model

Static source audit only. No load test, benchmark, provider call, SQL, migration, deployment or automated check was run. All numeric limits below are configured constants or SQL literals read from source. No measured throughput or cost is claimed.

## 1. Workload model

Measured values: none available in this repository. The only existing arithmetic examples are explicitly labelled non-measurements (`docs/architecture/generation-reliability-audit.md:203-207`).

Variables to replace with staging measurements:
- `A` = incoming admission requests per second.
- `N` = number of distinct owners in the burst.
- `D` = average generation duration per job (bounded by 240 s generation budget; `src/lib/ai/agent.ts:652-658`).
- `P` = provider calls per generation (default run ceiling 12, clamped 4–40; `agent.ts:818-829`).
- `T_in`, `T_out` = average input/output tokens per provider call.
- `F` = average generated files; `S` = average snapshot size.
- `V` = verification rate; `R` = retry rate; `E` = preview activation rate.
- `Q` = provider quota and `C_e2b` = account E2B concurrency (both unknown).

Required measurement source: one staging run per scenario in `PHASE_6_8_STAGING_RUNBOOK.md`, using `generation.usage_summary`, queue stage timestamps and provider attempt records.

## 2. Configured admission and queue capacity

- Per-user backlog: 10 unfinished runs (`supabase/migrations/63_generation_queue_capacity.sql:54-56,134-157`).
- Global backlog: 2,000 unfinished runs (`63:55,151-157`).
- One unfinished run per project (`10_generation_jobs.sql:124`).
- Admission serialized by `pg_advisory_xact_lock('mavly:create_generation_job')` (`63:79`), with a second count check on unfinished-row transitions (`63:206-274`).
- Overload returns `rate_limited` with `retryAfterSeconds: 30`; accepted work is never silently discarded.

Implication: 1,000 simultaneous admissions are feasible only from at least 100 distinct owners (10 each) and below the 2,000 global backlog. They become queued rows, not running generations.

## 3. Execution capacity

- Global execution cap: 8 (`63:301-303,321-330`).
- Per-user execution cap: 2 (`63:302,332-350`).
- Lease: 420 s default, 60–900 s clamp; renewal every 120 s (`src/lib/generation/leases.ts:20-26`).
- One job claimed per claim decision (`63:350`); bounded-fair verification turns in the same worker (`src/lib/generation/scheduling.ts:34-36,52`; `worker.ts:87,339-366`).
- Poller in-flight ticks: 4 default, 8 max (`workers/generation-poller.mjs:24-31,121-132`); tick route budget 300 s (`src/app/api/internal/generation-worker/tick/route.ts:40`).
- Job attempts: default 3, range 1–10 (`16_durable_generation_worker.sql:74,149,155`).

Adding worker replicas above the global cap of 8 does not increase generation execution. It only improves claim latency and resilience.

## 4. Provider capacity

- One streamed `fetch` per attempt (`src/lib/ai/openrouter.ts:177-178,236,268,328-342`).
- Per-call policies: manifest/repair 2 attempts, batch 2 attempts, default 4 (`src/lib/ai/retry.ts:37-43`; `agent.ts:765-807`).
- Run ceiling: 12 default, 4–40 (`agent.ts:818-829`).
- Absolute/idle stream budgets with 20 s finalize reserve (`src/lib/ai/budget.ts:26,33,40-43,58-71,94-98`).
- Exact-model account listing is cached 60 s per credential with in-flight coalescing (`src/lib/ai/provider-model-check.ts:40,280,323`); evidence TTL 90 s (`model-verification.ts:8`).
- No provider-wide concurrency limiter exists in `src/lib/ai/`; 429/quota errors are classified, not locally budgeted (`openrouter-diagnostics.ts:50-53`).

**1,000 simultaneous admissions do not mean 1,000 provider calls.** At most 8 runs execute concurrently; each run is sequential batch work with a 240 s budget and a 12-call default ceiling. Provider quota remains the outer bound and is unmeasured.

## 5. Verification capacity

- Unfinished verification cap: 1/project, 2/user, 8/global (`supabase/migrations/19_runtime_verification.sql:292-296,354-373`).
- Claim deadline 26 min, lease 120 s clamped 30–300 (`19:419-431`).
- One verification job per worker tick, only after 120 s without generation progress (`scheduling.ts:52`; `worker.ts:339-366`).
- Session 22 min, install 5 min, build 8 min, runtime 4 min, health 60 s (`src/lib/sandbox/state.ts:286-289`).
- Repair hard cap 2 (`state.ts:349-358`).

Verification shares the worker with generation; it is a second bounded queue, not a separate capacity pool.

## 6. E2B preview capacity

- Defaults: 2 active/user, 20 active global, 10 creations/hour/user, lifetime 1,800 s, idle 600 s, install 120 s, startup 60 s, create 120 s (`src/lib/runtime-sandbox/config.ts:221-294`).
- Maxima: 5 active/user, 200 active global, 100 creations/window, lifetime 3,600 s, install 420 s, startup 180 s, create 300 s (`config.ts:74-88`).
- The 200 global ceiling is explicitly provisional against an unverified account quota (`config.ts:83-84`); SQL mirrors the caps under advisory lock (`64_runtime_sandbox_hardening.sql:87-146`).
- Cleanup outbox retries up to 900 s backoff, claims at most 5 jobs per 5-minute lease, and sweeps at most 5 provider destroys per bounded batch (`58_runtime_sandbox_cleanup_reliability.sql:408-492`; `service.ts:2267-2284`).
- Reconciler considers at most 10 terminal rows per call, worker passes 2 (`reconciler.ts:29,63-71`; `worker.ts:618-621`).

Preview capacity is independent of generation capacity. Both use the same worker process but different queues and provider budgets.

## 7. Database and storage pressure

- Admission, claim, credits, runtime and hosting use transaction-scoped advisory locks; generation admission and claim each use one global lock (`63:79,321`; `64:96-100`).
- Ready-queue, lease, dead-letter, trace and heartbeat indexes exist (`16:188-205`); verification and cleanup indexes exist (`17:126-144`; `58:54-59`).
- Activity journal: append-only with bounded payloads, but no retention/pruning job found (`80_agent_activity_events.sql:23-85`; `contract.ts:130-131`; `store.ts:22-23`).
- Snapshots: every run writes at least a baseline and a result snapshot, each duplicating the full file set; no pruning job found (`snapshots.ts:198-257`; `run-agent.ts:4385-4402,4431-4455`).
- Supabase clients are per-call/per-request; no configured platform connection pool size exists (`src/lib/supabase/worker.ts:72-97`; `server.ts:45-71`). Customer gateway uses one bounded `pg` client per request, not a pool (`docs/runbooks/managed-backends.md:347-352`).

## 8. Bottleneck ranking

1. Global admission advisory lock and two `count(*)` scans under burst load.
2. Global execution cap 8; more replicas do not raise it.
3. Provider quota unknown and no local provider-wide concurrency budget.
4. Retry amplification: 15–300 s lease backoff, provider 4 attempts, 3 job attempts.
5. Verification sharing the worker with generation.
6. E2B provisional global cap 20 default / 200 max and cleanup drain of ≤5 per sweep.
7. Unbounded activity and snapshot growth.
8. Unmeasured Supabase connection pooling.
9. Production generation blocked by migration 86 and missing Railway evidence (`AGENTS.md:388-390`), so no live capacity observation exists.

## 9. Drain-time formula (not a measurement)

For a burst of `B` accepted jobs and `W` effective execution slots (`W = min(8, worker replicas × in-flight, provider quota)`), a coarse lower bound is `B / W × D`, adjusted for per-user cap 2, retry amplification and verification turns. This is arithmetic from configured constants, not a benchmark. Replace `D` and retry rate with staging measurements before making any claim.
