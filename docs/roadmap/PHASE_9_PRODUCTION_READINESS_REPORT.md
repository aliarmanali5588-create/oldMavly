# Phase 9 — Production Readiness Validation & Release Gate

Date: 2026-11-29  
Repository: `main`. HEAD at inspection was `3a684d5`; during this gate the Phase 6.7–8 work was committed externally as `85d48e8` (`feat(observability): expand event emission for generation and sandbox lifecycles`). Final inspected HEAD: `85d48e8`.  
Working tree at inspection: six modified source files and untracked `docs/roadmap/` from Phases 6.7–8. After the external commit, the only uncommitted source changes are the two Phase 9 corrections listed below plus this untracked report. No pre-existing unrelated work was overwritten.  
Agent-run automated verification: none. `AGENTS.md:29-35` prohibits agents from running tests, lint, typecheck, builds, dev servers, browser automation or HTTP probes.

## 1. Executive summary

The roadmap report is accurate about what was attempted, but two of its claims needed correction after source-level validation:

1. The public gateway body guard compared `content-length` bytes to a character count and the post-read check used `text.length`. Multibyte JSON could exceed the intended 32 KB limit. Fixed to use `Buffer.byteLength(text, "utf8")`, matching the sibling gateway helper.
2. The new `sandbox.command.failed` event used `command.command` as `reason`. The observability sanitizer only accepts `reason` matching `^[A-Za-z0-9._:-]{1,80}$`, so values such as `./node_modules/.bin/vite` would be dropped. Fixed to the fixed safe reason `provider_command_failed`.

No other critical defect was found in the six source files. No SQL, migration, deployment, paid generation or load test was executed. The agent did not commit or push; commit `85d48e8` appeared during the audit from an external actor.

**Production readiness verdict: NOT READY.** Source changes are statically coherent, but migrations 86/89 applied state, Railway claim/model evidence, live E2B behavior, end-to-end staging generation and load-test evidence are absent.

## 2. Actual implementation versus documentation comparison

### Implemented source changes

| Change | Report claim | Actual source | Status |
| --- | --- | --- | --- |
| Generation failure reason | `generation.failed` includes safe failure code | `run-agent.ts` emits `reason: failure?.code ?? null` | Implemented |
| Lease recovery reason | `generation.lease_recovered` includes errorClass/reason | `worker.ts` reads `errorClass`, `error_code`, `last_error_class`, `reason` from recovery row | Implemented |
| Abandoned claim retry/dead-letter | Emits retry, dead-letter or worker error | `worker.ts:721-754` handles store failure, retry and dead-letter before inserting the message | Implemented |
| Snapshot failure event | `generation.finalization_failed` with stage and code | `run-agent.ts` emits it in baseline and result snapshot failure branches; `traceId` is passed explicitly | Implemented |
| Verification skip observability | `verification.enqueue_skipped` for disabled/outside cohort | `enqueue.ts` emits both with run/project/snapshot/trace fields | Implemented |
| Verification unavailable event | `verification.unavailable` when disabled | `verification.ts` emits before returning `unavailable` | Implemented |
| E2B cleanup observability | Seven plain warns replaced by `sandbox.cleanup.pending` | Eight emit sites found in `service.ts`; all use safe reasons | Implemented, count understated by one in report |
| Provider command failure event | `sandbox.command.failed` on provider failure | `service.ts` emits with `errorClass` and fixed safe `reason` after Phase 9 correction | Implemented |
| RPC dead-letter usage/cost | Emits `generation.usage_summary` and persists cost | `run-agent.ts:3987-3988` | Implemented |
| Public app gateway body guard | Pre-read `content-length` guard | `_shared.ts` has pre-read guard; Phase 9 corrected post-read check to byte length | Implemented |

### Documentation-only deliverables

These are procedures, audits or design contracts, not implemented features:

- `PHASE_6_7_AI_EXPENDITURE_AUDIT.md`
- `PHASE_6_7_OPERATIONAL_RUNBOOK.md`
- `PHASE_6_8_VALIDATION_MATRIX.md`
- `PHASE_6_8_STAGING_RUNBOOK.md`
- `PHASE_6_8_READINESS_CHECKLISTS.md`
- `PHASE_7_BACKEND_ARCHITECTURE.md`
- `PHASE_7_INTEGRATION_SECURITY_DESIGN.md`
- `PHASE_8_WORKLOAD_AND_CAPACITY_MODEL.md`
- `PHASE_8_LOAD_TEST_PLAN.md`
- `PHASE_8_SCALING_ROADMAP.md`

`PHASE_7_BACKEND_CAPABILITY_INVENTORY.md` is a static inventory of existing code, not a new capability. `PHASE_6_7_TO_8_IMPLEMENTATION_REPORT.md` is a summary of the work, not runtime evidence.

### Partially implemented capabilities

- Managed Neon backend: code-complete and opt-in; requires external credentials, applied migrations and live generated-app runtime proof.
- Generated-app auth: implemented; password reset absent.
- Customer-owned infrastructure backend: implemented in code, not exposed in UI.
- Customer-owned Supabase OAuth: present in code but product-retired/unsupported.
- Railway PostgreSQL as managed-backend provider: not wired. Neon remains the only provider.
- Published generated server runtime exercising the data API: unavailable in this repository.
- Preview lifecycle: source-complete, live E2B behavior unverified.
- Load testing: scenario design only; no harness or execution.

### Blocked work

- Human-run automated checks.
- Applied migration verification and any migration application.
- Railway secret seeding and live worker proof.
- OpenRouter account/model evidence.
- E2B live create/list/kill/health/cleanup proof.
- End-to-end staging generation.
- Production deployment and rollout.

### Unverified assumptions

- Staging and production schema markers match repository files.
- Railway runtime identity and claim secret hash are configured correctly.
- OpenRouter account has access to the canonical model and has fresh evidence.
- E2B template supports install/build/runtime and cleanup.
- Structured log lines are delivered, retained and alertable.
- Queue drain time and provider quota are acceptable under load.

## 3. Code audit findings

### Scope

Audited the full Phase 6.7–8 diff (now commit `85d48e8`) for:

- `src/lib/generation/worker.ts`
- `src/lib/mavly/run-agent.ts`
- `src/lib/runtime-sandbox/service.ts`
- `src/lib/sandbox/enqueue.ts`
- `src/lib/sandbox/verification.ts`
- `src/app/api/app/v1/apps/_shared.ts`

### Confirmed defects corrected in Phase 9

1. **Gateway byte/character mismatch.** `MAX_BODY_CHARS` is compared against a UTF-16 string length after reading. The declared header is bytes; the post-read check should also be bytes. A multibyte body could pass the intended 32 KB cap. Correction: `Buffer.byteLength(text, "utf8") > MAX_BODY_CHARS`. This matches `src/app/api/app/v1/_shared.ts:37`. No API contract change; oversized bodies still return 413.

2. **Dropped observability field.** `reason: command.command` is rejected by the `reason` sanitizer regex when the command contains `/` or `.` beyond the allowed pattern. The event would be emitted without a reason, defeating the diagnostic. Correction: `reason: "provider_command_failed"`. The provider error code remains in `errorClass`; no sensitive command detail is logged.

### Regression review

- **Generation observability:** all new fields (`reason`, `errorClass`, `stage`, `retryAfterSeconds`, usage fields) are in `GenerationEventFields` and the allowlist. No prompt, file body, token, credential or user data is included.
- **Lease recovery:** fallback order `errorClass`, `error_code`, `last_error_class` is defensive and does not change fencing or status. `reason` is null-safe.
- **Abandoned claim:** the new dead-letter event is emitted before the user message, matching the existing flow. Retry and store-failure branches return as before. No duplicate message or terminal write was introduced.
- **Snapshot failure:** `traceId` is passed explicitly to `ensureBaseline` and `captureResult`; all call sites were updated. The failure event is additive and does not change the snapshot decision.
- **Verification skips:** new emits are additive and preserve return values. Existing not-ready and rate-limit emits remain.
- **E2B cleanup:** emits replace warnings and use fixed safe reasons. No cleanup behavior, provider call or lifecycle transition changed.
- **Gateway guard:** pre-read rejection and byte-accurate post-read rejection preserve the existing 413/400/JSON contract.

### Security review

- No secrets, credentials, environment values, prompts, file contents or session tokens are logged.
- `reason`, `errorClass` and `stage` are bounded and sanitized.
- The gateway guard reduces memory-exhaustion risk for oversized bodies; it does not alter authentication.
- No RLS, ownership, auth or billing code changed.

### Duplicate logs

- No duplicate event was introduced on the same path. The RPC dead-letter path emits usage/cost once; the ordinary terminal failure path still emits once.
- `generation.dead_letter` can be emitted from different layers for different terminal paths; this is pre-existing behavior and not duplicated within one path.

### Missing regression tests

The following tests are warranted before merge and must be written/run by the developer under `AGENTS.md`:

1. `readBody` rejects a multibyte body whose UTF-8 byte length exceeds 32 KB even when its character count is below the cap.
2. `sandbox.command.failed` keeps a safe `reason` after sanitization for provider command failures.
3. `generation.finalization_failed` includes `traceId`, `stage` and safe snapshot code for both baseline and result snapshots.
4. `generation.lease_recovered` includes `errorClass`/`reason` when the recovery row exposes them.
5. Verification skip emits exactly once for `disabled` and `outside_cohort` and preserves return values.

Static inspection only: no test was run.

## 4. Database readiness

| Item | Status | Evidence / required proof |
| --- | --- | --- |
| Migration 86 file present | PASS | `supabase/migrations/86_canonical_engineering_model_request_usage.sql` exists; marker functions at lines 158 and 670. |
| Migration 86 applied | BLOCKED / NOT VERIFIED | `AGENTS.md:388-390` records it as unapplied and production generation blocked. Developer must read `engineering_model_verification_schema_version()` and `provider_request_usage_schema_version()` and confirm both return 86. |
| Migration 89 file present | PASS | `supabase/migrations/89_agent_activity_durable_sequence.sql` exists; marker at line 210 returns 89. |
| Migration 89 applied | NOT VERIFIED | No live schema evidence. Developer must read `agent_activity_schema_version()` and confirm 89. |
| Earlier queue/lease migrations | NOT VERIFIED | Files 03, 10, 16, 63 exist; applied state unconfirmed. |
| Worker claim auth migrations | NOT VERIFIED | Files 71 and 75 exist; `isWorkerSchemaReady` requires marker >= 75 (`src/lib/generation/verification.ts:154-157`). |
| Verification/repair migrations | NOT VERIFIED | Files 17 and 19 exist; verification marker must be >= 19 where enabled. |
| Runtime sandbox migrations | NOT VERIFIED | Files 34, 57, 58, 64 exist; runtime marker compatibility required. |
| Inline provider cost migration | NOT VERIFIED | Migration 77 exists; `record_run_provider_cost` required for trusted inline cost writes. |
| SQL execution by agent | BLOCKED | Developer-controlled; none performed. |

## 5. Railway readiness

| Item | Status | Evidence / required proof |
| --- | --- | --- |
| Worker identity | PASS (static) | `GENERATION_WORKER_ID = "railway-generation-worker"` (`worker-config.ts:42`). |
| Claim secret env name | PASS (static) | `WORKER_CLAIM_SECRET_ENV = "MAVLY_GENERATION_WORKER_CLAIM_SECRET"` (`worker-config.ts:40`). |
| Claim secret configured | NOT VERIFIED | `verifyWorkerClaimAuthorization` requires a value of at least 32 chars and an RPC confirmation (`store.ts:1450-1490`). No value read or printed. |
| Service role / Supabase URL | NOT VERIFIED | Required for worker client and fenced RPCs. |
| Railway runtime IDs | NOT VERIFIED | Four Railway IDs required by `railwayGenerationRuntimeId`; no live evidence. |
| Schema marker 75 | NOT VERIFIED | Worker preflight refuses to claim below 75 (`worker.ts:169-176`). |
| Account restriction marker 49 | NOT VERIFIED | Worker preflight refuses below 49 (`worker.ts:178-185`). |
| Claim authorization RPC | PASS (static) / NOT VERIFIED live | `verify_generation_worker_claim` call present; applied function and hash seed unconfirmed. |
| Lease renewal | PASS (static) / NOT VERIFIED live | Renewal logic present; third consecutive rejection emits `generation.lease_lost`. Live timing unconfirmed. |
| Retry/recovery | PASS (static) / NOT VERIFIED live | Recovery sweeps and bounded retry present; live lease-expiry scenario unrun. |
| Live worker operation | NOT VERIFIED | No staging claim, execution or terminal write observed. |

## 6. OpenRouter readiness

| Item | Status | Evidence / required proof |
| --- | --- | --- |
| Canonical model constant | PASS (static) | `deepseek/deepseek-v4.1-flash` is fixed by `src/lib/ai/models.ts` and the model catalog. |
| Exact-model pre-completion check | PASS (static) | `openrouter.ts:207-223` checks catalog and cached model access before network call. |
| Fresh evidence TTL | PASS (static) | `MODEL_VERIFICATION_TTL_MS = 90_000` (`model-verification.ts:8`). |
| Worker records evidence | PASS (static) | `worker.ts:275-326` checks account model access and records verification. |
| Migration 86 applied | BLOCKED / NOT VERIFIED | See section 4. |
| OpenRouter account access | NOT VERIFIED | Developer must verify account access to the canonical model. |
| Fresh Railway evidence | BLOCKED / NOT VERIFIED | `AGENTS.md:388-390` records none observed. Production generation remains blocked. |
| Paid generation experiment | BLOCKED | Requires explicit authorization and spending limit. None run. |

## 7. E2B readiness

| Item | Status | Evidence / required proof |
| --- | --- | --- |
| SDK capability | PASS (static) | `e2b-provider.ts` uses create-time `idempotencyKey`, metadata-scoped `Sandbox.list`, bounded pages and `Sandbox.kill`. |
| Per-record idempotency key | PASS (static) | `service.ts` derives `mavly-${record.id...}` and passes it to `create`. |
| Late-create adoption | PASS (static) | `adoptionMetadata` exact-key match; exactly one match required. |
| Cleanup outbox | PASS (static) | Durable cleanup enqueue and bounded sweeps present. |
| Credentials/template configured | NOT VERIFIED | `E2B_API_KEY` and `MAVLY_RUNTIME_SANDBOX_TEMPLATE` names are defined in `config.ts`; no values read. |
| Admin connection check | NOT RUN | Developer must run create/echo/verify/terminate. |
| Live create/list/kill | NOT VERIFIED | No provider call made. |
| Runtime install/start/health | NOT VERIFIED | Source-complete; live server response required. |
| Cleanup after failures | NOT VERIFIED | Outbox behavior requires live failed install/crash/expiry scenarios. |

## 8. End-to-end staging checklist

No staging result is fabricated. Each row is a procedure for the developer.

| # | Step | Expected evidence | Failure behavior |
| --- | --- | --- | --- |
| 1 | Create a disposable project | Project id, owner id, created timestamp | Stop; auth/ownership failure blocks all later steps |
| 2 | Submit a website generation prompt | Request trace id, admission response | Stop if rejected unexpectedly; record status and retry-after |
| 3 | Durable queue admission | `project_runs` row with `dispatch_mode=worker`, `enqueued_at`, backlog counts | Stop if no row or duplicate rows |
| 4 | Railway worker claim | Claim event, lease token, `claimed_at`, worker id | Check schema marker, claim secret, runtime IDs, model evidence |
| 5 | Source persistence | File rows/checkpoints with valid hashes | Stop; no snapshot until source is durable |
| 6 | Ready result snapshot | Snapshot row `status=ready`, metadata/file counts consistent | Expect `generation.finalization_failed` and no success terminal |
| 7 | Terminal generation state | Fenced `finishRun`, terminal activity before finish | Stop on stale-worker or finish rejection |
| 8 | Verification result | Verification row and event: passed/failed/unavailable/repaired/skipped | Keep distinct from generation success |
| 9 | Build/runtime/health | Separate build, runtime-start and health events | Build pass must not imply runtime or health pass |
| 10 | E2B preview | Sandbox row, provider id, ready URL, health response | Check start_failed/command.failed/cleanup.pending events |
| 11 | Cleanup | Outbox drained or bounded pending with retry evidence | Stop if cleanup backlog grows unbounded |
| 12 | Provider usage/cost | `generation.usage_summary`, provider attempt rows, run cost columns | Stop if run↔usage correlation missing or cost unknown unexpectedly |

Evidence bundle: trace id, run id, project id, timestamps per stage, structured event lines, snapshot ids/hashes, verification id, sandbox id, usage rows and cost columns. Never include secrets or full prompts in the bundle.

## 9. Actual AI cost measurement procedure

Use real usage records only. Do not invent pricing or savings.

1. Select completed staging runs by `runId` and `traceId`.
2. From `generation.usage_summary`, record `providerRequests`, `retryRequests`, `repairRequests`, `promptTokens`, `completionTokens`, `totalTokens`, `reasoningTokens`, `costUsd`, `costKnown`.
3. From provider attempt rows, count attempts by phase (manifest, batch, repair), provider request id, status and error class.
4. Compute provider requests per generation as the sum of persisted attempt rows for that run; compare with the summary. Investigate any mismatch.
5. Compute retry count from `retryRequests` and attempt records. Treat repair separately from retry.
6. Compute cost per successful generation only from runs with terminal success and `costKnown=true`. Report unknown-cost runs separately; do not assign an estimated price.
7. Compute failed-generation expenditure from all terminal-failure runs with known cost. Include abandoned and dead-letter runs.
8. Compute duplicate-request expenditure by grouping provider request ids and run ids; repeated identical request ids across runs require investigation, not automatic attribution.
9. For image generation, use provider request ids and cost where available; direct images currently have a known correlation gap and must be reported as unknown if no record exists.
10. Never run a real paid experiment without explicit developer authorization and a spending limit. Prefer synthetic provider records for infrastructure tests.

## 10. Scaling readiness and capacity constraints

| Concept | Actual limit | Status |
| --- | --- | --- |
| Concurrent admissions | Admission RPC serialized by advisory lock; backlog 10/user, 2,000 global | Static PASS; live NOT VERIFIED |
| Queued jobs | Up to 2,000 unfinished runs globally, 10 per user, 1 per project | Static PASS; live NOT VERIFIED |
| Active generation workers | Global execution cap 8, per-user cap 2; worker replicas above 8 do not raise execution | Static PASS; live NOT VERIFIED |
| Concurrent provider calls | No global local limiter; per-run ceiling 12 default, 4–40; provider quota unknown | Static PASS; live NOT VERIFIED |
| Concurrent E2B sandboxes | Default 2/user and 20 global; provisional max 5/user and 200 global | Static PASS; live NOT VERIFIED |

**Do not claim 1,000 concurrent generation execution.** 1,000 admissions can become 1,000 queued jobs from at least 100 distinct owners. Execution remains bounded by 8 global slots, per-user caps, worker replicas and provider quota.

Next safe staging capacity step: Scenario A (10 admissions, 2 owners) with a synthetic provider, then B (50/10) only after A passes. Real provider runs start with one generation, not a burst. No production load test.

## 11. Confirmed defects and corrections

| Defect | Severity | Correction | Files |
| --- | --- | --- | --- |
| Body cap compared bytes to characters; multibyte bodies could exceed 32 KB | Medium | Byte-accurate post-read check | `src/app/api/app/v1/apps/_shared.ts` |
| `sandbox.command.failed` reason failed sanitizer for path-like command names | Low/Medium | Fixed safe reason `provider_command_failed` | `src/lib/runtime-sandbox/service.ts` |

No migration was created. No architecture, model, provider, queue, concurrency, billing, auth or RLS change was made.

Current uncommitted files created by this gate:
- `src/app/api/app/v1/apps/_shared.ts` (byte-accurate body cap)
- `src/lib/runtime-sandbox/service.ts` (safe command-failure reason)
- `docs/roadmap/PHASE_9_PRODUCTION_READINESS_REPORT.md`

## 12. Remaining developer actions

1. Run `npm test`, `npx tsc --noEmit`, `npx tsc --noEmit --noUnusedLocals --noUnusedParameters`, `npm run lint`, `npm run build`.
2. Add the five regression tests listed in section 3.
3. Verify applied schema markers in staging and production, including 86 and 89.
4. Apply migrations 86 and 89 and all required earlier migrations in staging before production; never rewrite historical migrations.
5. Seed the Railway claim-secret hash through the privileged session and verify worker identity, four Railway IDs and marker 75.
6. Verify OpenRouter account access and fresh Railway evidence for `deepseek/deepseek-v4.1-flash`.
7. Configure E2B credentials/template and run the admin connection check.
8. Deploy the matching application and worker version.
9. Execute the staging checklist in section 8 and collect the evidence bundle.
10. Measure cost using section 9; do not spend on speculative experiments.
11. Run synthetic load scenarios A–F only in staging; start with A and B.
12. Review deferred cost gaps before enabling image billing or new context expansion.

## 13. Final production readiness verdict

| Area | Verdict |
| --- | --- |
| Source implementation | PASS for permitted static corrections; not runtime proof |
| Code audit | PASS with two confirmed defects corrected |
| Automated validation | BLOCKED by `AGENTS.md`; NOT RUN |
| Database readiness | BLOCKED / NOT VERIFIED |
| Railway readiness | BLOCKED / NOT VERIFIED |
| OpenRouter readiness | BLOCKED / NOT VERIFIED |
| E2B readiness | Static PASS; live NOT VERIFIED |
| Staging generation | NOT RUN |
| Cost measurement | Procedure defined; measurements NOT RUN |
| Scaling readiness | Design PASS; 1,000-request readiness NOT VERIFIED |
| Production readiness | **NOT READY** |

Mavly must not be labelled production-ready until the developer supplies actual staging and production evidence for migrations, worker claim/model verification, live E2B lifecycle, end-to-end generation and controlled load.
