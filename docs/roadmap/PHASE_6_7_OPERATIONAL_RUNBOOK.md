# Mavly Operational Runbook

Static preparation only. No secret values are included. No migration was applied and no deployment was performed by the agent. The developer owns database execution, GitHub, Railway/Vercel configuration and deployment.

## 1. Required migrations and order

Always follow `AGENTS.md` and `docs/runbooks/database-migrations.md`. Apply in numeric order. A file existing in the repository is not proof it is applied; verify with the corresponding schema-version RPC in the target database.

Core generation and worker:
1. `03_ai_builder.sql` — projects, files, messages, runs, ownership/RLS.
2. `10_generation_jobs.sql` — durable run columns, batches, admission RPC.
3. `16_durable_generation_worker.sql` — leases, retries, recovery, schema marker.
4. `17_verification_sandbox.sql`, then `19_runtime_verification.sql` — verification and bounded repair.
5. `63_generation_queue_capacity.sql` — backlog and execution caps.
6. `71_railway_worker_identity_and_aws_retirement.sql` — Railway-only claim secret hash, worker identity, lease fencing.
7. `75_worker_claim_constant_time.sql` — fixed-length claim proof; required by `generation_worker_schema_version() >= 75`.
8. `77_inline_provider_cost.sql` — run-level inline provider cost RPC.
9. `80_agent_activity_events.sql` — durable activity journal.
10. `86_canonical_engineering_model_request_usage.sql` — canonical model evidence and per-request usage. Required before production generation.
11. `88_remove_persisted_agent_rules.sql` — exact legacy rules file deletion.
12. `89_agent_activity_durable_sequence.sql` — durable sequence allocation RPC and lease fencing. Apply after 88.

Runtime preview:
- `34_runtime_sandbox.sql`, then `57_runtime_multi_framework.sql`, then `58_runtime_sandbox_cleanup_reliability.sql`, then `64_runtime_sandbox_hardening.sql`. Migration 64 is required by the current runtime message and lifecycle writes.

Other opt-in areas:
- Credits: `30_managed_backends.sql`, `31_credit_foundation.sql`, `32_credit_reliability_hardening.sql`; follow `docs/runbooks/credits.md`.
- Managed Neon: `30`, then `35_managed_backend_runtime.sql`, then `37_managed_backend_enrollment.sql`.
- Customer Railway hosting: `56`, `59`, `60`, `62`, `71`, `72`, `75`, `76` in the order recorded in `AGENTS.md`.
- Attachments: `73`, then `74_project_attachments_hardening.sql`.
- Admin: `52_admin_notifications_and_reporting.sql`, then `53_live_announcement_banner.sql`.

## 2. Schema markers to check

- `generation_worker_schema_version()` — must be at least 75 before a Railway worker claims.
- `provider_cost_schema_version()` — migration 77 returns 77.
- `agent_activity_schema_version()` — migration 89 returns 89.
- `engineering_model_verification_schema_version()` and `provider_request_usage_schema_version()` — migration 86.
- `runtime_sandbox_schema_version()` — runtime lifecycle compatibility.
- `generation_queue_schema_version()` — migration 63 capability report, not a preflight.

Use the application's existing RPC reads or a developer-controlled database client. Do not execute SQL as the agent.

## 3. Railway worker configuration

Required environment variable names only; never print values:
- `SUPABASE_SERVICE_ROLE_KEY`
- `NEXT_PUBLIC_SUPABASE_URL`
- `CRON_SECRET`
- `MAVLY_GENERATION_WORKER_EXECUTION`
- `MAVLY_GENERATION_WORKER_CLAIM_SECRET` (at least 32 characters; only its SHA-256 hash belongs in the private database schema)
- `RAILWAY_PROJECT_ID`
- `RAILWAY_ENVIRONMENT_ID`
- `RAILWAY_SERVICE_ID`
- `RAILWAY_DEPLOYMENT_ID`
- `OPENROUTER_API_KEY`

Worker identity is fixed: `railway-generation-worker`. Claim authorization requires the runtime IDs, claim proof and schema marker 75. The worker checks OpenRouter account model access before claiming; production admission and worker claims fail closed without fresh evidence and migration 86.

## 4. OpenRouter model verification

- Canonical model: `deepseek/deepseek-v4.1-flash`.
- The worker records non-generation account-model-list evidence bound to its runtime identity and credential fingerprint.
- Freshness window: 90 seconds.
- The adapter repeats the exact-model check before each paid completion.
- `src/lib/mavly/api.ts` returns `503 MODEL_UNAVAILABLE` when evidence is missing or stale.
- No fallback, tier or alternate provider is permitted.

## 5. E2B configuration

Required names:
- `E2B_API_KEY` (server-only)
- `MAVLY_RUNTIME_SANDBOX_TEMPLATE`
- `MAVLY_RUNTIME_SANDBOX_ENABLED`
- `MAVLY_RUNTIME_SANDBOX_PROJECTS` (optional; empty or `*` allows every eligible project)
- `MAVLY_RUNTIME_SANDBOX_CREATE_TIMEOUT_SECONDS` (optional, default 120, max 300)
- `MAVLY_RUNTIME_SANDBOX_PROVIDER_TIMEOUT_SECONDS` (optional)

The admin-only connection check creates a transient sandbox, runs an echo command, verifies output and terminates it. It does not prove project preview readiness. A per-record idempotency key and bounded metadata-scoped lookup handle late creation; ambiguous adoption is refused.

## 6. Staging generation process

1. Confirm migrations and markers in staging.
2. Confirm Railway worker configuration and fresh model evidence.
3. Submit one owned test project prompt through the authenticated UI.
4. Capture: request id, project id, run id, trace id, stage transitions, claim event, provider attempt ids, usage summary, snapshot id/hash, finalization outcome.
5. Confirm terminal generation status separately from verification and preview.
6. If verification is enabled for the cohort, confirm enqueue event, build/runtime/health stages and final status.
7. If preview is enabled, request `POST /api/runtime/{projectId} { action: "ensure" }` and confirm sandbox row, provider id, ready URL and health response.
8. Stop the sandbox and confirm provider termination and cleanup outbox completion.

## 7. Verification and repair

- Only a worker-dispatched run with changed user-owned source and a `ready` result snapshot may hand off to verification.
- Verification re-reads and re-hashes the immutable snapshot on every tick.
- `passed` requires build, runtime start and health check.
- Repair is bounded, fingerprint-guarded and writes a new immutable repair snapshot. Project files are never overwritten by repair.
- Skipped, unavailable, failed, passed and repaired remain distinct statuses.

## 8. Failure diagnosis

Use structured logs, not guesswork:
- `generation.failed` now includes the safe failure code in `reason`.
- `generation.lease_recovered` includes `errorClass`/`reason` from the recovery row.
- `generation.retry_scheduled` / `generation.dead_letter` cover abandoned claims and RPC dead-letter paths.
- `generation.finalization_failed` identifies baseline vs result snapshot and the safe snapshot failure code.
- `generation.usage_summary` is emitted on completion, ordinary terminal failure and RPC dead-letter.
- `verification.enqueue_skipped` / `verification.unavailable` cover disabled, outside-cohort and config/provider unavailable.
- `sandbox.start_failed` includes stage and reason; provider command failures emit `sandbox.command.failed`.
- `sandbox.cleanup.pending` covers enqueue/finalization/provider-destroy failures.

Never log secrets, tokens, full environment variables, prompts, file bodies or user data.

## 9. Recovery procedures

- Lease expired: recovery sweeps return the run to `retry_wait` with bounded backoff; do not clear checkpoints.
- Stale worker terminal write: fenced by lease token and expiry; expected to be rejected.
- Snapshot missing/failed: generation fails before success settlement and verification handoff. Resume after fixing the storage cause.
- Verification unavailable: generation success is unchanged; fix config/migration/provider and let the next tick retry.
- Sandbox cleanup pending: cleanup outbox retries independently; project deletion is blocked until provider termination is confirmed.
- Late create: metadata-scoped adoption accepts exactly one matching sandbox; ambiguous results remain untracked and must be reconciled manually.

## 10. Production rollout prerequisites

- Human-run `npm test`, typecheck, lint and build.
- Apply required migrations in staging, then production.
- Seed the Railway claim secret hash and record fresh model evidence.
- Verify OpenRouter account access to the canonical model.
- Deploy the matching application and worker version.
- Execute the staging scenario and collect evidence.
- Only then consider production rollout. Do not label Mavly production-ready without live evidence.
