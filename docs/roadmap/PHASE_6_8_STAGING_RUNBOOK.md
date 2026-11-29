# Phase 6.8 — End-to-End Staging Runbook

Static preparation only. No staging environment, credential, migration or deployment was used by the agent. Every stage below requires developer-controlled execution and evidence capture.

## Prerequisites

- Staging Supabase project with migrations applied in the order in `PHASE_6_7_OPERATIONAL_RUNBOOK.md`.
- Railway worker service with the required environment names and seeded claim-secret hash.
- OpenRouter account access to `deepseek/deepseek-v4.1-flash`, verified through the worker's non-generation model listing.
- E2B API key and a valid template, if preview validation is in scope.
- Verification sandbox enabled only for an explicit staging project cohort.
- A dedicated staging owner account and one disposable project.

## Stage-by-stage expectations

### 1. User prompt

- Expected: authenticated owner submits one prompt with a unique `clientRequestId`.
- Evidence: request id, project id, prompt hash (not prompt text in logs), timestamp.
- Failure: `400 VALIDATION`.
- Recovery: resubmit with the same request key; it must resolve to the same project/run.

### 2. Authentication and ownership

- Expected: verified Supabase session; project owned by the caller.
- Evidence: `401` absent, ownership check passes.
- Failure: `401 UNAUTHENTICATED` or ownership denial.
- Recovery: sign in as the owner; never bypass ownership.

### 3. Admission

- Expected: production config present, model gate passes, server-decided cost, `create_generation_job` returns a run.
- Evidence: `generation.accepted`, run id, `dispatch_mode = worker`.
- Failure: `503 BACKEND_NOT_CONFIGURED`, `503 MODEL_UNAVAILABLE`, `409` conflict, `429` backlog.
- Recovery: fix configuration or model evidence; resolve conflict; wait for backlog to drain.

### 4. Durable queue

- Expected: `project_runs` row in `queued`, no inline execution.
- Evidence: row stage, `enqueued_at`, idempotency key.
- Failure: `MIGRATION_REQUIRED` if the RPC is missing.
- Recovery: apply migrations 10/16/63.

### 5. Worker claim

- Expected: loopback bearer tick, schema marker at least 75, claim proof, owner recheck, fresh lease token.
- Evidence: `generation.claimed` with worker id, attempt, lease seconds.
- Failure: `generation.worker_unavailable` with a specific reason, or `generation.claim_failed`.
- Recovery: fix env, hash, marker or provider evidence; the next tick retries.

### 6. AI generation

- Expected: bounded manifest, bounded batches, streamed responses, checkpoints persisted.
- Evidence: `generation.provider_attempt` per call, `generation.usage_summary`, checkpoint rows.
- Failure: classified retryable vs non-retryable; retry only within ceilings.
- Recovery: next attempt resumes from verified checkpoints only.

### 7. File persistence

- Expected: atomic `persist_generation_batch` with lease token.
- Evidence: batch rows with per-path hashes, `filesWritten`.
- Failure: lease-lost write rejected.
- Recovery: resume skips only matching verified paths.

### 8. Snapshot

- Expected: baseline before the run, result snapshot after changed source.
- Evidence: snapshot id, kind, status `ready`, source hash, file count.
- Failure: `generation.finalization_failed` with stage and safe code.
- Recovery: fix storage cause; resume. A failed snapshot is never a recovery point.

### 9. Finalization

- Expected: fenced terminal write; terminal activity published before finish.
- Evidence: `generation.completed`, `finished_at`, lease cleared.
- Failure: `finish_not_applied` when superseded.
- Recovery: no write; observe the current lease owner.

### 10. Verification

- Expected: handoff only for worker + changed source + ready snapshot.
- Evidence: `verification.enqueued`, then build/runtime/health stages.
- Failure: `verification.enqueue_skipped` (disabled, outside cohort, rate limited) or `verification.unavailable`.
- Recovery: generation success is unchanged; fix config/provider and let the next tick proceed.

### 11. Build

- Expected: isolated build exits 0.
- Evidence: `verification.build` with exit code and duration.
- Failure: `build_failed`.
- Recovery: bounded repair writes a new immutable snapshot and requeues.

### 12. Runtime

- Expected: validated production server starts on loopback.
- Evidence: `verification.runtime` with stage notes.
- Failure: `runtime_start_failed`.
- Recovery: repairable class only; otherwise terminal failure.

### 13. Health check

- Expected: sandbox-local `2xx`/`3xx`.
- Evidence: `verification.health` with HTTP status.
- Failure: `health_check_failed`.
- Recovery: bounded repair or truthful failure.

### 14. Preview

- Expected: `POST /api/runtime/{projectId} { action: "ensure" }` returns `ready` with a validated preview host.
- Evidence: runtime sandbox row, provider sandbox id, preview URL, readiness probe status.
- Failure: `503 MIGRATION_REQUIRED`, `503 RUNTIME_SANDBOX_NOT_CONFIGURED`, `409` busy/cleanup pending.
- Recovery: drain cleanup outbox, stop/restart, re-provision from persisted files. Never write back to `project_files`.

## Evidence bundle to collect

For one staging run: request id, project id, run id, trace id, worker id, lease token prefix (not the full token if policy forbids), claim attempt, provider attempt ids, usage summary, snapshot id/hash/status, finalization outcome, verification id and stage results, runtime sandbox id, preview URL and health status, cleanup job id and final state.

## Honest status

Static implementation is coherent. Staging execution is NOT RUN. Production readiness is BLOCKED until the developer completes migrations, secrets, model evidence, deployment and this runbook with recorded evidence.
