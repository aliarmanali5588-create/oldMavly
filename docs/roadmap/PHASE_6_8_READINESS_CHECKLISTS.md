# Phase 6.8 — Readiness Checklists

All items are developer-controlled. The agent did not execute SQL, apply migrations, configure secrets, deploy, or call live providers.

## Migration readiness

- [ ] `03`, `10`, `16`, `17`, `19`, `63`, `71`, `75`, `77`, `80`, `86`, `88`, `89` applied in staging and production in numeric order.
- [ ] `generation_worker_schema_version()` returns at least 75.
- [ ] `verification_schema_version()` returns at least 19 where verification is enabled.
- [ ] `engineering_model_verification_schema_version()` and `provider_request_usage_schema_version()` return 86.
- [ ] `agent_activity_schema_version()` returns 89.
- [ ] `provider_cost_schema_version()` returns 77.
- [ ] Runtime path: `34`, `57`, `58`, `64` applied and `runtime_sandbox_schema_version()` compatible.
- [ ] Claim-secret SHA-256 seeded through a privileged session; direct `claim_generation_job` access remains revoked.
- [ ] Confirm applied state through RPC reads; repository files alone are not proof.

Status: **BLOCKED / NOT VERIFIED**. `AGENTS.md:388-390` records migration 86 as unapplied and no fresh Railway evidence; migration 89 applied state is not confirmed anywhere in source.

## Railway readiness

- [ ] `SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `CRON_SECRET`, `MAVLY_GENERATION_WORKER_EXECUTION`, `MAVLY_GENERATION_WORKER_CLAIM_SECRET` configured without exposing values.
- [ ] Four Railway IDs configured: project, environment, service, deployment.
- [ ] `OPENROUTER_API_KEY` configured and account access verified for `deepseek/deepseek-v4.1-flash`.
- [ ] Worker identity fixed to `railway-generation-worker`.
- [ ] Loopback tick refuses non-Railway environments and validates the bearer proof.
- [ ] Fresh non-generation model evidence recorded within the 90-second window.
- [ ] Lease renewal, retry recovery and activity persistence observed in a live staging run.

Status: **BLOCKED / NOT VERIFIED**.

## E2B readiness

- [ ] `E2B_API_KEY` and `MAVLY_RUNTIME_SANDBOX_TEMPLATE` configured server-only.
- [ ] Admin connection check passes: create, echo, verify, terminate.
- [ ] `Sandbox.create` idempotency key accepted by SDK 2.62.0.
- [ ] Timeout adoption finds exactly one matching sandbox; ambiguous results are refused.
- [ ] Runtime install, startup and health probe pass for one staging project.
- [ ] Cleanup outbox drains after failed install, runtime crash and expired sandbox.
- [ ] Stop confirms provider termination before marking the row stopped.

Status: **NOT VERIFIED**. Adapter/SDK wiring is statically PASS; no live provider call was made.

## Automated validation

- [ ] `npm test`
- [ ] `npx tsc --noEmit`
- [ ] `npx tsc --noEmit --noUnusedLocals --noUnusedParameters`
- [ ] `npm run lint`
- [ ] `npm run build`

Status: **BLOCKED** by `AGENTS.md:29-35` for agents. Human developer must run them.
