# Generation pipeline stabilization report

**Date:** 2026-11-28
**Branch:** `main` (working tree changes are uncommitted)
**Verification policy:** AGENTS.md forbids agents from running tests, lint, typecheck,
builds, dev servers or browser checks. Nothing in this report was executed by the
agent. Every verification command below is for the human developer.

---

## 1. Confirmed defects and status

| # | Defect | Status | Root cause |
| --- | --- | --- | --- |
| 1 | Sequential file batches | **OPEN (deliberate)** | `src/lib/ai/agent.ts:1850-2384` is one shared-state machine: `nextBatchIndex`, `completedPaths`, `generated`, `generatedBytes`, `pending`, `missingCounts`, `compactRetried`, `truncationRecoveries` and provider attempt counters are read and mutated across `await` boundaries. There is no file dependency graph. Parallelizing it would collide batch indexes (the DB upsert on `(run_id, batch_index)` would silently discard a checkpoint), corrupt the deadline reservation, undercount attempts/cost and give batches contradictory "already completed" context. |
| 2 | Complexity guidance not consumed | **FIXED (source)** | `task-complexity.ts` produced `planningPass`, `maxFocusFiles`, `preferTargetedDiff`, `allowParallelBatches`; `strategy-router.ts` copied only class/confidence into metadata and nothing into the planner prompt. The execution path never read the guidance. |
| 3 | Queue capacity constants | **VERIFIED NO DEFECT** | `63_generation_queue_capacity.sql:321-350` enforces 8-global / 2-per-user execution under one advisory lock at claim time; `workers/generation-poller.mjs` caps ticks at 4 (ceiling 8) per replica. `min(replicas × ticks, 8, provider quota)` is the true concurrency. No constant was raised. |
| 4 | Generation budget / 15-20 min | **OPEN (measurement required)** | `GENERATION_BUDGET_MS = 240_000` is per invocation, not per user-visible run. The worker budget is `300_000 - 30_000 = 270_000` (`src/lib/ai/budget.ts:94-113`). A run that exceeds one tick is resumed across ticks, so wall-clock time is a multiple of the per-tick budget. Completed checkpoints are preserved on resume. The actual stage timings have not been measured in production; no honest speed claim can be made yet. |
| 5 | Planning quality | **PARTIALLY FIXED (source)** | The planner is one call with a design brief but no complexity instruction. The plan's file scope was bounded only by the independent `classifyChangeScope` signal. No additional model call was added. |
| 6 | Worker refill signal | **FIXED (source)** | `workers/generation-poller.mjs` compared a global `workTicks` counter against a per-dispatch snapshot. With >1 in-flight tick, an `empty`/`error` tick could trigger a refill because a *different* tick found work. This was extra tick traffic, not a capacity bypass. |

### What was explicitly ruled out as sound (no change made)

- Claim fencing and lease renewal (`16_durable_generation_worker.sql:497-523,754-762,903-965`).
- Atomic credit admission, settlement and release (`31_credit_foundation.sql`, `32_credit_reliability_hardening.sql:249-302`); no double-charge path found on resume.
- Railway claim proof and constant-time comparison (migrations 71, 75).
- Backlog admission and FIFO `SKIP LOCKED` claim (migration 63).
- Checkpoint verification and out-of-order index tolerance (`src/lib/mavly/checkpoints.ts:45-59`).
- Streaming, idle/absolute timeouts, bounded retries and provider-attempt ceiling.

---

## 2. Files changed

New:

- `src/lib/generation/complexity-guidance.ts` — class-to-scope mapping, one-way ratchet, bounded planner instruction, parallel-permission telemetry.
- `tests/complexity-guidance.test.ts` — 6 regression tests for class instructions and the ratchet.
- `tests/complexity-router-integration.test.ts` — 4 static integration guards.

Modified:

- `src/lib/generation/strategy-router.ts` — complexity instruction now rides the existing planner prompt block; guidance recorded in strategy metadata.
- `src/lib/mavly/run-agent.ts` — classifies the request once and applies `effectiveChangeClass` before project rules/scope guard are built. The ratchet can widen but never narrow a change.
- `workers/generation-poller.mjs` — `invokeTick` returns a per-tick `{ healthy, workCompleted }`; the scheduler refills from that tick's own result.
- `tests/generation-scheduler-refill.test.ts` — pins the per-tick refill contract.

No migration was added. No credit, queue-limit, provider, model or UI change was made.

---

## 3. Architecture changes

None to the durable pipeline. The complexity signal now influences the **existing**
planner call and the **existing** scope guard. It does not add an agent, a model
call, a queue, a table or a checkpoint stage.

Intra-run batch parallelism was **not** enabled. The safe parallelism in this
system is run-level: multiple worker ticks own different jobs, and the database
claim is the single concurrency authority. Enabling fan-out inside one run first
requires pre-reserved batch indexes, immutable per-task context snapshots,
per-task recovery counters, a shared deadline reservation and idempotent
path-keyed persistence. That is a separate, test-first change.

---

## 4. Performance and reliability claims

**No measured improvement is claimed.** The poller fix removes redundant ticks
under concurrent load; it does not change generation duration. Complexity
guidance may reduce unnecessary planning scope for small edits, but that is a
hypothesis until live scenarios are measured.

Reliability improvements in source: a complex prompt can no longer be narrowed
into a small-task plan by a coincidental "colour/text/button" phrase, and worker
refill no longer depends on another tick's progress.

---

## 5. Security and data-integrity review

- No new credential, token, endpoint or provider path.
- No change to RLS, ownership checks, lease tokens, credit ledger or settlement.
- Complexity instructions are server-authored and bounded; user prompt text is
  not interpolated into them, only the classifier's fixed reason string.
- The ratchet only widens scope; it cannot authorize a write that the scope guard
  would otherwise refuse. It can only make the guard stricter.

---

## 6. Verification commands for the human developer

```bash
cd /Users/ashadali/Mavly
npx tsc --noEmit
npx tsc --noEmit --noUnusedLocals --noUnusedParameters
npm test
npm run lint
npm run build
```

Focus tests: `tests/complexity-guidance.test.ts`,
`tests/complexity-router-integration.test.ts`,
`tests/adaptive-generation.test.ts`,
`tests/generation-scheduler-refill.test.ts`,
`tests/generation-reliability.test.ts`,
`tests/generation-checkpoints.test.ts`,
`tests/three-d-studio.test.ts`.

---

## 7. Live-testing plan (prepared, not executed)

Scenarios: simple website; multi-page business site; e-commerce site; full-stack
project; targeted modification; interrupted generation and resume; provider
timeout; worker restart; simultaneous users; high-volume admission.

Concurrency progression: 1, 5, 10, 25, 50, 100, 500, 1,000 users; then a
10,000-request **admission-only** simulation. Do not run 10,000 real provider
calls without an approved cost and capacity plan.

Instrument per stage: queue wait, planning, provider request, batch, checkpoint
persist, verification, recovery, total wall clock, attempts, tokens, retries,
failed tasks, checkpoint count, worker utilization. Report p50/p95/p99 by
complexity class.

The current telemetry already emits `generation.completed` with duration,
checkpoints, tokens and strategy metadata (`run-agent.ts:3435-3451`), and stage
events from `agent.ts`. Stage-level p50/p95/p99 aggregation is **not** implemented;
it must be built from these events before the targets can be evaluated.

---

## 8. Remaining limitations

- The 2-3 minute target is **not demonstrated**. Per-tick budget is ~270 s; a run
  needing more than one tick necessarily exceeds 5 minutes of wall clock.
- No dependency graph exists for file batches; class D/E parallel permission is
  telemetry only.
- No live provider, database, worker or Railway evidence was observed. Migration
  86 is not applied and no Railway model-status evidence was seen, so production
  generation remains blocked by the existing fail-closed gate.
- No load test was run; 10,000-user capacity is a design target, not a fact.
- No stage-level percentile dashboard exists.

---

## 9. Production freeze readiness

**NOT FROZEN.** P0/P1 source defects addressed here are not verified; checkpoint
recovery, worker restart recovery, credit settlement and the regression suite
have not been run by the agent; no live scenario has passed; performance is
unmeasured; rollback procedure has not been exercised.

Freeze requires, in order: human-run static checks and tests pass; the ten live
scenarios pass with recorded timings; stage percentiles documented; capacity
assumptions validated; rollback rehearsed. Only then should the generation
engine be declared frozen.
