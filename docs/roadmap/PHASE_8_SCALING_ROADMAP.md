# Phase 8 — Staged Scaling Roadmap

Static design only. No stage has been load-tested. Do not raise concurrency limits without measured evidence and a safety analysis.

```plantuml
@startuml
actor User
participant "Next.js API" as API
queue "project_runs\nbacklog 10/user, 2000 global" as Queue
participant "Railway worker\n8 global, 2/user" as Worker
participant "OpenRouter\nquota unknown" as Provider
queue "verification\n8 global" as Verify
queue "E2B cleanup outbox" as Cleanup
database "Supabase" as DB

User -> API : admission (advisory lock)
API -> DB : create_generation_job
API -> Queue : accepted run
Worker -> Queue : fenced claim (advisory lock)
Worker -> Provider : <=12 attempts/run
Worker -> DB : checkpoints + snapshot
Worker -> Verify : handoff (worker + changed + ready)
Verify -> Verify : build -> runtime -> health
User -> API : runtime ensure
API -> Cleanup : sandbox lifecycle
Cleanup -> Cleanup : bounded retries
@enduml
```

## Stage A — Current architecture baseline

- Prerequisites: migrations and worker evidence in staging.
- Capacity: 8 execution slots, 2/user, backlog 10/user and 2,000 global.
- Monitoring: queue lag, claim failures, provider attempts, usage summary, cleanup backlog.
- Rollback: restore previous app/worker version; no schema rollback assumed.

## Stage B — 10–50 concurrent admissions

- Prerequisites: Stage A evidence, one synthetic-provider load run.
- Worker: current replicas; do not raise caps.
- Provider: mock only for infrastructure test.
- Database: watch admission lock wait and unfinished-row counts.
- E2B: optional single preview.
- Rollback: stop load, drain backlog, revert app version if defect appears.

## Stage C — 100–250 concurrent admissions

- Prerequisites: Stage B pass, measured admission latency and queue lag.
- Worker: add replicas only for resilience/claim latency; global cap stays 8.
- Provider: confirm quota with developer before any real calls.
- Database: consider index/lock review only if measured contention appears; no speculative migration.
- E2B: keep default 20 active global cap until account quota is verified.
- Rollback: lower admission rate; preserve accepted jobs.

## Stage D — 500 concurrent admissions

- Prerequisites: measured drain time at Stage C, provider quota headroom, DB connection evidence.
- Worker: 8 execution slots remain unless a capacity analysis justifies raising the SQL cap; that requires developer approval and a migration.
- Provider: local concurrency budget may be needed if 429s appear; no model/provider change.
- Database: evaluate a counter table or materialized backlog counts only with measured lock contention; migration required.
- E2B: verify account quota before raising the provisional 200 max.
- Rollback: reduce admission rate, pause nonessential verification/preview.

## Stage E — 1,000 concurrent admissions

- Prerequisites: all earlier stages passed with measured evidence; ≥100 distinct owners; backlog below 2,000.
- Capacity: 1,000 accepted jobs, not 1,000 provider calls. Drain governed by 8 slots, 240 s per job and provider quota.
- Worker: horizontal replicas for availability, not concurrency above the SQL cap.
- Provider: quota and cost model must be verified by the developer.
- Database: measured connection pool and lock behavior required.
- E2B: preview capacity modeled independently; cleanup backlog alerting required.
- Rollback: stop admissions, let queue drain, scale workers only within existing caps.

## Cross-stage invariants

- No silent job loss.
- No duplicate execution, finalization, settlement or assistant message.
- Lease fencing and attempt ceilings preserved.
- Verification and preview success kept separate from generation success.
- No new model, provider, fallback or multi-agent execution.
- No concurrency increase without measured evidence and developer approval.

## Not verified

No stage has been executed. 1,000-request readiness is NOT VERIFIED and must not be claimed.
