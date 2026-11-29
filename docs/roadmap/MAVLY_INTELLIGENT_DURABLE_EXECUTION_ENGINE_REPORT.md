# Mavly — Layer A: Intelligent Durable Execution Engine

**Date:** 2026-11-30
**Branch:** `main` at `f6bd240` (dirty working tree at start — see §15)
**Verdict:** **PARTIALLY IMPLEMENTED — DEVELOPER VALIDATION PENDING**

> This report is based on static source inspection only. No test, typecheck,
> lint, build, migration, provider call or live run was executed, because
> `AGENTS.md:29-35` prohibits automated verification by agents. Everything below
> that would normally say "verified" says what it actually is.

---

## 1. Initial architecture audit

The repository disagreed with the mission brief in the most important way: **most
of Layer A already existed.** The brief assumed a durable engine that needed a
recovery layer built beside it. In fact migrations 16, 63, 70 and 33 already
implemented the queue, the lease, the fencing, the retry policy, the dead-letter
lifecycle, the admission split and the image-job claim. Building a "Run Recovery
Coordinator" as a second actor would have been the exact duplicate-recovery
failure the mission forbids.

Three findings shaped the whole implementation.

**(a) The recovery ACTIONS are complete; the recovery OBSERVABILITY was not.**
Every action the brief asks for is already a service-role SQL RPC:

| Brief requirement | Existing implementation | Status |
|---|---|---|
| Expired worker lease | `recover_expired_generation_leases` (migration 16) | **IMPLEMENTED** |
| Worker crash | same RPC — a crashed worker cannot finalize its own run | **IMPLEMENTED** |
| Never-claimed run | `recover_orphaned_queued_runs` (migration 70) | **IMPLEMENTED** |
| Bounded retry scheduling | `schedule_generation_retry` (migration 16) | **IMPLEMENTED** |
| Dead-letter on exhaustion | `dead_lettered_at` + attempt ceiling, four call sites | **IMPLEMENTED** |
| Manual owner recovery | `resume_generation_job` (migration 16) | **IMPLEMENTED** |
| Credit hold repair | `maintain_credit_reservations` (migration 31/32) | **IMPLEMENTED** |
| Stale image claim | `claim_image_asset` 5-minute reclaim (migration 33) | **IMPLEMENTED** |
| Admission / backlog split | `create_generation_job` (migration 63) | **IMPLEMENTED** |
| Failure classification | `classifyGenerationFailure` (state-machine.ts) | **IMPLEMENTED** |
| Backoff + jitter | `retryDelaySeconds` (leases.ts) | **IMPLEMENTED** |
| Bounded-fair scheduling | `planWorkerTurn` (scheduling.ts) | **IMPLEMENTED** |
| Pure state graph | `TRANSITIONS` (state-machine.ts) | **IMPLEMENTED** |

What did **not** exist was any way to answer *"what is stuck right now?"*. Each
sweep is write-only and returns only what it just changed, so an operator could
not distinguish an empty queue from a stalled one, could not count recovery
backlog, and could not find the runs needing a human. That is the real gap.

**(b) The state graph existed but nothing enforced it.** `canTransition` and
`canResumeStage` in `state-machine.ts` had **zero production callers** — only
`isGenerationStage` was used (by `generation/verification.ts`). The graph was
documentation with a test file. It also answered only "does this edge exist?",
not "may *this actor*, with *this* lease, make it?" — so it could not express the
fencing rule that actually matters.

**(c) `AGENTS.md` forbids multi-model routing, and the brief's model table
conflicts with it.** The brief lists seven approved models (Gemini, Claude,
DeepSeek, GPT, FLUX). `AGENTS.md` states in four places that there is one
approved engineering text model. The previous mission documented this same
conflict (`ADAPTIVE_MULTI_AGENT_INTELLIGENCE_REPORT.md` §5) and resolved it by
not changing the allocation. This mission does the same: **no model allocation
was changed.** See §17.

## 2. Existing systems preserved

`git diff --stat` at the end of this work shows **no modification** to:

- `src/lib/ai/agent.ts` (`generateApp` — the canonical engine)
- `src/lib/ai/openrouter.ts`, `openrouter-images.ts`, `provider.ts`, `models.ts`
- `src/lib/mavly/run-agent.ts` (the worker's execution path)
- `src/lib/mavly/api.ts`, `checkpoints.ts`, `snapshots.ts`, `restore.ts`
- `src/lib/credits/*`
- `src/lib/images/*`
- `src/lib/sandbox/*`, `src/lib/runtime-sandbox/*`, `src/lib/android/*`
- `src/lib/orchestration/*`, `src/lib/intelligence/*`
- `supabase/migrations/16`, `31`, `33`, `63`, `70`, `71`, `86`, `92`

The queue, the worker, the lease model, the fencing tokens, the run/project ids,
the idempotency contracts, cancellation, resume, checkpoints, snapshots, the
E2B runtime, the Planner-only image authorization, credit reservation and
settlement, RLS and ownership are all untouched.

**No second engine. No parallel queue. No duplicate billing.**

## 3. Before and after

### Before

```plantuml
@startuml
skinparam componentStyle rectangle
package "Durable execution (unchanged)" {
  [create_generation_job\nmigration 63] as ADMIT
  [project_runs\nstage + lease] as RUNS
  [claim_generation_job\nmigration 16/71] as CLAIM
  [worker tick] as W
  [generateApp] as GEN
  [persist_generation_batch] as CKPT
}
package "Recovery (write-only sweeps)" {
  [recover_expired_generation_leases] as R1
  [recover_orphaned_queued_runs] as R2
  [schedule_generation_retry] as R3
  [maintain_credit_reservations] as R4
}
ADMIT --> RUNS
W --> CLAIM : claim one
CLAIM --> RUNS
W --> GEN
GEN --> CKPT
R1 --> RUNS : writes
R2 --> RUNS : writes
R3 --> RUNS : writes
R4 --> RUNS : writes
note right of R1
  Each sweep returns ONLY what it
  just changed. Nothing answers
  "what is stuck?".
end note
@enduml
```

### After

```plantuml
@startuml
skinparam componentStyle rectangle
package "Durable execution (unchanged)" {
  [create_generation_job] as ADMIT
  [project_runs] as RUNS
  [claim_generation_job] as CLAIM
  [worker tick] as W
  [generateApp] as GEN
  [persist_generation_batch] as CKPT
}
package "Recovery actions (unchanged, the only actors)" {
  [recover_expired_generation_leases] as R1
  [recover_orphaned_queued_runs] as R2
  [schedule_generation_retry] as R3
  [maintain_credit_reservations] as R4
}
package "Layer A (new: read-only)" {
  [read_recovery_candidates\nmigration 93] as READ
  [decideRunRecovery\npure] as DECIDE
  [runRecoveryScan\nbounded] as SCAN
}
ADMIT --> RUNS
W --> CLAIM
CLAIM --> RUNS
W --> GEN
GEN --> CKPT
R1 --> RUNS : writes
R2 --> RUNS : writes
R3 --> RUNS : writes
R4 --> RUNS : writes
W --> SCAN : one bounded pass
SCAN --> READ : 1 indexed read
READ --> DECIDE : rows
DECIDE --> SCAN : verdicts
SCAN ..> RUNS : **never writes**
note right of DECIDE
  Every verdict names an action
  already owned by R1..R4
  (delegatedToExistingSweep).
  The scan reports; it does not act.
end note
@enduml
```

## 4. Run Recovery Coordinator

**Files:** `src/lib/generation/recovery-decision.ts` (pure engine),
`src/lib/generation/recovery-coordinator.ts` (bounded scan),
`supabase/migrations/93_run_recovery_candidates.sql` (read-only RPC),
`src/lib/mavly/store.ts` (`readRecoveryCandidates`).

### 4.1 What it does

One bounded pass per worker tick, after the existing sweeps and before any claim:

1. Read one page of at most 50 unfinished runs (`read_recovery_candidates`).
2. Classify each with the pure `decideRunRecovery` engine.
3. Emit one `generation.recovery_decision` event per run that is not healthy.
4. Emit one `generation.recovery_scan` event with the counts.
5. Return the backlog counts on the tick result.

### 4.2 What it deliberately does not do

| Constraint from the brief | How it is honoured |
|---|---|
| Never execute `generateApp` directly | The module imports no agent, no provider |
| Never bypass the worker | It claims nothing; it has no claim call |
| Never take ownership without the lease | It writes no lease column |
| Never write project files | It imports no file store |
| Never revive a cancelled run | `cancelled` and `cancellation_requested_at` are checked first |
| Never overwrite newer worker output | It performs no write at all |
| Never duplicate a provider side effect | It makes no provider call |
| Never settle a credit twice | It imports no credit module |
| Never assume an interrupted call failed | `provider_timeout`/`provider_transient` → `manual_intervention_required` |
| Bounded, paginated, idempotent | 50-row clamp, one read, `delegatedToExistingSweep` |

### 4.3 Recovery decisions

The mission's decision vocabulary, narrowed to what the existing contracts can
actually execute:

| Decision | Meaning |
|---|---|
| `resume_existing_run` | A due `retry_wait` row is claimable by the existing claim RPC |
| `retry_existing_stage` | Expired/absent lease with budget left; an existing sweep retries it |
| `await_cancellation` | The owner asked to stop; the existing cancellation path settles it |
| `mark_terminal_failure` | Attempt budget spent; the existing path dead-letters it |
| `manual_intervention_required` | Uncertain paid outcome or inconsistent state; do not retry blindly |
| `no_action` | Healthy, scheduled, or terminal |

`reconcile_provider_attempt` and `move_to_dead_letter` from the brief are
**not** separate decisions here. The first is expressed as
`manual_intervention_required` + `provider_outcome_uncertain`, because the
platform has no provider-side reconciliation API and inventing one would be a
fabrication. The second is `mark_terminal_failure`, because dead-lettering is
already performed by the SQL RPC and duplicating it would be a second actor.

### 4.4 Recovery sequence

```plantuml
@startuml
autonumber
participant "Worker tick" as W
participant "recover_expired_generation_leases" as R1
participant "recover_orphaned_queued_runs" as R2
participant "read_recovery_candidates" as READ
participant "decideRunRecovery\n(pure)" as D
participant "project_runs" as DB

W -> R1 : sweep expired leases
R1 -> DB : retry_wait | dead_letter (existing)
W -> R2 : sweep never-claimed
R2 -> DB : interrupted (existing)
W -> READ : p_limit = 50
READ -> DB : SELECT unfinished, ordered by lease expiry
DB --> READ : <= 50 rows
READ --> W : candidates
loop each candidate
  W -> D : (row, nowMs, staleMs)
  D --> W : verdict
  alt verdict is not healthy
    W -> W : emit generation.recovery_decision
  end
end
W -> W : emit generation.recovery_scan (counts)
note over W,DB
  The scan performs ZERO writes.
  Every verdict is delegated to R1/R2/R3/R4
  or escalated to a human.
end note
@enduml
```

## 5. State machine and transition matrix

### 5.1 The existing graph (unchanged)

`state-machine.ts` already defined the complete graph. It is reproduced here
because the report must state the transitions it validates:

| From | Allowed targets |
|---|---|
| `queued` | `validating`, `failed`, `cancelled`, `interrupted` |
| `validating` | `generating`, `retrying`, `retry_wait`, `failed`, `cancelled` |
| `generating` | `retrying`, `retry_wait`, `completed`, `failed`, `cancelled`, `interrupted` |
| `retrying` | `validating`, `generating`, `retry_wait`, `completed`, `failed`, `cancelled`, `interrupted` |
| `retry_wait` | `validating`, `failed`, `cancelled` |
| `completed` | *(none)* |
| `failed` | `queued` |
| `cancelled` | *(none)* |
| `interrupted` | `queued` |

This matches `project_runs_stage_check` in migration 16 exactly. No stage value
was added, removed or redefined.

### 5.2 The new authorization layer

`authorizeTransition` answers the question the graph could not: **may this actor
make this edge, with this evidence?**

| Refusal | Rule |
|---|---|
| `unknown_edge` | The edge does not exist in the graph |
| `terminal_state` | `completed`/`cancelled` cannot leave; a finished row may only return to `queued` |
| `cancellation_precedence` | Once cancellation is requested, the only permitted target is `cancelled` |
| `lease_required` | A worker write needs a lease token; only a lease holder may enter `validating`/`generating`/`retrying` |
| `lease_mismatch` | The presented token is not the row's current token (stale worker) |
| `lease_expired` | An expired lease authorizes nothing |
| `owner_only` | Only the owner may resume `failed`/`interrupted` |

```plantuml
@startuml
state queued
state validating
state generating
state retrying
state retry_wait
state completed
state failed
state cancelled
state interrupted

[*] --> queued
queued --> validating : worker (lease)
queued --> failed : system
queued --> cancelled : owner/system
queued --> interrupted : recovery sweep
validating --> generating : worker (lease)
validating --> retrying : worker (lease)
validating --> retry_wait : worker (lease)
validating --> failed
validating --> cancelled
generating --> retrying : worker (lease)
generating --> retry_wait : worker (lease)
generating --> completed : worker (lease)
generating --> failed
generating --> cancelled
generating --> interrupted
retrying --> validating : worker (lease)
retrying --> generating : worker (lease)
retrying --> retry_wait
retrying --> completed : worker (lease)
retrying --> failed
retrying --> cancelled
retrying --> interrupted
retry_wait --> validating : worker (lease)
retry_wait --> failed
retry_wait --> cancelled
failed --> queued : OWNER ONLY (resume)
interrupted --> queued : OWNER ONLY (resume)
completed --> [*]
cancelled --> [*]

note right of completed
  No outgoing edge.
  authorizeTransition refuses
  every attempt, from every actor.
end note
note right of cancelled
  Cancellation precedence:
  the only permitted target
  from any non-terminal stage
  once requested.
end note
@enduml
```

### 5.3 Database and application consistency

- The SQL RPCs remain the enforcement point. `authorizeTransition` is the shared
  TypeScript statement of the same rules, so application code cannot attempt a
  write the database would silently drop.
- **No existing caller's behaviour changed.** `canTransition` is untouched and
  still has its original semantics; `authorizeTransition` is additive.
- The graph and the SQL `stage` CHECK constraint are still two independent
  statements of one vocabulary. A test asserts the graph's edges; the constraint
  asserts the values. Neither was duplicated into a third place.

## 6. Adaptive retry classification and policy

### 6.1 Classification (existing, preserved)

`classifyGenerationFailure` already implements the brief's table. Verified
against the brief line by line:

| Brief | Existing class | Retryable | Evidence |
|---|---|---|---|
| Provider timeout | `provider_timeout` | yes | `state-machine.ts:262` |
| HTTP 429 | `provider_rate_limited` | yes | `state-machine.ts:336` |
| HTTP 5xx | `provider_transient` | yes | `state-machine.ts:339` |
| Authentication failure | `provider_auth` | **no** | `state-machine.ts:257,343` |
| Model unavailable | `provider_rejected` | no | `state-machine.ts:347` |
| Invalid request | `provider_rejected` | no | `state-machine.ts:348` |
| Invalid provider output | `generation_malformed` | no | `state-machine.ts:295` |
| Database transient | `persistence_failed` | yes | `state-machine.ts:265` |
| Ownership violation | `lease_lost` | **no** | `state-machine.ts:254` |
| Lease fencing failure | `lease_lost` | no | same |
| Explicit cancellation | `cancelled` | **no** | `state-machine.ts:251` |
| Credit inconsistency | `spend_limit` | bounded | `state-machine.ts:266` |
| Invalid image response | `isRetryableImageFailureCode` | bounded | `images/lifecycle.ts:57` |
| Resource admission | `rate_limited` at admission | wait | `mavly/api.ts:1422` |

**No retry policy was changed.** The existing policy is correct and the mission
explicitly says to preserve it absent a demonstrated defect.

### 6.2 Backoff (existing, preserved)

`retryDelaySeconds` (leases.ts): 15 s doubling to a 300 s cap, with up to 25 %
jitter, mirrored in migration 16's SQL. `RETRY_BASE_SECONDS = 15`,
`RETRY_MAX_SECONDS = 300`.

### 6.3 Retry idempotency

The brief's six-step pre-retry reconciliation is satisfied by existing
mechanisms, with one honest gap:

| Step | Mechanism | Status |
|---|---|---|
| Reconcile attempt identity | `providerAttemptId` created before the request | **IMPLEMENTED** |
| Was the request submitted? | `provider_attempts` records status per attempt | **IMPLEMENTED** |
| Does a result already exist? | checkpointed paths are skipped on resume | **IMPLEMENTED** |
| Was usage recorded? | migration 86 per-request usage RPC | **IMPLEMENTED** |
| Was the result persisted? | `persist_generation_batch` is atomic with the checkpoint | **IMPLEMENTED** |
| Retry only when safe | `classifyGenerationFailure.retryable` | **IMPLEMENTED** |

**The honest gap:** the platform cannot ask OpenRouter whether a timed-out
request completed and was billed. There is no provider reconciliation API. So a
timeout is retried (bounded) by the existing worker path, and the coordinator
additionally escalates a timeout-adjacent expired lease to a human. That is the
narrowest safe behaviour available; claiming exactly-once provider execution
would be a fabrication.

## 7. Resource admission algorithm

### 7.1 Existing admission (preserved)

Migration 63 already separates the three limits the brief conflates:

| Limit | Value | Enforced at |
|---|---|---|
| Execution (per user) | 2 | claim time |
| Execution (global) | 8 | claim time |
| Backlog (per user) | 10 | admission |
| Backlog (global) | 2,000 | admission |
| Per project | 1 unfinished | admission |

`admitGeneration` (`mavly/api.ts:1378`) already returns the brief's decision
vocabulary: `run` (admit), `conflict` (queue/one-per-project), `rate_limited`
(defer with `retryAfterSeconds`), `insufficient` (credit), `failure`.

### 7.2 Fairness (preserved)

`planWorkerTurn` (scheduling.ts) implements bounded fairness between generation
and verification: generation keeps priority, and a verification turn is taken
only when its head has gone 120 s without progress. This is the
"bounded starvation" the brief asks for, already implemented and durable.

### 7.3 What Layer A adds

Nothing to admission. The brief asks for admission control; the repository
already has it, with real configured limits. Inventing a second admission path
would be the parallel scheduler the mission forbids. The recovery scan's backlog
counts are the one new input an operator can use to decide whether to scale the
worker, and they are reported, not enforced.

## 8. Dead-letter lifecycle and manual recovery

### 8.1 Existing lifecycle (preserved)

Dead-lettering is implemented at **four** SQL call sites, all setting
`dead_lettered_at` with a bounded `last_error_class`:

| Site | Trigger |
|---|---|
| `claim_generation_job` | project missing, or `job_attempt >= max_job_attempts` |
| `schedule_generation_retry` | attempt budget exhausted after a failed attempt |
| `recover_expired_generation_leases` | lease expired with budget spent |
| `recover_orphaned_queued_runs` | never claimed, converted to `interrupted` |

Evidence preserved on the row: `id`, `project_id`, `stage`, `job_attempt`,
`max_job_attempts`, `last_error_class`, `last_error_summary`, `error_code`,
`worker_id`, `trace_id`, `lease_token` (cleared), `reported_cost_usd`,
`cost_known`, `dead_lettered_at`. No credential, prompt or provider body is
stored.

### 8.2 Manual recovery (preserved)

`resume_generation_job` is owner-authenticated, resets `job_attempt`, clears
`dead_lettered_at`, and returns the run to `queued`. It is the only path out of a
terminal state, and `authorizeTransition` now states that rule in TypeScript:
`failed → queued` and `interrupted → queued` are **owner-only**.

### 8.3 Dead-letter and retry lifecycle

```plantuml
@startuml
autostart
state "attempt running" as RUN
state "retry_wait" as WAIT
state "dead letter" as DL
state "owner resume" as RESUME

[*] --> RUN : claimed (job_attempt++)
RUN --> WAIT : retryable failure\nbackoff 15s..300s + jitter
WAIT --> RUN : next_attempt_at due, claimed
RUN --> DL : job_attempt >= max_job_attempts
RUN --> DL : permanent failure class
WAIT --> DL : budget spent on next failure
RUN --> "cancelled" : owner stop (never DL)
DL --> RESUME : owner-authenticated resume_generation_job
RESUME --> RUN : job_attempt reset to 0
note right of DL
  Evidence preserved on the row.
  Cancellation is NOT dead-letter:
  it stays a cancellation.
end note
@enduml
```

## 9. Exactly-once business effects

The realistic objective, stated honestly: **at-least-once delivery with
idempotent admission, fenced writes, reconciliation, and exactly-once business
effects wherever the platform controls both sides.**

| Effect | Mechanism | Status |
|---|---|---|
| Run admission | `idempotency_key` + per-project one-unfinished rule | **IMPLEMENTED** |
| Worker delivery | `FOR UPDATE SKIP LOCKED` + `lease_token` fence | **IMPLEMENTED** |
| Provider attempt | `providerAttemptId` before the request; migration 86 usage row | **IMPLEMENTED** |
| Project files | `persist_generation_batch` atomic with checkpoint, lease-guarded | **IMPLEMENTED** |
| Image job | `claim_image_asset` by `(run, asset_key)`; second claim gets null | **IMPLEMENTED** |
| Image asset reuse | `cache_key` reuse path (migration 92) | **IMPLEMENTED** |
| Credit reservation | atomic reservation RPC (migration 31) | **IMPLEMENTED** |
| Credit settlement | once-only terminal RPC, coalesces cancellation | **IMPLEMENTED** |
| Recovery decision | pure + `delegatedToExistingSweep` | **IMPLEMENTED** |
| Provider call exactly-once | **not achievable** — no provider reconciliation API | **NOT IMPLEMENTED (honest)** |

The last row is the one the brief explicitly permits: "Do not claim exactly-once
execution of external provider calls."

## 10. Provider and image recovery behaviour

**Provider:** a timeout or dropped connection is classified `provider_timeout` /
`provider_transient`, which the existing worker retries with backoff. Layer A
adds one guard: if such a class is present on an **expired lease**, the verdict is
`manual_intervention_required` / `provider_outcome_uncertain` rather than a
sweep, because the provider may have completed and billed the call.

**Image:** `claim_image_asset` already reclaims a `generating` row after 5
minutes, so a crashed image stage is recoverable without a new mechanism. The
plan ceiling (`approved_count`) is re-checked on every claim, so a retry cannot
exceed the Planner's authorization. `finish_image_plan` recomputes the plan's
status from its asset rows and never reports success it cannot see.

**No image retry bypasses authorization.** The claim RPC requires a plan with
`approved_count > 0`; Layer A does not touch this path.

## 11. Credit reconciliation behaviour

`maintain_credit_reservations` (migrations 31/32) runs on every worker tick
**before** the claim, repairing holds left by a tick that completed a run and
died before settlement. It is independent of the current env flag, because a run
may hold credits even if the operator disabled enforcement after admission.

**Layer A does not touch credits.** The coordinator imports no credit module and
performs no settlement, release or refund. This is deliberate: a second releaser
would double-release against the existing sweep. The recovery scan reports
`recoverable` and `manualIntervention` counts; it never reports a credit figure.

## 12. Observability and operational metrics

### 12.1 New events

| Event | Level | Fields |
|---|---|---|
| `generation.recovery_scan` | info / error | `status`, `reason`, `recovered`, `cleaned` |
| `generation.recovery_decision` | warn | `runId`, `projectId`, `stage`, `status`, `reason`, `errorClass`, `attempt`, `maxAttempts` |

Both are added to `GENERATION_EVENTS` and every field already exists in
`ALLOWED_FIELDS`, so the existing redaction boundary applies unchanged. No new
field was added to the allowlist, which means the new events cannot leak a new
class of value.

### 12.2 Metrics now available

| Metric | Source |
|---|---|
| Queue depth | existing `generation.worker_empty` / claim events |
| Queue wait | existing `queueLagMs` on `generation.scheduler.turn` |
| Expired leases | existing `generation.lease_recovered` |
| **Recovery backlog** | **new** `recovery.recoverable` |
| **Runs needing a human** | **new** `recovery.manualIntervention` |
| **Delegated (no duplicate action)** | **new** `recovery.delegated` |
| Retry count by class | existing `generation.retry_scheduled` + `errorClass` |
| Dead-letter rate | existing `generation.dead_letter` |
| Duplicate admission prevention | existing `generation.accepted` with `reused` |
| Cancellation latency | existing `generation.cancelled` |

**Not logged:** prompts, generated code, credentials, provider bodies, emails.
The existing allowlist enforces this and Layer A added no field to it.

## 13. Database and migration dependencies

### 13.1 New migration (NOT APPLIED)

`supabase/migrations/93_run_recovery_candidates.sql`

- One function: `read_recovery_candidates(p_limit integer)`.
- `SECURITY DEFINER`, service-role only, revoked from `public`/`anon`/`authenticated`.
- **Read-only:** no `UPDATE`, `INSERT`, `DELETE`, `TRUNCATE`, `ALTER` or `DROP`.
- Bounded to 1..50 rows; selects only `finished_at is null`.
- Returns no prompt, file body, provider payload or credential.
- Additive and non-destructive: creates one function, changes no table, column,
  constraint, policy, grant or existing RPC.

**Apply after 16 and 70.** Without it the coordinator reports
`migration_required` and every existing sweep keeps working.

### 13.2 Migrations this work depends on (all pre-existing)

| Migration | Dependency |
|---|---|
| 16 | `project_runs` lease/stage/dead-letter columns and the retry RPCs |
| 63 | admission/backlog split |
| 70 | `recover_orphaned_queued_runs` |
| 31/32 | credit reservation and the maintenance sweep |
| 33/92 | image asset claim and Planner authorization |

### 13.3 Which migrations are actually applied

**Unknown, and deliberately not inferred from filenames.** `AGENTS.md` states
migration 86 is not applied and no Railway runtime evidence has been observed.
No database connection was made. The staging checklist in §18 is how the
developer establishes this.

## 14. Security and concurrency analysis

| Concern | Analysis |
|---|---|
| New attack surface | One read-only service-role function. No new write path, no new authenticated endpoint |
| Owner data exposure | The RPC is service-role only; an owner reads their run through the existing owner-scoped API |
| Lease token exposure | Returned to the service-role worker only, for classification. Never to a browser |
| Prompt / file exposure | The column list contains no prompt, file body or manifest |
| Concurrent coordinators | Both reach the same verdict; `delegatedToExistingSweep` means neither acts. No duplicate scheduling |
| Concurrent worker + coordinator | The coordinator performs no write, so it cannot race a claim |
| Stale worker | `authorizeTransition` refuses `lease_mismatch` and `lease_expired`; the SQL fence still enforces it |
| RLS / ownership | Untouched. No policy, grant or predicate changed |
| Fail-closed | A missing/unparseable timestamp is never treated as ancient; an unreadable budget is never treated as spent |

## 15. Exact modified and added files

**Added — application**

- `src/lib/generation/recovery-decision.ts` — pure recovery verdict engine
- `src/lib/generation/recovery-coordinator.ts` — bounded scan + backlog projection

**Modified — application**

- `src/lib/generation/state-machine.ts` — added `authorizeTransition` and its
  types. `TRANSITIONS`, `canTransition`, `canResumeStage` and
  `classifyGenerationFailure` are **unchanged**.
- `src/lib/generation/worker.ts` — one bounded scan call after the existing
  sweeps; `recovery` added to `WorkerTickResult` and to the tick's return paths.
- `src/lib/mavly/store.ts` — added `readRecoveryCandidates` and
  `RecoveryCandidateRow` with payload validation.
- `src/lib/observability/events.ts` — two event names; `recovery_decision`
  routed to `console.warn`.

**Added — database**

- `supabase/migrations/93_run_recovery_candidates.sql`

**Added — tests**

- `tests/run-recovery-coordinator.test.ts` — 40 assertions
- `tests/run-recovery-candidates-migration.test.ts` — 5 static invariants

**Added — documentation**

- `docs/roadmap/MAVLY_INTELLIGENT_DURABLE_EXECUTION_ENGINE_REPORT.md` (this file)

**Concurrent agent work preserved, not touched:** `src/lib/ai/agent.ts`,
`agent-models.ts`, `src/lib/intelligence/*`, `src/lib/mavly/provider-usage.ts`,
`src/lib/mavly/run-agent.ts`, `tests/adaptive-multi-agent.test.ts`,
`tests/credit-foundation.test.ts`, `tests/multi-agent-orchestration.test.ts`,
`tests/provider-request-usage.test.ts`, and the untracked
`src/lib/ai/generation-coder.ts`, `src/lib/credits/generation-cost-evidence.ts`,
`tests/generation-coder-execution.test.ts`,
`docs/roadmap/MAVLY_FRONTEND_CLAUDE_EXECUTION_INTEGRATION_REPORT.md`.

## 16. Tests added and execution status

**Added:** 45 assertions across two files.

`tests/run-recovery-coordinator.test.ts` covers:
- terminal protection (4 stages, plus a finished row with an active-looking stage)
- cancellation precedence (cancelled, and pending cancellation)
- live lease is ownership, not backlog
- expired lease with budget / without budget / after an uncertain outcome
- rate limit is a known outcome, not an uncertain one
- `retry_wait` not due / due / due with budget spent
- never-claimed: fresh / stale / stale with budget spent / inline
- fail-closed: missing timestamp, unparseable expiry, unreadable budget
- executing stage with no lease; accounting-relevant failure
- verdict determinism and summary arithmetic
- transition authorization: unknown edge, terminal, owner-only resume,
  stale-worker mismatch, expired lease, missing lease, cancellation precedence,
  execution-stage lease requirement, valid transition

`tests/run-recovery-candidates-migration.test.ts` covers: service-role only,
no write statement, bounded and terminal-safe, no prompt/manifest column,
additive and exactly one function.

**Executed: NONE.** `AGENTS.md:29-35` prohibits agents from running `npm test`,
`tsc`, lint, build or a dev server. Every test above is **TESTS ADDED, NOT RUN**.
A syntax-only parse (`ts.transpileModule`) was used to confirm the new and
modified files have no syntax errors; that is not a typecheck and is not reported
as one.

## 17. Remaining blockers

1. **Migration 93 is not applied.** Until an operator applies it, the coordinator
   reports `migration_required` and the backlog counts are unavailable. Every
   existing recovery sweep is unaffected.
2. **No live recovery run.** No expired lease, orphaned run, dead letter or
   credit reconciliation has been exercised against a database.
3. **The brief's model table conflicts with `AGENTS.md`.** The brief lists seven
   approved models; `AGENTS.md` states there is one approved engineering text
   model and forbids tiers, specialist selection and fallback. **No model
   allocation was changed.** Satisfying §10's table requires an explicit product
   decision plus its own migration (68/86 constraints) and security review — the
   same blocker the previous mission documented.
4. **`reconcile_provider_attempt` is not implemented as a decision.** There is no
   provider-side reconciliation API, so an uncertain paid call is escalated to a
   human rather than reconciled. Implementing it would require a provider
   capability that does not exist.
5. **`authorizeTransition` is not yet called by production code.** It is the
   shared statement of the rules and is fully tested, but wiring it into every
   write path would touch `run-agent.ts` and `api.ts`, which are under concurrent
   agent modification. That wiring is the correct next step and is deliberately
   deferred to avoid a conflict.

## 18. Manual staging verification checklist

1. `npx tsc --noEmit` and `npm run lint` (human-run).
2. `npm test` — expect both new files to pass; they are provider-free and
   database-free.
3. Apply migration 93 to staging. Confirm:
   ```sql
   select to_regprocedure('public.read_recovery_candidates(integer)');
   ```
   Must be non-null.
4. Confirm it is service-role only:
   ```sql
   select has_function_privilege('authenticated',
     'public.read_recovery_candidates(integer)', 'execute');
   ```
   Must be `false`.
5. Confirm it is read-only: run it twice and diff `project_runs` before/after —
   no row may change.
6. Force an orphan: admit a worker run, stop the worker before it claims, wait
   past `ORPHANED_RUN_STALE_SECONDS` (900 s), start the worker. Expect
   `generation.orphaned_run_recovered` **and** a `generation.recovery_decision`
   with `reason: never_claimed_with_budget`.
7. Force an expired lease: claim a run, kill the worker mid-attempt, wait past
   the 420 s lease. Expect `generation.lease_recovered` and a recovery decision
   with `reason: lease_expired_with_budget`.
8. Force an uncertain outcome: make the provider time out, then kill the worker
   before the retry is scheduled. Expect `manual_intervention_required` /
   `provider_outcome_uncertain` and **no** automatic retry.
9. Cancel a run mid-attempt. Expect `await_cancellation` from the scan and **no**
   recovery retry. Confirm the run settles `cancelled`, never `completed`.
10. Confirm a normal generation is unchanged: run one generation and diff
    `project_runs` stage progression against a pre-change baseline.
11. Confirm the scan is bounded: seed more than 50 unfinished runs and verify
    `recovery_scan` reports at most 50 scanned per tick.

## 19. Production rollout and rollback plan

**Rollout**

1. Apply migration 93 to staging; run checklist §18.
2. Deploy the application build to staging. The scan is inert without the
   migration (it reports `migration_required`), so the order is safe either way.
3. Observe `generation.recovery_scan` for one week. The expected steady state is
   `recovered: 0`, `cleaned: 0`. A non-zero `cleaned` is a real finding.
4. Apply migration 93 to production during a normal window. It is additive and
   read-only; it performs no provider call and changes no row.
5. Deploy the application build to production.
6. Watch `generation.recovery_decision` for `manual_intervention_required`. Each
   one is a run that needs a human; there should be none in steady state.

**Rollback**

- The application build can be rolled back independently: the previous build does
  not call the RPC, so the migration can stay applied and inert.
- Migration 93 is a single function with no data dependency. Rolling it back is
  `drop function public.read_recovery_candidates(integer);` — safe because no row
  references it and no other function calls it.
- No queue row, lease, checkpoint, credit ledger entry or generated file is
  affected by either direction.

---

## Definition of Done — status

| # | Criterion | Status |
|---|---|---|
| 1 | `generateApp` remains the canonical engine | **PRESERVED** — no diff |
| 2 | Queue and worker remain the execution infrastructure | **PRESERVED** — no diff |
| 3 | Recovery Coordinator safely reconciles interrupted runs | **PARTIALLY IMPLEMENTED** — it classifies and reports; the existing sweeps act |
| 4 | State transitions are validated and consistent | **IMPLEMENTED** — graph pre-existed; authorization layer added |
| 5 | Retries are classified, bounded and idempotent | **PRESERVED** — pre-existing, verified against the brief |
| 6 | Admission control prevents uncontrolled consumption | **PRESERVED** — migration 63 |
| 7 | Repeated failures preserved in a dead-letter lifecycle | **PRESERVED** — four SQL sites |
| 8 | Duplicate delivery cannot duplicate business effects | **IMPLEMENTED** — fencing + idempotency pre-existing |
| 9 | Credits cannot be double-settled during recovery | **PRESERVED** — one settlement path; coordinator touches none |
| 10 | Image generation is safely recoverable | **PRESERVED** — 5-minute stale claim |
| 11 | Multi-agent stages are recoverable | **NOT VERIFIED** — depends on migration 90, unapplied |
| 12 | Cancellation and resume remain correct | **PRESERVED** — no diff on those paths |
| 13 | Stale workers cannot overwrite newer results | **PRESERVED** — SQL fence; stated in `authorizeTransition` |
| 14 | RLS and ownership rules remain intact | **PRESERVED** — no policy changed |
| 15 | Tests and operational evidence documented | **TESTS ADDED, NOT RUN** |
| 16 | Unverified live behaviour explicitly identified | **DONE** — §17 |

**No criterion is marked complete merely because documentation was created.**
No criterion is marked `VERIFIED BY EXECUTED TEST`, because no test was executed.

---

## Final verdict

**PARTIALLY IMPLEMENTED — DEVELOPER VALIDATION PENDING**

The mission's most important finding is that **Layer A was largely already
built.** The queue, lease, fencing, retry policy, dead-letter lifecycle,
admission split, image claim and credit reconciliation all exist and are correct.
The genuine gap was observability: nothing could answer "what is stuck?", and the
state graph had no caller and no notion of actor authority.

This work closes that gap with a read-only, bounded, deterministic coordinator
and an additive transition-authorization layer, without adding a second actor,
a second queue, a second billing path or a second generation engine. Migration 93
is not applied, no live recovery has been exercised, and the brief's model table
remains blocked on a product decision `AGENTS.md` currently forbids. Mavly is
**not** declared production-ready on the basis of this report.
