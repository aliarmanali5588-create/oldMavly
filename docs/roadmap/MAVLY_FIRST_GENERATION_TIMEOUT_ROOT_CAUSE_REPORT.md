# Mavly first-generation timeout and cost root-cause report

**Status:** source-level investigation complete; production root cause **NOT VERIFIED**.
**Date:** 2026-11-30.
**Scope:** static source and workspace evidence only. No SQL, migration, secret change, paid provider call, generation, deployment, commit, test, lint, typecheck, build, dev server or browser automation was performed. The working tree was clean at `6022c6f` before this investigation.

## 1. Incident summary

The user reports a restaurant website generation that stayed at "Architecting layout…" for about 3 minutes 33 seconds, showed `Issue detected: TIMEOUT`, produced an implementation plan of 21 steps, never produced a usable preview, and reported about ₹13.88 of model expenditure. OpenRouter logs reportedly showed Gemini 3.8 Flash, DeepSeek V4.1 Flash and Claude Sonnet 5.5 within roughly six minutes.

**CONFIRMED:** the workspace contains no screenshot, log export, JSON artifact or database record for this incident. No restaurant project, run ID, request ID, attempt ID, task ID, trace ID, timestamp or provider request ID could be matched to it. The exact production cause therefore cannot be proven from this repository.

**CONFIRMED:** "21 steps" is not an orchestration task count. `src/lib/mavly/run-agent.ts:2515-2522` emits `plan_created` with `messageParams: { count: manifest.files.length }`, rendered by `src/lib/agent-activity/messages.ts:477` as "Implementation plan ready with {count} steps." It means 21 planned files.

**CONFIRMED:** the UI status "Architecting layout…" is the `planning` stage copy in `src/components/workspace/generation/ThinkingStream.tsx:35-38`. It is derived from `RunProgressView`, not an independent narration pipeline.

**CONFIRMED:** the timeout copy about verified files being kept is `src/lib/generation/user-errors.ts:30-32`, selected from `provider_timeout` classification. It does not itself prove what timed out.

## 2. Exact run reconstruction

| Event | Evidence status | Timestamp | IDs | Model/provider | Outcome |
|---|---|---|---|---|---|
| User request received | NOT VERIFIED | unavailable | unavailable | unavailable | Reported by user only |
| Planner execution | LIKELY | unavailable | unavailable | Gemini 3.8 Flash is the catalog planner (`src/lib/ai/agent-models.ts:94-120`), but no attempt was matched | A manifest with 21 files reportedly existed |
| Architecture planning | NOT VERIFIED | unavailable | unavailable | Claude Sonnet 5.5 is catalog architect (`src/lib/ai/agent-models.ts:121-147`) | No architect task evidence |
| Agent selection | NOT VERIFIED | unavailable | unavailable | unavailable | No task record |
| Agent task creation | CONFIRMED absent in normal generation path | n/a | n/a | n/a | `src/lib/intelligence/coder-adapter.ts:8-21` and `src/lib/intelligence/orchestrator.ts:498-571` show the orchestrator is read-only and attaches after the engine; `buildExecutionPlan` is only referenced by tests |
| Model provider calls | NOT VERIFIED | unavailable | unavailable | three models reported by user, none correlated | no attempt rows available |
| Model response reception | LIKELY | unavailable | unavailable | unavailable | implied by reported plan |
| Implementation plan creation | CONFIRMED source behavior; runtime instance NOT VERIFIED | unavailable | unavailable | generation planner is fixed DeepSeek (`src/lib/ai/agent.ts:1543-1563`, `src/lib/ai/models.ts:29`) | `setRunManifest` persists plan before activity (`src/lib/mavly/run-agent.ts:2487-2505`) |
| Transition into coding | NOT VERIFIED | unavailable | unavailable | unavailable | exact stopping point cannot be selected from available evidence |
| `generateApp` invocation | NOT VERIFIED for this run | unavailable | unavailable | DeepSeek canonical, with possible frontend surface designation | source call site is `src/lib/mavly/run-agent.ts:3435` |
| First generated file persistence | NOT VERIFIED | unavailable | unavailable | unavailable | only `onBatch` → `recordRunBatch` writes (`src/lib/mavly/run-agent.ts:2614-2661`, `src/lib/mavly/store.ts:1289-1327`) |
| Verification | NOT VERIFIED | unavailable | unavailable | unavailable | opt-in post-run gate is after generation (`src/lib/mavly/run-agent.ts:3678`) |
| Timeout or failure | NOT VERIFIED | unavailable | unavailable | unavailable | `TIMEOUT` is an internal provider-attempt code (`src/lib/ai/agent.ts:238`) |
| Resume/checkpoint state | NOT VERIFIED | unavailable | unavailable | unavailable | manifest and batch checkpoints are durable by design, but this run's rows were not inspected |

No timestamp, run ID, task ID, agent role, actual model, duration, retry count, failure category or persistence state can be stated for the incident without the production run row, activity events and provider attempts.

## 3. Provider call and cost breakdown

**CONFIRMED source behavior:**

- One durable row is intended per outbound call, keyed by a stable `providerAttemptId` created before dispatch (`src/lib/mavly/provider-usage.ts:1-22`).
- `providerRequestId`, response `id`, generation id and upstream provider are kept distinct (`src/lib/mavly/provider-usage.ts:12-22`, `src/lib/ai/chat-contract.ts:335-350`).
- A `dispatching` callback records role, task key, attempt index, phase and model before the provider call (`src/lib/mavly/run-agent.ts:3211-3261`).
- Cost is attached from provider-reported USD only; unknown stays unknown (`src/lib/mavly/provider-usage.ts:72-76`, `src/lib/mavly/run-agent.ts:3264-3274`).
- INR evidence is derived at the trusted boundary (`src/lib/mavly/run-agent.ts:3264-3274`); the credit equivalence is ₹0.35 per credit (`src/lib/credits/accounting.ts:14-19`).
- A provider timeout is classified as uncertain and may double-bill on retry (`src/lib/generation/recovery-decision.ts:120-130`).

**NOT VERIFIED:** calls per agent, calls per model, tokens, actual cost, retries, identical requests, calls after a useful result, and calls without persisted results for this incident. The visible OpenRouter entries cannot be assumed to be complete or to belong to one Mavly run. The ₹13.88 figure is user-reported and has no matching workspace row.

## 4. Timeout source

**CONFIRMED source constants and paths:**

| Layer | Value/path | Evidence |
|---|---|---|
| Manifest provider call | 60 s absolute cap | `src/lib/ai/agent.ts:692` |
| Batch provider call | 150 s absolute cap | `src/lib/ai/agent.ts:693` |
| Repair provider call | 90 s absolute cap | `src/lib/ai/agent.ts:695` |
| Generation budget | 240 s | `src/lib/ai/agent.ts:696` |
| Finalization reserve | 20 s | `src/lib/ai/budget.ts:25-26` |
| Idle window | 10–45 s, derived from absolute cap | `src/lib/ai/budget.ts:58-68` |
| Worker lease | 420 s, renewed every 120 s | `src/lib/generation/leases.ts:20-26` |
| Worker execution | 240 s inside 300 s route limit | `src/lib/generation/worker-config.ts:10-16` |
| API staleness label | 10 minutes | `src/lib/mavly/api.ts:287-294` |
| `GENERATION_TIMEOUT` classification | `provider_timeout`, retryable | `src/lib/generation/state-machine.ts:423-425` |

**LIKELY:** if the reported `TIMEOUT` came from Mavly's own taxonomy, it was a provider transport failure (`TIMEOUT` with idle/absolute/external classification) or the agent's pre-batch deadline refusal at `src/lib/ai/agent.ts:1914-1922`. Both can leave a persisted manifest and no first file.

**NOT VERIFIED:** whether the provider actually timed out, the worker stopped waiting, the lease expired, or an orchestration transition failed. The UI waiting state is not a backend timeout. No client generation-status fetch timeout was found in the inspected code; the 10-minute value is a staleness label, not a cancellation.

## 5. Planner-to-Coder transition analysis

**CONFIRMED:** the chain in the incident brief does not exist for normal generation. The actual chain is `agent/start` → `runAgent` → `generateApp` → `onBatch` → `persist_generation_batch`.

- The adaptive orchestrator never writes files, admits a run or calls `generateApp` (`src/lib/intelligence/orchestrator.ts:498-571`).
- The coder adapter is explicitly read-only and does not call the engine (`src/lib/intelligence/coder-adapter.ts:1-21,57-85`).
- The normal-generation gate runs only after `generateApp` and requires flag, cohort, worker lease and migration 94 (`src/lib/mavly/run-agent.ts:3678`, `src/lib/intelligence/normal-generation-orchestration.ts:344-361`).
- Therefore no separate Coder task was created or dispatched by the normal path. A valid orchestrator contract and context are irrelevant to first-file generation.

**CONFIRMED stopping window if a plan exists and no file exists:** between `onManifest` and the first successful `onBatch`:

1. `src/lib/ai/agent.ts:1839-1851`: `onManifest` runs.
2. `src/lib/mavly/run-agent.ts:2494-2522`: manifest is durable and `plan_created` is published.
3. `src/lib/mavly/run-agent.ts:2524-2525`: `prepareManagedBackend` and `prepareImageStage` are awaited inside the same callback, before the engine continues.
4. `src/lib/ai/agent.ts:1859-1869`: server-authored files are persisted; remaining paths are computed.
5. `src/lib/ai/agent.ts:1876-1889`: batches are built; unauthorized or mixed assignments fail here.
6. `src/lib/ai/agent.ts:1902-1922`: a batch that cannot finish before the deadline fails with `GENERATION_TIMEOUT` before any provider call.
7. `src/lib/ai/agent.ts:1935-1945`: coder assignment is fenced again.
8. `src/lib/ai/agent.ts:1997-2027`: the first batch provider call runs.
9. `src/lib/mavly/run-agent.ts:2650-2661`: files and checkpoint commit atomically; only then does a file appear in the UI.

**LIKELY:** the tightest source-order explanation for "plan exists, first file absent, UI still planning" is a stall or failure in steps 3–8. **NOT VERIFIED:** which step fired in production.

## 6. `generateApp` invocation analysis

**CONFIRMED:** `generateApp` is the only generation engine and only writer of generated files (`src/lib/mavly/run-agent.ts:3435`, `src/lib/mavly/store.ts:1289-1327`). Rework calls the same engine with the same callbacks (`src/lib/mavly/run-agent.ts:3192-3197`).

**NOT VERIFIED:** whether this run reached line 3435, which model answered, whether the call returned success or a typed failure, and whether any batch was parsed but not persisted. A truncated response is never written (`src/lib/mavly/run-agent.ts:28-30`).

## 7. File persistence analysis

**CONFIRMED:** a file becomes visible only after `persist_generation_batch` commits; files and checkpoint are one fenced transaction (`src/lib/mavly/store.ts:1281-1327`, `src/lib/mavly/run-agent.ts:2643-2661`). The `generation_batch_completed` activity is emitted only after that commit (`src/lib/mavly/run-agent.ts:2702-2721`).

**NOT VERIFIED:** whether this run persisted any batch. The user's "no usable preview" is consistent with zero committed batches but does not prove it.

## 8. Layer A recovery/resume analysis

**CONFIRMED:**

- The manifest is persisted before batches (`src/lib/mavly/run-agent.ts:2487-2505`).
- Batches are checkpointed atomically and fenced by lease/claim (`src/lib/mavly/store.ts:1289-1327`).
- Resume reuses the manifest and skips completed paths (`src/lib/ai/agent.ts:1539-1564`, `src/lib/mavly/run-agent.ts:2790-2818`).
- Image assets already ready are skipped rather than regenerated (`MAVLY_CLEAN_BASELINE.md:325-339`); image claims are database-fenced.
- Provider attempt rows are idempotent by `providerAttemptId` (`src/lib/mavly/provider-usage.ts:1-22`).
- Inline cost writes avoid replacing known totals with unknown values (`src/lib/mavly/provider-cost.ts:73-113`).
- Stale workers cannot write: every write presents the claim or lease fence (`src/lib/mavly/run-agent.ts:2614-2615,2662-2667`).

**NOT VERIFIED:** whether this run's manifest/checkpoints are intact, whether resume would repeat any successful paid call, and whether request idempotency worked in production. No production data was read or mutated.

## 9. Layer B orchestration analysis

**CONFIRMED:** normal generation does not invoke Architect, Frontend Coder, Backend Coder, Reviewer or Tester before the first file. The catalog contains role assignments (`src/lib/ai/agent-models.ts:94-235`), but the generation engine uses the canonical DeepSeek model with a server-fenced frontend surface designation (`src/lib/ai/generation-coder.ts:152-197,225-243`). The architecture doc states the frontend Coder model cannot execute inside `generateApp` while the migration-86 gate is pinned (`docs/architecture/ADAPTIVE_MULTI_AGENT_ARCHITECTURE.md:415-422`).

**CONFIRMED:** the observed three-model pattern is consistent with separate intelligence-layer calls (planner/architect/review) plus generation, but no request IDs were available to prove that. The catalog's Gemini planner, Claude architect and DeepSeek coder entries do not prove execution.

**NOT VERIFIED:** whether architect was justified, whether results were reused, whether context was duplicated, or whether a first coding task was blocked by a contract. There was no Coder task in the normal path to block.

## 10. Confirmed root cause

**CONFIRMED:** the incident brief's assumed planner→architect→orchestrator→Coder→`generateApp` chain is wrong for normal generation. The real chain calls `generateApp` directly, and the orchestrator only attaches evidence after the engine. This is a source-level architectural fact, not a runtime finding.

**CONFIRMED:** progress narration was truthful about the plan but incomplete about execution: `plan_created` was emitted when the manifest became durable, while `execution_started` existed in the activity contract but had no producer (`src/lib/agent-activity/contract.ts:26-32`; grep found no producer before this fix). A plan waiting in pre-batch preparation could therefore look like active execution.

**LIKELY:** the reported timeout occurred in a provider call or the pre-batch deadline check after the manifest was durable and before the first batch committed.

**NOT VERIFIED:** the exact production timeout source, model attribution, duplicate-call count, and ₹13.88 breakdown. These require the run row, activity events, provider attempts and OpenRouter request IDs correlated by `providerAttemptId`/`providerRequestId`.

**Classification:** `Planner-to-Coder dispatch failure` is ruled out as a normal-path mechanism, not confirmed as an incident cause. `Excessive planning` and `duplicate provider calls` are **NOT VERIFIED**. `Unknown / insufficient evidence` applies to the exact production root cause. `Context/contract failure` and `Generation engine integration failure` remain **LIKELY** only in the narrow post-plan stopping window.

## 11. Minimal correction implemented

**FIXED IN SOURCE:** emit `execution_started` at the real `generateApp` boundary in `src/lib/mavly/run-agent.ts`. The event now follows manifest persistence and both plan-time preparation stages, and immediately precedes the engine call. This makes a plan that stalls before coding visible as a plan, not as execution.

No timeout was increased. No agent was disabled. No model allocation, lease, cancellation, checkpoint, credit, image or orchestration policy was changed. `generateApp` remains the only generation engine. Layer A durable semantics, Layer B post-engine orchestration, Layer C context freshness and Layer D evidence semantics are unchanged.

**BLOCKED:** a deeper fix that moves image/managed-backend preparation out of `onManifest` or adds a first-file watchdog would require production timing evidence and ownership of shared plan-time behavior. It was not attempted.

## 12. Remaining blockers

- No production run ID, request ID, trace ID or provider attempt IDs were available.
- No OpenRouter usage export or Mavly `ai_usage_attempts` rows were available.
- No screenshots were present in the workspace; the incident text is user-reported.
- Migration 86 is recorded as unapplied and no Railway runtime evidence has been observed (`MAVLY_CLEAN_BASELINE.md:12-16`, `AGENTS.md:398-419`), so current production admission status is itself **NOT VERIFIED** from this workspace.
- The exact pre-batch stopping point cannot be selected without `generation.stage_timing`, `generation.provider_attempt` and activity events for the run.

## 13. Exact changed files

- `src/lib/mavly/run-agent.ts` — one `execution_started` activity producer added at the `generateApp` boundary.
- `tests/first-generation-truthful-progress.test.ts` — new static regression guard for the event ordering and single producer.
- `docs/roadmap/MAVLY_FIRST_GENERATION_TIMEOUT_ROOT_CAUSE_REPORT.md` — this report.

No other file was changed. The user's working tree was clean before the change.

## 14. Tests added and verification status

Added `tests/first-generation-truthful-progress.test.ts` with two static assertions: plan event precedes preparation, execution event follows preparation and precedes the engine call; and `execution_started` has exactly one producer.

**NOT RUN:** repository policy in `AGENTS.md:29-49` prohibits agents from running tests, lint, typecheck, build, dev server or browser automation. The human developer must run `npm test`, `npx tsc --noEmit` and the normal lint/build checks before merge.

## 15. Production verification still required

1. Identify the exact project/run/trace from the incident and export `project_runs`, activity events, checkpoints and `ai_usage_attempts` by run ID. Do not mutate production data.
2. Correlate every OpenRouter entry by Mavly `providerAttemptId` and transport `providerRequestId`; only then state the call count and ₹ cost.
3. Read `generation.stage_timing` samples `planning`, `manifest_persistence`, `batch` and `generation.provider_attempt` to select the exact timeout source.
4. Confirm whether `onManifest` spent time in image/managed-backend preparation and whether any first batch committed.
5. After deploying the source fix, verify in a non-production run that `plan_created` and `execution_started` appear as separate events at their real boundaries.
6. Only after that evidence exists should a cost-control or first-file reliability change be considered.
