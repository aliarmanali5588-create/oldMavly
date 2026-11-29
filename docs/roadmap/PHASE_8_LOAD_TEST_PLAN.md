# Phase 8 — Load-Test Design

Static preparation only. No load test was executed. Do not run these scenarios against production. Real paid AI generation requires explicit developer authorization and a spending limit; prefer synthetic/mock provider workloads for infrastructure testing.

## Scenarios

Run in staging only, with distinct owner accounts so the per-user backlog cap of 10 does not dominate.

| Scenario | Admissions | Distinct owners | Purpose |
| --- | ---: | ---: | --- |
| A | 10 | 2 | Baseline admission, claim and cleanup |
| B | 50 | 10 | Backlog behavior and fair scheduling |
| C | 100 | 20 | Admission lock contention, queue lag |
| D | 250 | 50 | DB count/lock pressure, retry amplification |
| E | 500 | 100 | Backlog near half the global cap |
| F | 1,000 | 100+ | Global backlog and sustained drain, not 1,000 provider calls |

Global backlog cap is 2,000; per-user cap is 10; execution cap is 8 global / 2 per user (`supabase/migrations/63_generation_queue_capacity.sql:54-56,301-303`).

## Metrics to capture

- Admission latency and status (`accepted`, `rate_limited`, conflict).
- Queue wait time: `enqueued_at` → `claimed_at`.
- Claim latency and claim failure reasons from structured events.
- Worker execution time per job and `runElapsedMs - Σ invocationMs` queue time.
- Provider latency, attempt count, retry count, 429/quota classification.
- Error rate, retry rate, dead-letter rate.
- Database contention: advisory lock waits, `count(*)` duration, active connections.
- Backlog growth and drain time.
- Snapshot and activity row growth before/after.
- Verification queue lag and pass rate.
- E2B active sandboxes, creation failures, cleanup backlog.
- Cost per successful generation from `generation.usage_summary` and provider usage rows.

## Synthetic provider mode

Use a mock provider that returns deterministic, valid batches and usage metadata. Do not call OpenRouter. Verify the full durable path with synthetic output; this tests infrastructure, not model quality. Keep the canonical model unchanged.

## Real provider mode

Only with explicit developer authorization, a defined spending limit and staging credentials. Start with one run, not a 1,000-request test. Stop immediately on repeated 429/quota classification or unexpected cost growth.

## Worker termination test

For each scenario above, terminate one worker mid-job and confirm:
- Lease expires and recovery returns the run to `retry_wait`.
- Checkpoints are reused; unverified work may repeat but is bounded.
- No stale worker terminal write succeeds.
- No duplicate finalization, settlement or assistant message.
- Recovery events include reason/errorClass.

## Pass criteria

- No accepted job is silently discarded.
- No duplicate terminal success or settlement.
- Backlog never exceeds the configured global cap.
- Admission refusals are honest and bounded by retry-after.
- Provider attempts stay within the per-run ceiling.
- Verification and preview remain distinct from generation success.
- Cleanup backlog drains or is observable and alertable.

## Stop criteria

- Repeated `generation.claim_failed` or `worker_unavailable`.
- Provider 429/quota amplification.
- Database lock waits or connection pressure beyond the staging budget.
- Snapshot/activity growth beyond the staging storage budget.
- Any false success or lease-fencing failure: stop and fix before continuing.

## Not done

No load-test script was created because the repository has no approved synthetic provider harness and the developer controls staging credentials. The scenario definitions above are the safe preparation artifact. No production load test was run.
