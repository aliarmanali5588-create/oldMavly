# Phase A — Generation performance baseline

**Date:** 2026-11-28
**Status:** source instrumentation complete; **no production timing data has been collected**.
AGENTS.md forbids agents from running tests, builds, servers or browser checks. No
performance result in this document is measured. No 2–5 minute target is claimed.

---

## 1. What was actually wrong with the telemetry

The pipeline already emitted 171 telemetry call sites, including per-provider
latency, per-batch duration, queue wait and token counts. The reason a 15–20
minute run could not be explained was narrower:

1. **No invocation boundary.** `generation.completed.durationMs` is measured from
   `guard.startedAtMs`, which is reset on every worker tick
   (`run-agent.ts:863`, `:626`). A run spanning several 270-second ticks reports
   only the final tick's duration. The durable row overwrites `claimed_at` on
   each claim and clears it on retry, so the missing slices cannot be recovered
   from the database either.
2. **Batch samples were not attributable.** The agent measured `batchIndex` on
   each batch/checkpoint sample, but the `onProgress` consumer in `run-agent.ts`
   forwarded only `stage` and `durationMs`. A dozen batch durations could not be
   ordered or tied to a provider attempt.
3. **Manifest persistence was invisible.** The agent's `planning` sample ends
   when the model returns. Manifest persistence, managed-backend preparation and
   image-stage preparation run inside `onManifest` and had no timing at all.
4. **Checkpoint, claim and credit settlement had no durations.** Their events
   reported status/counts only.

---

## 2. Source-level instrumentation changes

| Stage | Before | After |
| --- | --- | --- |
| Invocation boundary | Missing | `generation.invocation` with `invocationMs` and terminal `runElapsedMs` |
| Queue admission | `generation.accepted`, no timing | Unchanged; admission is the start of `runElapsedMs` |
| Queue waiting | `queue_wait` stage sample + `queueLagMs` | Unchanged, already correct |
| Worker claiming | `generation.claimed`, no duration | `durationMs` = claim RPC latency |
| Planner execution | `planning` stage sample | Unchanged, already correct |
| Manifest generation | No timing | `manifest_persistence` stage sample |
| AI provider request | `generation.provider_attempt` with `latencyMs`, tokens, IDs | Unchanged, already correct |
| Generation batch | `batch` sample, no index | `batchIndex` now forwarded |
| Preview generation | Inside an ordinary batch | Still inside a batch; identified by `batchIndex` + planned path, no new model call |
| Repair/retries | `retry_scheduled`, no duration | Unchanged; cumulative `retryRequests`/`repairRequests` already emitted |
| Checkpoint persistence | `checkpoint` sample + status event | Status event gains `durationMs` and `batchIndex` |
| Verification | Separate `verification.*` family with `durationMs` | Unchanged; join by `runId`/`traceId` |
| Finalization | `completion` stage sample | Unchanged |
| Credit settlement | Status only | `durationMs` on settled/released/deferred |

New allowlisted event fields: `invocationMs`, `runElapsedMs`. New event name:
`generation.invocation`. New pure helper: `runElapsedMs()` in `timings.ts`.
No migration, no scheduling change, no concurrency change, no credit-policy
change, no provider change, no algorithm change.

---

## 3. Report format

One line per event, JSON, allowlisted scalar fields only. A run report is built
by grouping lines on `traceId` + `runId`.

```jsonc
// 1. Admission
{"event":"generation.accepted","at":"...","traceId":"...","runId":"...","projectId":"...","dispatchMode":"worker"}

// 2. Queue wait (durable timestamps)
{"event":"generation.stage_timing","stage":"queue_wait","durationMs":120000,"runId":"..."}
{"event":"generation.claimed","queueLagMs":120000,"durationMs":42,"workerId":"...","attempt":1}

// 3. Per-invocation stages
{"event":"generation.stage_timing","stage":"planning","durationMs":41000,"batchIndex":null}
{"event":"generation.stage_timing","stage":"manifest_persistence","durationMs":3200}
{"event":"generation.provider_attempt","latencyMs":38000,"promptTokens":...,"completionTokens":...}
{"event":"generation.stage_timing","stage":"batch","durationMs":39000,"batchIndex":2}
{"event":"generation.checkpoint","durationMs":180,"batchIndex":2,"checkpoints":3}
{"event":"generation.stage_timing","stage":"static_verification","durationMs":900}

// 4. Invocation boundary — the slice that was missing
{"event":"generation.invocation","invocationMs":265000,"runElapsedMs":265000,"attempt":1}

// 5. A second tick (warm resume)
{"event":"generation.invocation","invocationMs":240000,"runElapsedMs":540000,"attempt":2}

// 6. Terminal
{"event":"generation.completed","durationMs":240000,"checkpoints":7,"promptTokens":...}
{"event":"generation.invocation","invocationMs":240000,"runElapsedMs":1050000,"attempt":3}
{"event":"credits.settled","durationMs":95,"credits":...}
{"event":"verification.completed","durationMs":48000,"runId":"..."}
```

Derived columns for the report:

- `queue_wait_ms` = `queue_wait` stage sample (or `queueLagMs` on claim).
- `ai_execution_ms` = sum of `provider_attempt.latencyMs`.
- `local_processing_ms` = `planning` + `manifest_persistence` + `batch` −
  provider latency inside those batches (approximate; batch duration includes
  provider latency, so do not double count).
- `db_persistence_ms` = sum of `checkpoint.durationMs` + claim + settlement.
- `recovery_ms` = sum of durations between a `retry_scheduled` and the next
  `generation.invocation` for the same run.
- `verification_ms` = `verification.completed.durationMs`, joined by `runId`.
- `total_execution_ms` = sum of `generation.invocation.invocationMs`.
- `total_wall_clock_ms` = terminal `generation.invocation.runElapsedMs`.
- `idle_between_invocations_ms` = `total_wall_clock_ms − total_execution_ms`.

Never report a derived column when its source event is absent. Emit `null`, not
zero.

---

## 4. Where production timing data will be collected

- **Vercel product logs** — `generation.accepted`, `generation.rejected`,
  `credits.reserved`, `generation.handoff_*`. Admission-side only.
- **Railway generation-worker logs** — `generation.claimed`, all
  `generation.stage_timing`, `generation.provider_attempt`, `generation.checkpoint`,
  `generation.invocation`, `generation.completed`/`failed`, `credits.*`. This is
  the primary source; it is the only execution host.
- **Railway poller stdout** — `generation_worker.tick_finished` with `status`
  and `durationMs`; join by timestamp/worker to detect ticks that never claimed.
- **Verification worker logs** — `verification.*`, joined by `runId`/`traceId`.
- **Durable database columns** — `project_runs.enqueued_at`, `started_at`,
  `claimed_at`, `heartbeat_at`, `last_progress_at`, `finished_at` are available
  for cross-checks only. `claimed_at` is overwritten/cleared, so it is not a
  reliable per-invocation source.

No new sink is introduced. The existing structured log pipeline is the source
of truth; no credentials, prompt text, file bodies or provider response bodies
are emitted.

---

## 5. Baseline measurement plan (not executed)

For each class, run once on the Railway worker with a real OpenRouter key and
the canonical model. Record the JSON lines above; do not average cold and warm
runs together (`coldStart` field).

| Class | Prompt shape | Expected file count | What it isolates |
| --- | --- | --- | --- |
| Simple | One-page marketing site, no backend | 6–10 | Planner + one or two batches |
| Medium | Multi-page business site, 4–5 routes | 15–25 | Batch count and checkpoint overhead |
| Complex | E-commerce catalog with filters and cart UI | 30–50 | Truncation/split recovery, long tail |

Repeat each class 3 times: cold create, warm targeted edit, and interrupted
resume. For each run capture p50/p95/p99 only across repeated runs of the same
class; a single run is a sample, not a percentile.

Also capture one provider-timeout run and one worker-restart run. Those are
recovery measurements, not speed measurements.

Do not run 10,000 provider calls. Admission-only simulation is a separate test.

---

## 6. Five largest latency contributors — procedure

This section is intentionally not filled with numbers. Once the runs above are
executed:

1. Group all `generation.stage_timing` and `generation.provider_attempt` lines
   by `traceId` + `runId` + `attempt`.
2. Sum `durationMs` per stage name across all invocations of a run.
3. Sum `invocationMs` from `generation.invocation`; compute the gap to
   `runElapsedMs` as idle time between invocations.
4. Rank stage sums descending, separately for cold and warm runs and for each
   complexity class.
5. Report the top five with their share of `total_wall_clock_ms`, plus the
   idle-between-invocations share. If idle dominates, the bottleneck is worker
   scheduling or lease recovery, not generation.

Only then propose optimizations. The current hypotheses (unmeasured) are:
provider latency across sequential batches, multiple ticks caused by the
270-second worker budget, and idle gaps between ticks. They are hypotheses, not
findings.

---

## 7. Proposed optimization plan — conditional on measurement

No execution-algorithm change is made in Phase A. If measurement confirms the
hypotheses, Phase B candidates, in dependency order, are:

1. If idle-between-invocations dominates: examine tick refill and lease recovery
   before touching generation. No concurrency increase without a load test.
2. If provider latency dominates: reduce redundant context per batch (already
   bounded at 60 KB) or improve batch packing; do not parallelize batches until
   checkpoint indexes, context snapshots and attempt accounting are made
   concurrency-safe.
3. If manifest/planning dominates: reuse the existing single planner call more
   effectively; do not add a second model call without measured quality gain.
4. If recovery dominates: fix the specific truncation/timeout class that
   recurs, with a regression test first.

Each candidate requires its own before/after measurement on the same prompt
class before it is accepted.

---

## 8. Verification commands for the human developer

```bash
cd /Users/ashadali/Mavly
npx tsc --noEmit
npx tsc --noEmit --noUnusedLocals --noUnusedParameters
npm test
npm run lint
npm run build
```

Focus tests: `tests/generation-timing-telemetry.test.ts`,
`tests/generation-reliability.test.ts`, `tests/generation-checkpoints.test.ts`,
`tests/generation-observability.test.ts`,
`tests/generation-scheduler-refill.test.ts`.

No test, typecheck, lint or build was run by the agent.
