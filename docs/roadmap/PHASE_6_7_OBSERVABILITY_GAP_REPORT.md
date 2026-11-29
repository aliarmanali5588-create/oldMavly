# Phase 6.7 — Observability Gap Report

Status: static audit plus source corrections. No tests, lint, typecheck, build, dev server, browser, SQL, migration, deployment or live log inspection was run.

## Baseline

Structured events are one JSON line per event through `src/lib/observability/events.ts`. The allowlist at `events.ts:188-331` controls fields; emitters at `events.ts:696-859` route severity. There is no external metrics vendor or event table (`events.ts:4-7`). No new event names were added in this phase.

## Findings and corrections

| Operator question | Static verdict before correction | Evidence / correction |
| --- | --- | --- |
| Why a generation failed | Covered, minor field gap | `run-agent.ts:4132-4145` emitted class but not the safe failure code. Added `reason: failure?.code` to `generation.failed`. |
| Why a worker did not claim | Covered | `worker.ts:135-201`, `:293-333`, `:368-374`, `:423-468` distinguish config, runtime, claim secret, service role, schema, authorization, provider status, RPC failure, empty and invalid results. No change. |
| Why a lease expired | Partially covered | Migration 16 records `LEASE_EXPIRED`; `worker.ts:811-818` emitted status/attempt/retry only. Added `errorClass` and `reason` from the recovery row. |
| Why a retry happened | Partially covered | `run-agent.ts:3943-3952` covered classification retries. Added retry/dead-letter events for `abandonClaim` and RPC dead-letter at `worker.ts` and `run-agent.ts`. |
| Why snapshot creation failed | Missing structured event | `snapshots.ts:233-265` used plain `console.error`; `run-agent.ts` logged result failure only. Added `generation.finalization_failed` with stage (`baseline_snapshot`/`result_snapshot`) and safe snapshot code. |
| Why verification was skipped or failed | Partially covered | Added `verification.enqueue_skipped` for `disabled` and `outside_cohort` in `enqueue.ts`; added `verification.unavailable` for `disabled` in `verification.ts`. Existing config/provider/rate-limit/failure events remain. |
| Why E2B preview failed | Partially covered | Added stage/reason to `sandbox.start_failed` and `sandbox.command.failed` for provider command failures in `service.ts`. Existing `sandbox.unavailable`, `provider_unreachable`, `egress` and command events remain. |
| Why sandbox cleanup is incomplete | Partially covered | Seven plain `console.warn` branches now emit `sandbox.cleanup.pending` with a bounded reason/errorClass. `sandbox.cleanup.untracked` remains reserved for a provider sandbox with no durable row. |
| How much AI provider usage was associated with a generation | Partially covered | Added `generation.usage_summary` on the RPC dead-letter path. Completion and ordinary terminal failure already emitted it. Per-call `generation.provider_attempt` and per-request `generation.provider_usage` remain. |

## Files changed for observability

- `src/lib/generation/worker.ts`
- `src/lib/mavly/run-agent.ts`
- `src/lib/runtime-sandbox/service.ts`
- `src/lib/sandbox/enqueue.ts`
- `src/lib/sandbox/verification.ts`

All added fields are already allowlisted (`reason`, `errorClass`, `stage`). No secret, token, prompt, file body, environment value or user data was added.

## Remaining gaps

1. `generation.provider_usage` omits token counts in the log event; they are persisted in the database. Add only if operators need log-only cost diagnosis.
2. `claim_failed` collapses the RPC error code. Preflight events cover actionable causes; no new event is justified yet.
3. Image and repair provider-request correlation remains a cost-accounting gap, tracked in the AI expenditure audit.
4. Live delivery of structured lines, retention and alert routing are NOT VERIFIED because no live log pipeline was inspected.

## Blocked checks

Tests, lint, typecheck, build, dev server, browser and live log inspection are BLOCKED by `AGENTS.md` or developer-controlled operations. No automated check result is claimed.
