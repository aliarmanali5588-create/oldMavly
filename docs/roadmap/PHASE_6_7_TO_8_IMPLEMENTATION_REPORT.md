# Mavly — Phase 6.7 to Phase 8 Implementation Report

Date: 2026-11-29  
Branch at start: `main`  
HEAD at start: `3a684d5` (`feat(runtime): implement sandbox reconciliation via idempotency keys`)  
Working tree at start: clean  
Working tree at end: modified by this task only; no commit, push, deployment, SQL execution or migration application.

## 1. Executive summary

The permitted source-level work for Phases 6.7 through 8 is complete. The roadmap is **partially completed / developer-blocked**: source hardening, audits, runbooks, staging procedures and capacity design were delivered, but no live staging or production evidence exists.

What improved:
- Added structured observability for previously silent generation, verification and sandbox-cleanup failure paths using existing allowlisted fields and existing event names.
- Added a pre-read body-size guard to the public generated-app gateway.
- Produced a complete AI expenditure audit, operational runbook, validation matrix, migration/Railway/E2B checklists, staging runbook, backend capability inventory, backend/integration design contracts, workload/capacity model, load-test design and staged scaling roadmap.

What remains incomplete:
- Human-run automated checks (`npm test`, typecheck, lint, build).
- Applied database migrations and schema-marker verification.
- Railway claim-secret seeding, fresh OpenRouter model evidence and live worker proof.
- Live E2B creation, adoption, runtime, health and cleanup proof.
- End-to-end staging generation and measured load tests.
- Production rollout.

No model, provider, prompt, queue architecture, concurrency limit, credit rule, billing semantic, RLS policy or ownership check was changed. No migration file was created because no new schema change was demonstrated. No API credits were spent.

## 2. Phase 6.7 results

### Cost audit

Deliverable: `docs/roadmap/PHASE_6_7_AI_EXPENDITURE_AUDIT.md`.

The audit traced admission, context construction, manifest/planning, batches, retries, malformed/truncated responses, repair, image generation, usage accounting and interrupted/duplicate requests.

Key findings:
- Bounded retries can duplicate paid provider calls, but ceilings are present (`src/lib/ai/retry.ts:37-43`, `agent.ts:765-807,818-831`).
- Durable retries are explicitly not exactly-once; only verified checkpoints are reused (`src/lib/generation/state-machine.ts:242-244`, `worker.ts:521-539`).
- Completed paths are excluded from batch prompts and duplicate writes are refused, but a provider echo can still be paid for (`agent.ts:2999-3003,3828-3830,3889-3905`).
- Context components are individually bounded, but no single aggregate prompt cap was found (`agent.ts:604-615,3749-3826`).
- Historical output-budget mismatch was mitigated by scaled output ceilings (`file-output-budget.ts:42-50,95-141`; `agent.ts:720-748`).
- Repair is bounded and fingerprint-guarded (`sandbox/state.ts:82-98,349-358`; `repair.ts:176`).
- Image generation has a demonstrated cost/correlation gap: direct images are unbilled, cost is not returned, and the limiter is per-instance (`mavly/api.ts:3924-3927,3956-3965,3975-3979`; `image-limits.ts:9-21`).
- Usage can be lost from the bounded 60-record attempt list unless cumulative totals and per-attempt RPCs are used (`observability/cost.ts:85-119`; migration 31).
- Abort paths need provider-request correlation even when partial text arrives (`openrouter.ts:105-110,302-325,365-373`).

No speculative savings percentage or token cost was invented. No paid experiment was run.

### Operational runbook

Deliverable: `docs/roadmap/PHASE_6_7_OPERATIONAL_RUNBOOK.md`.

Covers migration order, schema markers, Railway worker configuration, OpenRouter model verification, E2B configuration, staging generation, verification/repair, failure diagnosis, recovery and production prerequisites. No secret values are included.

### Observability gaps and corrections

Deliverable: `docs/roadmap/PHASE_6_7_OBSERVABILITY_GAP_REPORT.md`.

Implemented corrections:
- `generation.failed` now includes the safe failure code in `reason`.
- `generation.lease_recovered` now includes `errorClass`/`reason` from the recovery row.
- Abandoned claims emit `generation.retry_scheduled` or `generation.dead_letter`; retry-schedule failure emits `generation.worker_error`.
- Baseline and result snapshot failures emit `generation.finalization_failed` with stage and safe snapshot code.
- Verification emits `verification.enqueue_skipped` for `disabled`/`outside_cohort` and `verification.unavailable` for a disabled tick.
- `sandbox.start_failed` includes stage/reason; provider command failures emit `sandbox.command.failed`.
- Seven sandbox cleanup branches now emit `sandbox.cleanup.pending` instead of plain warnings.
- RPC dead-letter emits `generation.usage_summary` and persists run provider cost.

All added fields already exist in the event allowlist. No secret, token, prompt, file body or user data was added.

### Remaining Phase 6.7 risks

1. Persist image cost/provider request id.
2. Record inline provider attempts through per-attempt RPCs before bounded-list truncation.
3. Add a single aggregate prompt-size budget before future context expansion.
4. Add structured repair fingerprint/provider-request correlation.
5. Live log delivery and retention remain unverified.

## 3. Phase 6.8 results

Deliverables:
- `docs/roadmap/PHASE_6_8_VALIDATION_MATRIX.md`
- `docs/roadmap/PHASE_6_8_STAGING_RUNBOOK.md`
- `docs/roadmap/PHASE_6_8_READINESS_CHECKLISTS.md`

### Automated validation

BLOCKED by `AGENTS.md:29-35`: "Agents must not run automated verification of any kind." No test, lint, typecheck, build, dev server, browser, HTTP probe, SQL, migration or paid call was run. The human developer must run the documented checks.

### Validation matrix

Static contracts for finalization, lease fencing, retry/recovery, verification, repair, E2B late-create adoption and cleanup are coherent. Live E2B creation, runtime startup, health and cleanup are NOT VERIFIED. Applied database state is NOT VERIFIED.

### Migration readiness

Files exist for queue/leases (10,16,63), worker claim auth (71,75), verification/repair (17,19), runtime sandbox (34,57,58,64), canonical model (86), durable activity (80,89). Repository files are not proof of application.

- Migration 86: BLOCKED. `AGENTS.md:388-390` records it as unapplied and production generation blocked.
- Migration 89: file and RPC contract are present; applied state NOT VERIFIED.
- Worker marker must be at least 75 (`src/lib/generation/verification.ts:153-156`, `worker.ts:169-176`).
- Runtime marker compatibility requires 34/57/58/64.

### Railway readiness

Required environment names and identity were audited without exposing values. Claim authorization requires service role, fixed `railway-generation-worker`, the four Railway IDs, the claim-secret hash and marker 75. OpenRouter requires fresh exact-model evidence within 90 seconds. Lease renewal, retry recovery and activity persistence are statically present. Live Railway operation is NOT VERIFIED.

### E2B readiness

Installed SDK is 2.62.0. The adapter uses create-time `idempotencyKey`, metadata-scoped `Sandbox.list` on timeout, bounded pages and exactly-one adoption. Cleanup uses a durable outbox. Static wiring is PASS; live create/list/kill/template/install/health/cleanup are NOT VERIFIED.

### End-to-end staging workflow

The staging runbook defines evidence, failure behavior and recovery for: user prompt, auth, admission, durable queue, worker claim, generation, file persistence, snapshot, finalization, verification, build, runtime, health and preview. Generation success is kept separate from verification, build, runtime, health and preview success.

## 4. Phase 7 results

Deliverable: `docs/roadmap/PHASE_7_BACKEND_CAPABILITY_INVENTORY.md`, `PHASE_7_BACKEND_ARCHITECTURE.md`, `PHASE_7_INTEGRATION_SECURITY_DESIGN.md`.

### Existing backend capabilities

- Managed Neon provisioning, connection lifecycle, additive schema compiler/runner and app data API: fully implemented in code, opt-in, requires external credentials and migrations, not live-verified.
- Enrollment, provider registry, project secrets and owner API/UI: implemented with owner RLS and server-only secrets.
- Generated-app auth: partial; password reset is absent.
- Customer-owned infrastructure backend: implemented but not exposed in UI; requires migration 62 and external credentials.
- Customer-owned Supabase OAuth: present in code but product-retired/unsupported.
- Railway PostgreSQL as the managed-backend provider: unavailable; Neon remains the only wired provider.
- Published generated server runtime exercising the data API: unavailable in this repository.
- No UI-only fake capabilities were found.

### Lifecycle and API contracts

The backend lifecycle document defines Not configured → Provisioning → Ready → Failed → Recovery → Deprovisioning with idempotency, owner scope, service-role writes and no destructive schema changes. The generated-app contract preserves existing data/auth/jobs routes, server-only gateway proof, parameterized Mavly-authored SQL, CORS derived from project id and durable rate limits.

### Integration security design

The registry lifecycle defines Disconnected → Authorizing → Connected → Failed → Revoked, with owner metadata reads, encrypted server-only credentials, explicit scopes, idempotent revocation, per-project permissions, redacted errors and structured audit events. No provider was added.

### Implemented safe improvement

`src/app/api/app/v1/apps/_shared.ts` now rejects an oversized declared `content-length` before reading the request body. The existing 32 KB post-read cap remains authoritative for chunked requests. This mirrors the sibling helper at `src/app/api/app/v1/_shared.ts:22-29` and protects public data/auth/jobs routes from buffering arbitrary bodies.

### Unavailable features

Railway managed database provider, generated server hosting runtime, password reset and customer-infrastructure UI remain explicitly unavailable or not exposed. No migration was created for them.

## 5. Phase 8 results

Deliverables:
- `docs/roadmap/PHASE_8_WORKLOAD_AND_CAPACITY_MODEL.md`
- `docs/roadmap/PHASE_8_LOAD_TEST_PLAN.md`
- `docs/roadmap/PHASE_8_SCALING_ROADMAP.md`

### Workload assumptions

No measured workload values exist. The model defines variables for admission rate, distinct owners, duration, provider calls, tokens, files, snapshot size, verification/preview rate and retries. Each must be replaced with staging evidence. No benchmark result was invented.

### Capacity model

Configured constants:
- Backlog: 10/user, 2,000 global (`63_generation_queue_capacity.sql:54-56`).
- Execution: 8 global, 2/user (`63:301-303,321-330`).
- Lease: 420 s default, 60–900 s clamp, 120 s renewal (`leases.ts:20-26`).
- Job attempts: default 3, range 1–10 (`16:74,149,155`).
- Provider attempts: default 12, range 4–40 (`agent.ts:818-829`).
- Generation budget: 240 s (`agent.ts:652-658`).
- Verification: 1/project, 2/user, 8/global (`19:292-296`).
- E2B: 2 active/user and 20 active global default; 5/user and 200 global max, with 200 explicitly provisional (`runtime-sandbox/config.ts:74-88,221-294`).
- Cleanup: at most 5 claims/destroys per bounded batch (`58:408-492`).

1,000 simultaneous admissions means 1,000 accepted queued jobs from at least 100 distinct owners, not 1,000 provider calls. Effective execution is `min(8, worker replicas × in-flight, provider quota)`, and provider quota is unknown.

### Bottlenecks

Ranked bottlenecks: global admission advisory lock and counts; execution cap 8; unknown provider quota; retry amplification; verification sharing the worker; E2B provisional caps and cleanup drain; unbounded activity/snapshot growth; unmeasured Supabase pooling; migration 86/Railway evidence blocker.

### Load-test preparation

Scenarios for 10, 50, 100, 250, 500 and 1,000 admissions were defined with distinct owners, metrics, synthetic-provider preference, stop criteria and worker-termination checks. No load test was executed, no production test was attempted, and no real paid generation was used. No load-test script was created because there is no approved synthetic provider harness in the repository.

### Scaling roadmap

Stages A–E define prerequisites, worker/provider/database/E2B constraints, monitoring and rollback criteria. No concurrency increase is recommended without measured evidence and developer approval.

## 6. Architecture diagrams

### Overall system

```plantuml
@startuml
actor User
participant "Next.js API" as API
database "Supabase" as DB
queue "Durable queue" as Queue
participant "Railway worker" as Worker
participant "OpenRouter" as Provider
participant "Verification sandbox" as Verify
participant "E2B preview" as E2B

User -> API : authenticated request
API -> DB : ownership + admission
DB -> Queue : accepted run
Worker -> Queue : fenced claim
Worker -> Provider : bounded streamed calls
Worker -> DB : files + checkpoints + snapshot
Worker -> Verify : optional handoff
User -> E2B : optional runtime ensure
@enduml
```

### Generation and worker lifecycle

```plantuml
@startuml
state "queued" as Queued
state "validating/generating" as Running
state "retry_wait" as Retry
state "ready snapshot" as Snapshot
state "completed" as Completed
state "failed/dead_letter" as Failed

[*] --> Queued
Queued --> Running : fenced claim
Running --> Retry : retryable failure / lease expiry
Retry --> Running : bounded retry with checkpoints
Running --> Snapshot : changed source + result snapshot
Snapshot --> Completed : fenced finish
Running --> Failed : permanent error / ceiling
@enduml
```

Additional diagrams for backend provisioning, integration lifecycle and scaling/backpressure are in the Phase 7 and Phase 8 documents.

## 7. Database changes

No migration file was created. No SQL was executed. No migration was applied.

Migration files audited but not applied by the agent: 10, 16, 17, 19, 34, 57, 58, 63, 64, 71, 75, 77, 80, 86, 88, 89 and related opt-in migrations. Applied state must be verified by the developer through schema-version RPCs.

## 8. File changes

### Modified source files

Phase 6.7 observability:
- `src/lib/generation/worker.ts`
- `src/lib/mavly/run-agent.ts`
- `src/lib/runtime-sandbox/service.ts`
- `src/lib/sandbox/enqueue.ts`
- `src/lib/sandbox/verification.ts`

Phase 7 hardening:
- `src/app/api/app/v1/apps/_shared.ts`

### New documents

Phase 6.7:
- `docs/roadmap/PHASE_6_7_AI_EXPENDITURE_AUDIT.md`
- `docs/roadmap/PHASE_6_7_OPERATIONAL_RUNBOOK.md`
- `docs/roadmap/PHASE_6_7_OBSERVABILITY_GAP_REPORT.md`

Phase 6.8:
- `docs/roadmap/PHASE_6_8_VALIDATION_MATRIX.md`
- `docs/roadmap/PHASE_6_8_STAGING_RUNBOOK.md`
- `docs/roadmap/PHASE_6_8_READINESS_CHECKLISTS.md`

Phase 7:
- `docs/roadmap/PHASE_7_BACKEND_CAPABILITY_INVENTORY.md`
- `docs/roadmap/PHASE_7_BACKEND_ARCHITECTURE.md`
- `docs/roadmap/PHASE_7_INTEGRATION_SECURITY_DESIGN.md`

Phase 8:
- `docs/roadmap/PHASE_8_WORKLOAD_AND_CAPACITY_MODEL.md`
- `docs/roadmap/PHASE_8_LOAD_TEST_PLAN.md`
- `docs/roadmap/PHASE_8_SCALING_ROADMAP.md`

Final:
- `docs/roadmap/PHASE_6_7_TO_8_IMPLEMENTATION_REPORT.md`

No files were committed, pushed or deployed. No pre-existing uncommitted work was overwritten; the tree was clean at start.

## 9. Validation evidence

| Item | Status |
| --- | --- |
| Initial branch/HEAD/tree inspection | PASS |
| Static source inspection | PASS |
| `git diff --check` | PASS |
| Cost audit | PASS (static) |
| Observability gap audit | PASS (static) |
| Migration file/order audit | PASS (static files) |
| Applied migration state | NOT VERIFIED |
| Migration 86 production gate | BLOCKED |
| Migration 89 applied state | NOT VERIFIED |
| Railway worker static readiness | PASS (configuration contract) |
| Railway live operation | NOT VERIFIED |
| OpenRouter model evidence | BLOCKED / NOT VERIFIED |
| E2B SDK/adapter wiring | PASS (static) |
| E2B live create/adopt/health/cleanup | NOT VERIFIED |
| End-to-end staging generation | NOT RUN |
| Backend capability inventory | PASS (static) |
| Public gateway body guard | PASS (static) |
| Load-test design | PASS (design only) |
| Load-test execution | NOT RUN |
| `npm test` | BLOCKED by `AGENTS.md` |
| Lint | BLOCKED by `AGENTS.md` |
| Typecheck | BLOCKED by `AGENTS.md` |
| Build | BLOCKED by `AGENTS.md` |
| Dev server / browser / HTTP probe | BLOCKED by `AGENTS.md` |
| SQL / migrations | BLOCKED by developer-controlled operations |
| Commit / push / deploy | BLOCKED by developer-controlled operations |
| Paid AI generation | BLOCKED by developer-controlled operations |

## 10. Production readiness verdict

- **Source implementation:** PASS for the permitted corrections and existing contracts; not a claim of runtime correctness.
- **Automated validation:** BLOCKED. Human-run checks not executed.
- **Database readiness:** BLOCKED / NOT VERIFIED. Migration 86 is explicitly recorded as unapplied; migration 89 applied state is unconfirmed.
- **Railway readiness:** BLOCKED / NOT VERIFIED. Claim proof, IDs, marker and live worker behavior require operator evidence.
- **OpenRouter readiness:** BLOCKED / NOT VERIFIED. Fresh canonical-model evidence is required.
- **E2B readiness:** Static PASS, live NOT VERIFIED.
- **Backend integration readiness:** PARTIAL. Existing opt-in backends are code-complete; external credentials, migrations and live generated-app runtime are unverified.
- **Load-test readiness:** design PASS, execution NOT RUN. 1,000-request readiness is NOT VERIFIED.
- **Production readiness:** **NOT READY**. Do not label Mavly production-ready without applied migrations, human-run checks, live staging generation, verified worker/model evidence, live E2B proof and a controlled rollout.

## 11. Developer action checklist

1. Run `npm test`, `npx tsc --noEmit`, `npx tsc --noEmit --noUnusedLocals --noUnusedParameters`, `npm run lint` and `npm run build`.
2. Verify applied schema markers in staging, then production.
3. Apply migration 86 and 89, plus all required earlier migrations, in staging before production. Do not re-run or rewrite historical migrations.
4. Seed the Railway claim-secret hash through the privileged session and verify the fixed worker identity and four Railway IDs.
5. Verify OpenRouter account access to `deepseek/deepseek-v4.1-flash` and record fresh Railway model evidence.
6. Configure E2B credentials/template if preview is in scope; run the admin connection check.
7. Deploy the matching application and worker version.
8. Execute `PHASE_6_8_STAGING_RUNBOOK.md` with one disposable project and collect the evidence bundle.
9. Confirm verification, repair and preview statuses independently from generation success.
10. Run synthetic load scenarios A–F only in staging with distinct owners; use real paid generation only with explicit authorization and a spending limit.
11. Decide whether to add activity/snapshot retention or raise any concurrency cap only after measured evidence.
12. Review the deferred cost items in `PHASE_6_7_AI_EXPENDITURE_AUDIT.md` before enabling image billing or new context expansion.
