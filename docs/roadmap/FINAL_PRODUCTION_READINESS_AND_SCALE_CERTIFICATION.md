# Mavly — Final Production Readiness & Scale Certification

Date: 2026-11-29  
Branch: `main`. HEAD at inspection: `a882925` (`fix(api): use byte length for request body size validation`).  
Working tree at inspection: clean. Uncommitted work created by this mission: two regression-test files only (listed in section B). No unrelated work was overwritten.  
Automated verification: **NOT RUN**. `AGENTS.md:29-35` prohibits agents from running tests, lint, typecheck, builds, dev servers, browser automation or HTTP probes. No SQL, migration, deployment, paid generation, load test, commit or push was performed.

Status vocabulary used throughout: **PASS**, **FAIL**, **NOT RUN**, **BLOCKED**, **NOT VERIFIED**. A static source check that passes is not live evidence.

---

## A. Executive summary

What was actually implemented across the roadmap and this mission:

- Generation, lease, verification, E2B cleanup and gateway observability corrections: implemented in source, committed externally as `85d48e8`.
- Two confirmed defects from the Phase 9 gate: fixed in source, committed externally as `a882925` (UTF-8 byte-accurate gateway body cap; sanitizer-safe `sandbox.command.failed` reason).
- Regression coverage for those corrections: added to two existing test files in this mission. **NOT RUN** under repository policy.
- Operational, staging, capacity, load-test, backend and Phase 9 reports: written. They are procedures and evidence requirements, not runtime proof.

What was actually validated: static source inspection, migration file/RPC/caller consistency, `git diff --check`, and cross-checking every roadmap claim against the tree. No live system was exercised.

What remains blocked: all automated checks, applied-migration evidence for 86 and 89, Railway worker live operation, OpenRouter account entitlement evidence, live E2B lifecycle, real end-to-end generation, actual provider cost measurement, and staging load-test evidence.

**Overall readiness verdict: NOT READY for production.** Source-level work is coherent; no live evidence exists for the release gates.

---

## B. Source implementation audit

### Files changed by the roadmap (already committed at `85d48e8`)

| File | Change | Root cause / purpose |
| --- | --- | --- |
| `src/lib/generation/worker.ts` | Extended claim-failure, lease-recovery and abandoned-claim events | Operators could not tell why a job was not claimed, why a lease was recovered, or why a retry/dead-letter happened |
| `src/lib/mavly/run-agent.ts` | Added finalization-failure event, failure reason/error class/duration/files, explicit `traceId` threading | Snapshot failures and terminal failures were not correlated to a run trace |
| `src/lib/sandbox/enqueue.ts` | Added `verification.enqueue_skipped` for disabled and outside-cohort | Skipped verification was silent |
| `src/lib/sandbox/verification.ts` | Added `verification.unavailable` when verification is disabled | Disabled verification was indistinguishable from a missing result |
| `src/lib/runtime-sandbox/service.ts` | Added structured cleanup-pending and provider-command-failure events | Cleanup enqueue/finalize failures were plain warnings with no run correlation |
| `src/app/api/app/v1/apps/_shared.ts` | Pre-read `content-length` guard | Oversized public gateway bodies were buffered before rejection |

### Confirmed defects corrected at `a882925`

1. **Gateway byte/character mismatch.** `MAX_BODY_CHARS` is a byte budget but the post-read check used `text.length`. A multibyte JSON body could exceed the intended 32 KB cap while passing the check. Corrected to `Buffer.byteLength(text, "utf8") > MAX_BODY_CHARS`, matching `src/app/api/app/v1/_shared.ts`. Contract preserved: oversized bodies still return 413.
2. **Dropped observability field.** `reason: command.command` is rejected by the event sanitizer's `reason` allowlist for path-like values, so the diagnostic field was silently dropped. Corrected to the fixed safe literal `provider_command_failed`; the provider error code remains in `errorClass`.

### Files changed in this mission (uncommitted)

| File | Change | Status |
| --- | --- | --- |
| `tests/api-guards.test.ts` | Two real `readBody` tests: multibyte body over 32 UTF-8 KB rejected with 413; small multibyte body accepted and parsed | Written, **NOT RUN** |
| `tests/generation-observability.test.ts` | Three tests: path-like reason is rejected by sanitizer; fixed reason survives; source-contract assertions for finalization/lease/verification-skip observability | Written, **NOT RUN** |

No production source was changed in this mission. No model/provider, generation architecture, queue, lease model, credit semantics, auth/RLS, snapshot architecture or E2B isolation was changed.

### Regression coverage status

- Gateway multibyte body cap: covered by a real test, **NOT RUN**.
- `sandbox.command.failed` safe reason: covered indirectly by sanitizer tests plus source-contract assertions, **NOT RUN**.
- Finalization-failure trace/stage, lease-recovery fields, verification-skip reasons: covered by source-contract assertions, **NOT RUN**.
- Live E2B adoption/cleanup, Railway claim, OpenRouter entitlement, end-to-end generation: no automated coverage executed; **BLOCKED** by environment and repository policy.

### Existing functionality preserved

Static review found no change to status contracts, RPC signatures, RLS/grants, billing, ownership, queue limits, model selection or provider routing. `git diff --check`: **PASS** at inspection and after the test additions.

---

## C. Automated validation

### Exact policy

`AGENTS.md:29-35`: agents must not run any automated verification, including test runners, lint, typecheck, builds, dev servers, browser automation or manual HTTP probes. Static inspection and `git diff` are allowed. The developer runs checks before merge.

### Required human-run commands

```bash
npm install                                          # Node 20+
npx tsc --noEmit
npx tsc --noEmit --noUnusedLocals --noUnusedParameters
npm test                                             # Node 22.6+
npm run lint
npm run build && npm start
```

### Results

| Check | Status | Evidence |
| --- | --- | --- |
| `npm test` | **NOT RUN** / **BLOCKED** by `AGENTS.md` | No agent-run test execution |
| Targeted regression tests | **NOT RUN** / **BLOCKED** by `AGENTS.md` | Tests written, not executed |
| `npx tsc --noEmit` | **NOT RUN** / **BLOCKED** by `AGENTS.md` | No agent-run typecheck |
| Unused local/parameter check | **NOT RUN** / **BLOCKED** by `AGENTS.md` | No agent-run typecheck |
| `npm run lint` | **NOT RUN** / **BLOCKED** by `AGENTS.md` | No agent-run lint |
| `npm run build` | **NOT RUN** / **BLOCKED** by `AGENTS.md` | No agent-run build |
| Dev server / HTTP probe | **NOT RUN** / **BLOCKED** by `AGENTS.md` | No server started |
| `git diff --check` | **PASS** | Run twice; no whitespace errors |
| Static source/RPC/caller audit | **PASS** | See sections D–K |

No failure was observed because no automated check was run. No result is represented as passed without execution.

---

## D. Database readiness

### Migration order and evidence

| Migration | Purpose | Dependencies | Expected marker | TS callers | File exists | Applied evidence | Status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `16_durable_generation_worker.sql` | Queue, leases, retries, recovery | 10, 03 | `generation_worker_schema_version()` >= 75 via later migration | `src/lib/mavly/store.ts:1417`, `src/lib/generation/verification.ts:154` | Yes | None | **NOT VERIFIED** |
| `19_runtime_verification.sql` | Verification/repair state, 7-arg enqueue | 17 | marker 19 | `src/lib/sandbox/*` | Yes | None | **NOT VERIFIED** |
| `31_credit_foundation.sql` | Credit accounts/ledger/reservations | 30 | marker 31 | `src/lib/credits/*` | Yes | None | **NOT VERIFIED** |
| `34_runtime_sandboxes.sql` | Runtime sandbox lifecycle | 33 | marker 34 | `src/lib/runtime-sandbox/store.ts` | Yes | None | **NOT VERIFIED** |
| `57_runtime_multi_framework.sql` | nextjs/expo_web frameworks | 34 | marker 57 | `src/lib/runtime-sandbox/*` | Yes | None | **NOT VERIFIED** |
| `58_runtime_sandbox_cleanup_reliability.sql` | Cleanup outbox, cascade-safe cleanup | 57 | marker 58 | `src/lib/runtime-sandbox/*` | Yes | None | **NOT VERIFIED** |
| `64_runtime_sandbox_hardening.sql` | Runtime hardening | 58 | marker 64 | `src/lib/runtime-sandbox/*` | Yes | None | **NOT VERIFIED** |
| `71_railway_worker_identity_and_aws_retirement.sql` | Worker identity, claim proof, `claim_generation_job_railway` | 70 | marker 71 | `src/lib/mavly/store.ts:1507`, `src/lib/generation/worker-config.ts:42` | Yes | None | **NOT VERIFIED** |
| `75_worker_claim_constant_time.sql` | Constant-time claim proof | 74 | marker 75 | Claim path | Yes | None | **NOT VERIFIED** |
| `76_customer_hosting_fencing_hardening.sql` | Hosting fencing | 75 | marker 76 | Hosting paths | Yes | None | **NOT VERIFIED** |
| `77_inline_provider_cost.sql` | Run-level inline cost RPC | 76 | marker 77 | `src/lib/mavly/provider-cost.ts` | Yes | None | **NOT VERIFIED** |
| `86_canonical_engineering_model_request_usage.sql` | Canonical model constraint, per-request usage RPC | 85 | `engineering_model_verification_schema_version()` at line 158; `provider_request_usage_schema_version()` at line 670 | `src/lib/ai/model-verification.ts:127,181`; `src/lib/mavly/provider-usage.ts:169` | Yes | None | **NOT VERIFIED** |
| `88_remove_persisted_agent_rules.sql` | Removes legacy `.mavly/.agentrules.md` | 87 | No marker | Migration only | Yes | None | **NOT VERIFIED** |
| `89_agent_activity_durable_sequence.sql` | Durable activity sequence, lease fencing | 88 | `agent_activity_schema_version()` returns 89 at line 215 | `src/lib/agent-activity/store.ts:98-131` | Yes | None | **NOT VERIFIED** |

### Migration 86 detailed check

- Canonical model in source: `ENGINEERING_MODEL_ID = "deepseek/deepseek-v4.1-flash"` (`src/lib/ai/models.ts:29`); catalog contains only that model (`models.ts:39`).
- `record_engineering_model_verification` RPC signature matches the TS caller (`model-verification.ts:181`).
- `record_openrouter_request_usage` RPC parameters match `src/lib/mavly/provider-usage.ts:169-200`; `p_attempt_id` maps to `attempt_key = 'provider:' || p_attempt_id` (migration 86:286) with `on conflict (attempt_key) do update` (86:375), so repeated writes are idempotent and preserve known values.
- Admission fail-closed is implemented in `src/lib/ai/model-verification.ts` (`MIGRATION_REQUIRED` mapping) and `src/lib/ai/openrouter.ts:215-223`.
- Source compatibility: **PASS**. Applied state: **NOT VERIFIED**.

### Migration 89 detailed check

- `append_agent_activity_event` is `security definer`, revoked from public/anon/authenticated and granted to `service_role` only (89:189-197).
- Fencing uses `p_lease_token`, `p_claimed_at`, `p_lease_seconds` (89:63-65) with `lease_expires_at < v_now` rejection (89:102). TS caller passes the same three parameters (`store.ts:129-131`). No `p_job_attempt` remains.
- Duplicate identical events return `{status:'duplicate', inserted:false}`; conflicting sequences raise `SEQUENCE_CONFLICT`; stale sequences raise `SEQUENCE_STALE`; terminal runs raise `RUN_FINISHED` (89:125-163).
- The function is dropped and recreated with the identical type signature (89:40-44) to avoid Postgres parameter-rename errors; no table row is touched.
- Source compatibility: **PASS**. Applied state: **NOT VERIFIED**.

### Developer-controlled staging migration checklist

1. Snapshot the database and record the current migration ledger.
2. Confirm all earlier migrations through 85 are applied and no marker is missing.
3. Apply 86, then 88, then 89 in filename order; do not re-run historical migrations.
4. Postcheck: query only the marker functions and RPC existence/signatures. Do not print secret values.
5. Run the human-run test/typecheck/lint/build commands, then execute the staging scenario in section H.
6. Record the actual marker values and timestamps in the release ticket. Until then, database readiness is **NOT VERIFIED**.

---

## E. Railway readiness

### Required configuration (names only; no values)

`SUPABASE_SERVICE_ROLE_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, `OPENROUTER_API_KEY`, `CRON_SECRET`, `MAVLY_GENERATION_WORKER_EXECUTION`, `MAVLY_GENERATION_WORKER_CLAIM_SECRET`, `RAILWAY_PROJECT_ID`, `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_SERVICE_ID`, `RAILWAY_DEPLOYMENT_ID`.

Names are confirmed in `src/lib/generation/worker-config.ts:29,38,40,44` and the worker tick route. Values: **NOT VERIFIED**.

### Implementation checks

| Requirement | Evidence | Status |
| --- | --- | --- |
| Worker identity | Fixed `railway-generation-worker` (`worker-config.ts:42`); migration 71 enforces it | Static **PASS**, live **NOT VERIFIED** |
| Claim authentication | `verifyWorkerClaimAuthorization` requires `MAVLY_GENERATION_WORKER_CLAIM_SECRET` >= 32 chars (`src/lib/mavly/store.ts:1450-1491`); `claim_generation_job_railway` calls `mavly_private.assert_generation_worker_claim` (71:130-145) | Static **PASS**, secret seeded **NOT VERIFIED** |
| Runtime proof | Four Railway ID variables required by config | Static **PASS**, live **NOT VERIFIED** |
| Schema markers | Worker preflight requires >= 75; 86/89 gates are separate | Static **PASS**, applied state **NOT VERIFIED** |
| Lease renewal | `startLeaseRenewal` with three consecutive rejections before `generation.lease_lost` | Static **PASS**, live **NOT VERIFIED** |
| Expired lease recovery | `recoverExpiredGenerationLeases(client, 5)` and orphan recovery | Static **PASS**, live **NOT VERIFIED** |
| Retry / dead-letter | `abandonClaim` emits retry, dead-letter or worker error | Static **PASS**, live **NOT VERIFIED** |
| Queue backlog recovery | Orphaned queued runs recovered in worker/api paths | Static **PASS**, live **NOT VERIFIED** |
| Shutdown handling | Existing signal/deadline handling preserved | Static **PASS**, live **NOT VERIFIED** |
| Activity persistence | Migration 89 RPC + lease-fenced TS caller | Static **PASS**, applied/live **NOT VERIFIED** |

Railway worker live operation: **NOT VERIFIED**.

---

## F. OpenRouter readiness

- Canonical model: `deepseek/deepseek-v4.1-flash` (`src/lib/ai/models.ts:29`). No tiers, fallback or additional provider. **PASS** (source).
- Credential availability: `OPENROUTER_API_KEY` name present; value **NOT VERIFIED**.
- Account model-list evidence: worker records 90-second status bound to runtime identity and credential fingerprint via migration 86; production admission and worker claim fail closed without fresh evidence (`src/lib/ai/model-verification.ts`, `src/lib/ai/openrouter.ts:215-223`). Live evidence: **NOT VERIFIED**.
- Exact-model authorization: catalog membership checked before any network call (`openrouter.ts:207-214`); adapter repeats exact-model check before completion. Static **PASS**.
- Evidence freshness: `MODEL_VERIFICATION_TTL_MS = 90_000` (`src/lib/ai/model-verification.ts:8`). Static **PASS**.
- Pre-completion check: implemented. Live **NOT VERIFIED**.
- Usage accounting: per-request RPC keyed by pre-request attempt ID; idempotent upsert. Static **PASS**, actual rows **NOT VERIFIED**.
- Provider failure handling: streamed absolute/idle bounds, cancellation treated as failure, timeout reduces batch scope rather than repeating identical request. Static **PASS**.
- No paid generation was run to check entitlement; the non-generation model-list path is the intended mechanism.

OpenRouter live entitlement: **NOT VERIFIED**.

---

## G. E2B readiness

Installed SDK: `e2b` 2.62.0 (`package.json:46`, `node_modules/e2b/package.json`). Source-level lifecycle:

| Stage | Implementation | Status |
| --- | --- | --- |
| Creation | `Sandbox.create({ template, timeoutMs, metadata, idempotencyKey, apiKey })` (`e2b-provider.ts:206`) | Static **PASS**, live **NOT VERIFIED** |
| Idempotency | Per-record key `mavly-${record.id}` (`service.ts:1109-1126`) | Static **PASS**, live **NOT VERIFIED** |
| Metadata assignment | `mavly-record` and `mavly-create-key` (service.ts:1113-1115) | Static **PASS**, live **NOT VERIFIED** |
| Client timeout | `createTimeoutMs` in `RuntimeCreateOptions` (`types.ts:261`) | Static **PASS**, live **NOT VERIFIED** |
| Late-create adoption | Bounded `Sandbox.list` with metadata/state filter, `MAX_LOOKUP_PAGES = 3`, exactly-one-match requirement (`e2b-provider.ts:221-242`) | Static **PASS**, live **NOT VERIFIED** |
| Dependency install | `npm ci`/`npm install --ignore-scripts --no-audit --no-fund --no-progress` (`policy.ts:478`) | Static **PASS**, live **NOT VERIFIED** |
| Runtime startup | Framework dev commands (`frameworks.ts:156`) | Static **PASS**, live **NOT VERIFIED** |
| Preview host validation | `previewHostFromUrl` gate (`service.ts:1384`) | Static **PASS**, live **NOT VERIFIED** |
| Health check | Readiness probe distinct from build/runtime | Static **PASS**, live **NOT VERIFIED** |
| Runtime crash | Failure paths emit `sandbox.start_failed` / `sandbox.command.failed` | Static **PASS**, live **NOT VERIFIED** |
| Sandbox expiration | Expiry enqueue paths (`service.ts:759,814`) | Static **PASS**, live **NOT VERIFIED** |
| Cleanup outbox | Owner-checked lifecycle RPCs and bounded retries | Static **PASS**, live **NOT VERIFIED** |
| Provider termination | `Sandbox.kill` used by cleanup | Static **PASS**, live **NOT VERIFIED** |
| Orphan reconciliation | Metadata-scoped list/kill with exact record match | Static **PASS**, live **NOT VERIFIED** |

Safety checks: no cross-project adoption (exact metadata match), no cross-project cleanup (same match), no secrets in browser code, no generated code executed on the Mavly server, no false `ready` without health, no stale source revision accepted as current, bounded lifetime and bounded cleanup retries. All are static **PASS**; live behavior **NOT VERIFIED**. A mocked test does not prove live E2B operation.

E2B live creation and cleanup: **NOT VERIFIED**.

---

## H. End-to-end generation evidence

### Reproducible staging workflow (developer-controlled)

Use one test project and one simple representative website prompt. Do not run paid generation without explicit authorization and a spending limit.

| Step | Action | Expected evidence | Failure behaviour |
| --- | --- | --- | --- |
| 1 | Create project | Project ID, owner | Stop if ownership fails |
| 2 | Submit website prompt | Run ID, request trace ID | Stop if admission fails closed |
| 3 | Confirm durable queue admission | `project_runs` row, queue state, admission result | Check migration 63/86 and credit policy |
| 4 | Confirm Railway worker claim | Worker ID `railway-generation-worker`, claim token, lease expiry | Check claim secret, runtime proof, model evidence |
| 5 | Confirm source persistence | Persisted file paths, checkpoint rows | Check snapshot/finalization failure events |
| 6 | Confirm ready result snapshot | Snapshot ID, source hash, `status=ready` | Run must not report success |
| 7 | Confirm terminal generation state | Terminal status, finished_at, no stale lease | Check fencing and duplicate delivery |
| 8 | Confirm verification result | Verification ID, stage results | Skipped/unavailable must be explicit |
| 9 | Confirm build/runtime/health independently | Three separate outcomes | Build success must not imply health |
| 10 | Confirm E2B preview | Preview URL, provider sandbox ID, health status | No `ready` without health |
| 11 | Confirm cleanup | Outbox row, provider termination confirmation | Pending cleanup must block deletion |
| 12 | Record actual provider usage and cost | Provider request IDs, tokens, reported cost, retry/repair counts | Missing usage stays missing, not invented |

### Actual run evidence

No staging run was executed. Run ID, project ID, queue admission, worker claim, provider request IDs, token usage, retry count, persisted paths, snapshot ID/hash, finalization, verification ID, build/runtime/health, preview URL/status and cleanup confirmation: **NOT VERIFIED**.

Generation success must remain separate from build/runtime/preview success. No single `done` state may hide a failed stage.

End-to-end generation: **NOT VERIFIED**.

---

## I. AI cost report

### Measurement procedure

For one run, join `ai_usage_attempts` rows by `run_id` and `attempt_key`, then compute:

- Provider requests: count of rows with a provider attempt ID.
- Input/output tokens: sum `prompt_tokens`, `completion_tokens`, and other token columns where present.
- Provider-reported cost: sum `actual_cost_usd` only where `cost_source` and `reconciliation_status` mark it known; otherwise report unknown.
- Retry attempts: count by `p_attempt_index`/`p_phase_attempt` and retry reason.
- Repair attempts: count verification repair rows tied to the run.
- Failed/interrupted requests: count by error class and finish reason.
- Duplicate requests: count repeated `attempt_key` writes; migration 86's upsert makes these idempotent.
- Image generation: separate from text; use image usage records only.
- Cost per successful generation: total attributable provider cost divided by successful generations, using only rows whose run reached a valid terminal success with a ready snapshot.
- Keep generation, verification, repair, image, infrastructure and E2B costs separate.

Do not convert internal credits to provider spend. Do not invent pricing. If no real usage rows exist, report **NOT VERIFIED**.

### Accounting audit

- `persistProviderRequestUsage` skips when no attempt ID (`provider-usage.ts:148`), emits an outcome, and does not invent a cost.
- Migration 86 upserts on `attempt_key`, preserving known values and not downgrading them (86:375+).
- `emitProviderCostOutcome` emits `generation.provider_cost` with `status`, `reason`, `attempt`, `costUsd`, `costKnown` (`provider-cost.ts:245`).
- Interrupted requests may still incur provider charges; the stream contract captures usage from aborted bodies where available (`openrouter.ts:283-300`). This is a residual risk, not a measured loss.

Actual provider usage and cost per successful generation: **NOT VERIFIED**. No paid experiment was run.

---

## J. 1,000-request capacity report

### Revalidated figures against current source

| Layer | Current value | Evidence | Status |
| --- | --- | --- | --- |
| Concurrent incoming HTTP requests | No measured limit | No load test run | **NOT VERIFIED** |
| Accepted queued generation jobs | 10 per user, 2,000 global backlog | `63_generation_queue_capacity.sql:54-55,213-214` | Static **PASS** |
| Active generation workers | 2 per user, 8 global execution cap | `63_generation_queue_capacity.sql:301-302,328,347` | Static **PASS** |
| Active OpenRouter requests | Bounded by active workers and per-run attempt ceiling (default 12, max 40) | `src/lib/ai/agent.ts:818-826` | Static **PASS** |
| Active verification jobs | Separate claim RPC; no measured concurrency | `src/lib/generation/verification.ts` | **NOT VERIFIED** |
| Active E2B sandboxes | No measured concurrency limit | Runtime config/store | **NOT VERIFIED** |

The earlier audit figure of 1,000 admissions into a bounded queue with 8 global active executions is consistent with current source. It is a static model, not a benchmark.

### Capacity model and constraints

- Admission is bounded and fails with explicit overload responses; accepted jobs are not silently lost.
- Queue drain time depends on provider latency and the 8-execution cap; no measured throughput exists.
- Retry amplification is bounded by the per-run attempt ceiling and absolute deadlines, but real amplification is unmeasured.
- Database connection capacity, provider rate limits, sandbox concurrency and storage growth: **NOT VERIFIED** without infrastructure evidence.
- 1,000 concurrent admissions is a plausible admission target only after load testing. 1,000 concurrent generation executions is **not** supported by the current architecture and is not claimed.

### Staged load validation plan

Stages: 10, 50, 100, 250, 500 and 1,000 concurrent admissions. Use synthetic/mock provider workloads for infrastructure tests. Never load-test production. Paid AI requests require explicit authorization and a defined spending limit.

Measure at each stage: admission latency, queue wait, claim latency, completion time, error rate, retry rate, provider latency, database contention, backlog growth, resource utilization, cost per successful generation, and recovery after worker termination. Do not raise concurrency limits without measured evidence and a safety analysis.

Controlled staging load-test evidence: **NOT RUN** / **BLOCKED**. 1,000 concurrent admission readiness: **NOT VERIFIED**. 1,000 concurrent execution readiness: **NOT SUPPORTED** by current source.

---

## K. Backend and integration readiness

| Capability | Classification | Evidence / blocker |
| --- | --- | --- |
| Managed Neon provisioning | Implemented, unverified | Code-complete, opt-in; requires `MAVLY_MANAGED_BACKENDS_ENABLED`, `NEON_API_KEY`, `NEON_ORG_ID`, `NEON_REGION_ID`, `MAVLY_NEON_AGENT_PLAN_APPROVED`, migrations 30/35, encryption key, live Neon Agent Plan approval |
| Project/database mapping | Implemented, unverified | Migration 30/35 registry; no live provisioning |
| Connection lifecycle | Implemented, unverified | Ciphertext URI bound to user/project/registry; no live run |
| Secret storage | Implemented, unverified | `MAVLY_PROJECT_SECRETS_ENCRYPTION_KEY` required; no live secret write verified |
| Generated app data API | Implemented, unverified | Parameterized Mavly-authored SQL, scoped by session user; public gateway byte cap now enforced; no live generated app request |
| Schema migration tracking | Implemented, unverified | Compiler is additive/idempotent; no live schema run |
| Provisioning retries / cleanup | Implemented, unverified | Ledgered runner; Neon resource is not deleted on project deletion |
| Integration authorization | Implemented, unverified | Owner/gateway/webhook RPCs; no live webhook |
| Credential revocation | Implemented, unverified | Project secret update/delete paths; no live revocation test |
| Per-project access controls | Implemented, unverified | RLS/owner checks static; no live cross-project attempt |
| Railway PostgreSQL as managed provider | Unavailable | Neon is the only wired provider; migration 30 constrains `provider='neon'` |
| Customer-owned Supabase OAuth | Documentation/design only | Product-retired/unsupported |
| Published generated server runtime exercising data API | Unavailable in this repository | No hosting runtime for generated Next.js server code |

No backend integration is claimed live. No new backend feature was added in this mission.

---

## L. Developer action checklist

Only developer-controlled actions remain:

1. Run `npx tsc --noEmit`, the unused-local/parameter variant, `npm test`, `npm run lint`, and `npm run build && npm start`. Record exact results.
2. Apply migrations in order through 89, including 86 and 89, after confirming 88. Do not execute SQL through an agent.
3. Verify marker functions and RPC signatures after migration; record values.
4. Configure Railway worker environment by variable name only; seed the claim secret hash through the privileged path; verify runtime identity and fresh model evidence.
5. Confirm the OpenRouter account is entitled to `deepseek/deepseek-v4.1-flash` using the non-generation model-list mechanism. Do not switch models.
6. Configure E2B credentials and a template that supports install/build/runtime; verify live create/adopt/health/kill/cleanup.
7. Deploy the matching application version (the developer handles deployment).
8. Execute the single-project staging scenario in section H with an explicit spending budget if paid generation is authorized.
9. Record actual provider usage and compute cost per successful generation using section I.
10. Run the staged load plan in section J against staging only, starting at 10 concurrent admissions.
11. Keep build, runtime, health and preview evidence separate in the release ticket.
12. Only after all of the above produce evidence, reconsider the production verdict.

No commit, push, deployment, migration application, secret exposure or paid generation was performed by this mission.

---

## M. Final readiness verdict

| Area | Verdict |
| --- | --- |
| Source code | **PASS** (static audit; two confirmed defects fixed; regression tests written) |
| Automated validation | **BLOCKED** (`AGENTS.md:29-35`; human-run commands in section C) |
| Database | **NOT VERIFIED** (migration files and callers consistent; applied state unknown) |
| Railway | **NOT VERIFIED** (source-ready; live worker/claim/runtime proof absent) |
| OpenRouter | **NOT VERIFIED** (canonical model fixed in source; account entitlement evidence absent) |
| E2B | **NOT VERIFIED** (SDK and implementation inspected; no live lifecycle proof) |
| End-to-end generation | **NOT VERIFIED** (no staging run) |
| Cost accounting | **NOT VERIFIED** (no real usage records measured) |
| Backend integrations | **NOT VERIFIED** (implemented but opt-in; no live provisioning/gateway proof) |
| Load testing | **NOT RUN** / **BLOCKED** (staging plan prepared only) |
| 1,000 concurrent admission readiness | **NOT VERIFIED** (bounded admission model exists; no measured load evidence) |
| 1,000 concurrent execution readiness | **FAIL** as a claim about current architecture (8 global executions; no design change authorized) |
| Overall production readiness | **NOT READY** |

This verdict is deliberately unchanged from the Phase 9 gate. Writing a certification does not create staging, migration, entitlement, E2B, cost or load evidence.
