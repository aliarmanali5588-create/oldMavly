# Mavly — Normal Generation Multi-Agent Orchestration Integration Report

**Date:** 2026-11-30
**Branch:** `main` (dirty working tree preserved; no commit, push or deploy)
**Verdict:** **IMPLEMENTED IN SOURCE — MIGRATION 94 NOT APPLIED, TESTS NOT RUN, LIVE BEHAVIOUR UNVERIFIED**

> Everything below is based on static source inspection only. Per `AGENTS.md`, the agent did
> not run tests, lint, typecheck, build, a dev server, an HTTP probe, a migration, a provider
> call, or a worker tick. Nothing should be read as live validation.

---

## 1. Status legend

| Label | Meaning in this report |
|---|---|
| **IMPLEMENTED** | Source and/or SQL exists in the working tree at the cited location. |
| **NOT APPLIED** | No migration was applied by the agent. Repository guidance records 86/90/91 as not applied; migration 94 is new and not applied. |
| **NOT RUN** | Focused tests exist but were not executed under the agent verification policy. |
| **UNVERIFIED** | No live worker, RLS, Supabase, OpenRouter entitlement, Railway claim proof, generated-app or end-to-end generation behaviour was exercised. |

---

## 2. Executive summary

Normal durable generation now has an **optional adaptive review attachment** that reuses the
existing engineering agents without replacing `generateApp`.

- `generateApp` remains the only generation engine. Rework is a caller-supplied callback in
  `run-agent.ts` that calls the **same** engine with the **same** provider/cancellation
  callbacks and the persisted manifest (`src/lib/mavly/run-agent.ts:3197`,
  `:3695`, `:3762`).
- The existing adaptive planner (`planForSignals`) remains the authority for which roles are
  staffed. A trivial low-risk change plans no independent review and pays for no extra call.
- Architect / Reviewer / Tester calls remain in `review-service.ts` and are reached through
  `runEngineeringReview`; no separate generation pipeline or test runner was added.
- Reviewer blocking findings can stop completion. A bounded rework cycle runs through
  `generateApp` and refreshes evidence before another review cycle; a non-`completed`
  verdict routes to the existing truthful `fail()` path.
- Tester evidence keeps `proposed`, `added`, `executed`, `passed`, `executionStatus`,
  `passStatus` and `notes` distinct (`src/lib/intelligence/handoff.ts:46`, `:144`).
- Review calls create real INR evidence through the existing pure bridge
  (`src/lib/credits/generation-cost-evidence.ts:67`). Unknown cost stays `NULL`; no credit
  policy or ledger row is touched.
- A new forward-only migration **94** supplies worker-safe, Railway-proofed, lease-fenced
  persistence because migration 90's RPCs derive `auth.uid()` and migration 86 cannot
  represent a review role/stage without lying (`supabase/migrations/90_adaptive_multi_agent_intelligence.sql:213`,
  `supabase/migrations/86_canonical_engineering_model_request_usage.sql:194`, `:313`).

---

## 3. Before: source-evidenced state

```mermaid
flowchart TD
  A["launch / resume"] --> B["durable claim<br/>lease + checkpoints"]
  B --> C["execute(): generateApp<br/>ONLY generation engine"]
  C --> D["project_files + snapshots"]
  D --> E["completion gate + complete()"]

  F["intelligence/orchestrator.ts<br/>runEngineeringReview"] --> G["separate engineering-review API<br/>api/projects/[projectId]/engineering-review"]
  G --> H["migration 90 task/handoff writes<br/>auth.uid()-derived owner"]
  H --> I["owner session only"]

  C -. "no adaptive review gate" .-> E
  F -. "not attached to normal run" .-> C
```

### Before evidence

| Fact | Source |
|---|---|
| Normal generation flows through `run-agent.ts` → `generateApp` → durable completion. | `MAVLY_CLEAN_BASELINE.md:38`; current `src/lib/mavly/run-agent.ts:3435`, `:3903` |
| The engineering-review API existed independently of normal generation. | `src/app/api/projects/[projectId]/engineering-review/route.ts:35`, `:315` |
| Migration 90 write RPCs derive the owner from `auth.uid()`. | `supabase/migrations/90_adaptive_multi_agent_intelligence.sql:16`, `:213`, `:287` |
| Migration 86's usage stage allows only `manifest`, `batch`, `repair`, so a review role cannot be recorded there truthfully. | `supabase/migrations/86_canonical_engineering_model_request_usage.sql:194`, `:313` |
| Migration 91 context writes are also owner-session RPCs. | `supabase/migrations/91_engineering_context.sql:25-26` |

**Status before:** adaptive orchestration existed, but the normal durable run had no review
gate, no worker-safe persistence boundary, and no review-stage cost record. **IMPLEMENTED as
separate capability; NOT INTEGRATED into normal generation.**

---

## 4. After: source-evidenced state

```mermaid
flowchart TD
  A["launch / resume"] --> B["durable claim<br/>lease + checkpoints"]
  B --> C["execute(): generateApp<br/>ONLY generation engine"]
  C --> D["project_files + snapshots"]
  D --> P{"opt-in flag + explicit cohort<br/>+ worker lease + marker 94"}

  P -- "no" --> E["normal completion gate"]
  P -- "yes" --> Q["fresh run re-read<br/>exact lease + cancellation re-check"]
  Q --> R{"planForSignals requires<br/>independent review?"}
  R -- "no" --> E
  R -- "yes" --> S["restore existing review binding<br/>or begin one durable task"]

  S --> T["claim paid review start<br/>exactly once"]
  T --> U["runEngineeringReview<br/>same orchestrator, not a new one"]
  U --> V["role models via resolveRoleModel<br/>entitlement proof before every call"]
  V --> W["handoff + review usage<br/>stage='review', INR evidence, no ledger write"]

  W --> X{"verdict completed?"}
  X -- "blocking finding" --> Y["bounded rework callback<br/>generateApp again, same fences"]
  Y --> U
  X -- "yes" --> Z["finish review + re-read Stop<br/>completion gate + complete()"]
  X -- "blocked/failed/uncertain" --> F["truthful fail()"]

  T -- "claim lost / duplicate in-flight" --> F
  Q -- "stale lease / cancelled" --> F
```

### After evidence

| Fact | Source |
|---|---|
| One callback set is reused by the engine and every rework pass. | `src/lib/mavly/run-agent.ts:3197`, `:3762` |
| Gate is attached after the engine pass, before completion. | `src/lib/mavly/run-agent.ts:3582-3663`, `:3678`, `:3903` |
| The run is re-read immediately before preflight because heartbeat renews the lease. | `src/lib/mavly/run-agent.ts:3592-3625` |
| Only a live exact `railway-generation-worker` lease is eligible. | `src/lib/intelligence/normal-generation-orchestration.ts:317-333`, `:344-357`; `src/lib/generation/worker-config.ts:40`, `:42` |
| Every eligible run passes through the existing `planForSignals` authority. | `src/lib/intelligence/normal-generation-orchestration.ts:407-427` |
| Normal generation has no real requirements array; it passes `requirements: []`. | `src/lib/intelligence/normal-generation-orchestration.ts:124-147` |
| `conversationId` comes from the run's captured activity context, not `RunAgentInput`. | `src/lib/mavly/run-agent.ts:1380-1383`, `:3683` |
| Source hash is the latest **verified durable batch**, not a recomputed browser value. | `src/lib/mavly/run-agent.ts:3647-3688` |
| Snapshot binding is the baseline snapshot of this run. | `src/lib/mavly/run-agent.ts:3687` |
| Submission key binds project, run, conversation, run idempotency, source hash and review sequence. | `src/lib/intelligence/normal-generation-orchestration.ts:215-233` |
| Resume restores the persisted review binding; it never invents a second key from a newer batch hash. | `src/lib/intelligence/normal-generation-orchestration.ts:449-489`; `src/lib/intelligence/normal-generation-store.ts:205` |
| Duplicate delivery reports task state and only a truly completed prior review may be reused. | `src/lib/intelligence/normal-generation-store.ts:110`; `src/lib/intelligence/normal-generation-orchestration.ts:248-269`, `:525-537` |
| Exactly one duplicate delivery may make the first paid call; claim loss blocks. | `supabase/migrations/94_normal_generation_multi_agent.sql:405`; `src/lib/intelligence/normal-generation-orchestration.ts:553-565` |
| Provider attempts and handoffs are persisted through worker-only RPCs; usage uses `stage = 'review'`. | `src/lib/intelligence/review-service.ts:105`, `:465-506`; `supabase/migrations/94_normal_generation_multi_agent.sql:447`, `:547` |
| Rework is evidence-targeted and reuses the persisted manifest. | `src/lib/intelligence/normal-generation-orchestration.ts:279-295`; `src/lib/mavly/run-agent.ts:3734-3758` |
| A Stop observed before verdict persistence writes no verdict; a Stop during that RPC still blocks the gate. | `src/lib/intelligence/normal-generation-orchestration.ts:628-631`, `:648-679`; `src/lib/mavly/run-agent.ts:3864-3879` |
| A Stop observed just as a review call returns leaves its real attempt recorded but drops the late handoff. | `src/lib/intelligence/orchestrator.ts:414-424`; `src/lib/intelligence/review-service.ts:343-353` |
| Migration 94 is forward-only and additive; marker 94 is an explicit preflight. | `supabase/migrations/94_normal_generation_multi_agent.sql:1-24`, `:718`; `src/lib/intelligence/normal-generation-store.ts:98` |

**Status after:** integration is **IMPLEMENTED** in source and SQL. Migration application,
tests and live behaviour remain **NOT APPLIED / NOT RUN / UNVERIFIED**.

---

## 5. What changed, precisely

### 5.1 Opt-in boundary

Four variables were added to `.env.example:198-201` and documented in
`docs/ENVIRONMENT_VARIABLES.md:103`. The pure parser is
`src/lib/intelligence/normal-generation-config.ts:72`.

- `MAVLY_NORMAL_GENERATION_AGENTS_ENABLED`
- `MAVLY_NORMAL_GENERATION_AGENTS_PROJECTS`
- `MAVLY_NORMAL_GENERATION_AGENTS_MAX_INVOCATIONS` (1–20, default 6)
- `MAVLY_NORMAL_GENERATION_AGENTS_MAX_REWORK_CYCLES` (0–2, default 1)

`*` and blank cohort entries are refused. With the flag/cohort off, no review preflight,
binding RPC, agent call or review usage write occurs.

### 5.2 Durable seam in `run-agent.ts`

The gate was inserted between post-processing and the existing completion gate. It:

1. re-reads the run before preflight (`run-agent.ts:3597`);
2. re-arms `watchRunCancellation` around the gate (`:3636`, `:3860`);
3. verifies a verified batch `source_hash` and exact lease (`:3647-3675`);
4. passes the run's `idempotency_key` and `activityContext.conversationId` (`:3683-3686`);
5. supplies a bounded rework callback that calls `generateApp` with the shared
   `generationOptions`, `resumeManifest`, evidence-targeted `completedPaths`, the continued
   batch index, preserved backend/image boundaries and accumulated usage/models/messages
   (`:3695-3831`);
6. fails truthfully on `blocked`/`failed` (`:3845-3858`) and re-reads Stop before completion
   (`:3864-3879`).

### 5.3 Adaptive orchestrator boundary

`src/lib/intelligence/normal-generation-orchestration.ts` translates server-derived signals
into the existing `TaskSignals` vocabulary and lets `planForSignals` decide staffing. It
passes `coderEvidence`, the original prompt, `contextBlock`, `signal`, `onProviderAttempt`,
`persist` and `rework` hooks into `runEngineeringReview`
(`src/lib/intelligence/normal-generation-orchestration.ts:575-605`).

The orchestrator was extended additively with `ReworkRequest`/`ReworkOutcome`
(`src/lib/intelligence/orchestrator.ts:69`), `signal`, `onProviderAttempt` and a hook-based
rework loop (`:215`, `:634`, `:668`, `:684`). The standalone engineering-review API still
calls the same function without those hooks and remains unchanged
(`src/app/api/projects/[projectId]/engineering-review/route.ts:315`).

### 5.4 Review invocation and evidence

`invokeAgent` now accepts an `AbortSignal` and a provider-attempt hook
(`src/lib/intelligence/review-service.ts:101-106`, `:390`), passes the signal to the provider
call (`:440`) and records a real attempt even when paid output is unparseable
(`:465-492`). Entitlement resolution still happens before every call; an unavailable model
is refused with no fallback.

Tester output is normalized into distinct lists and statuses
(`src/lib/intelligence/handoff.ts:46`, `:144`). No test process is started: each name must enter
the ladder explicitly (`added` → `executed` → `passed`), so a proposed test is not added, an
unadded test is not executed, and an unexecuted test is not passed.
`executionStatus`/`passStatus` are derived from those names only. This is not a test runner
and not a verification system.

### 5.5 Migration 94

`supabase/migrations/94_normal_generation_multi_agent.sql` is additive and forward-only. It
adds:

- run, conversation, idempotency, submission, source, snapshot, worker and lease bindings to
  migration 90 tasks (`:30-61`);
- `test_evidence` and a null-by-default, server-derived `normal_generation_key` on handoffs;
  its partial unique index deduplicates only worker rows and does not reject historical
  migration-90 append-only rows (`:67-86`);
- `agent_review_run_usage` with owner `SELECT` RLS, `stage = 'review'`, real role attribution,
  `numeric(20,9)` cost and explicit cost-consistency checks (`:89-161`);
- Railway-proofed, exact-lease RPCs for resume lookup, begin, start claim, handoff, usage and
  terminal verdict (`:163-714`);
- marker 94 (`:718-734`).

It does not alter credit tables, generation leases, snapshots, verification, hosting or
earlier migrations. It was **not applied** by the agent.

---

## 6. Requirement → implementation matrix

| Requirement | Implementation | Status |
|---|---|---|
| Preserve `generateApp` and durable queue/worker | Engine rework calls `generateApp` with shared callbacks; queue/lease/admission untouched. | **IMPLEMENTED** |
| Preserve cancellation | One `AbortController`, watcher re-armed for gate, re-read after gate; aborted gate persists no verdict. | **IMPLEMENTED** |
| Preserve resume | Verified-batch hash, persisted snapshot, restored review binding, exact lease and claim proof. | **IMPLEMENTED** |
| Preserve checkpoints/snapshots | Source hash from `project_run_batches`; snapshot from baseline; rework resumes manifest. | **IMPLEMENTED** |
| Preserve credit accounting | No ledger write; review spend is INR evidence with unknown cost left `NULL`. | **IMPLEMENTED** |
| Keep Architect/Reviewer/Tester modules and separate API | Files retained; orchestrator extended additively; API route unchanged. | **IMPLEMENTED** |
| Reuse task assessment and model routing | `planForSignals` decides review; `resolveRoleModel` and entitlement checks remain authoritative. | **IMPLEMENTED** |
| Avoid unnecessary agent calls | `requiresIndependentReview === false` returns `skipped` before any paid call. | **IMPLEMENTED** |
| Reviewer blocking findings gate completion | Non-`completed` verdict returns `blocked`/`failed`, then run-agent calls `fail()`. | **IMPLEMENTED** |
| Bounded rework through `generateApp` | `maxReworkCycles` 0–2; orchestrator hook invokes engine; no orchestrator source edits. | **IMPLEMENTED** |
| Never falsely mark success | Cancellation, claim loss, persistence failure, non-completed verdict and incomplete final files all block `complete()`. | **IMPLEMENTED** |
| Tester evidence distinction | `proposed`/`added`/`executed`/`passed` + derived statuses + notes; no runner. | **IMPLEMENTED** |
| Duplicate delivery idempotency | Server-derived key, unique partial index, persisted binding restore, one-start claim, one terminal write. | **IMPLEMENTED** |
| Stale worker cannot persist | Migration 94 rechecks Railway claim proof, worker id, exact lease token, optional exact `claimed_at`, live expiry and no cancellation. | **IMPLEMENTED** |
| Explicit Stop prevents late results | Signal passed to review calls and rework; a returned late handoff is dropped, and the verdict write is skipped when aborted. | **IMPLEMENTED** |
| Migration 90/91 persistence | 90 task/handoff tables used through worker-safe 94 RPCs; 91 context is read-only subordinate context because its writes require `auth.uid()`. | **IMPLEMENTED / partially BLOCKED by design** |
| Migration 94 applied | Forward-only SQL created. | **NOT APPLIED** |
| Automated verification | Focused pure/static tests authored. | **NOT RUN** |
| Live generation, RLS, provider entitlement, worker tick | Not exercised. | **UNVERIFIED** |

---

## 7. Failure, duplicate and resume truth table

| Situation | Durable outcome |
|---|---|
| Flag/cohort off, inline run, expired lease, missing marker 94, cancelled run | Gate `skipped`; normal completion unchanged. |
| `planForSignals` says no independent review | Gate `skipped`; no agent call. |
| Duplicate delivery with completed review and recorded handoffs | Gate `skipped`; completion may proceed. |
| Duplicate delivery while review is running or unstarted | Gate `blocked`; `fail()`. |
| Second worker attempt after rework changed the batch hash | Restores the original task's key/source; no second paid review. |
| Claim lost | Gate `blocked`; `fail()`. |
| Reviewer/rework verdict not `completed` | Gate `blocked`; `fail()`. |
| Usage or handoff persistence fails | Gate `blocked`; `fail()`. |
| Stop observed just as a review call returns | Real provider attempt stays recorded; late handoff is not added or persisted; gate `blocked`; `fail()`. |
| Stop observed before verdict persistence | No verdict write; gate `blocked`; `fail()`. |
| Stop observed during verdict persistence | SQL proof rechecks cancellation; gate still reports `blocked`; run-agent re-reads the row and never calls `complete()`. |
| Final completion gate fails | Existing `verifyRunCompletion` failure; no `complete()`. |

---

## 8. Cost and model-policy invariants

- Review role models come only from the authoritative agent catalog and router. No model id
  not in that catalog is forwarded; no fallback or silent substitution was added.
- Every real Architect/Reviewer/Tester completion (including unparseable output) invokes the
  provider-attempt hook. Unknown cost stays `NULL`; no upstream attempt count is invented.
- `generationCostEvidence` uses only the operator's explicit `MAVLY_USD_INR_RATE`, source and
  capture time (`src/lib/credits/generation-cost-evidence.ts:67`). Missing rate evidence
  produces `known: false`, not zero.
- Migration 94 stores `cost_evidence` JSON and the provider-reported USD amount in a separate
  review-usage table. No credit reservation, settlement, refund or policy row is touched.

---

## 9. Focused tests authored — **NOT RUN**

`tests/normal-generation-multi-agent-integration.test.ts` contains pure/static coverage for:

1. explicit flag + explicit cohort and bounded ceilings;
2. exact live Railway lease eligibility;
3. adaptive planning with no unnecessary reviewers for a trivial change;
4. security-sensitive planning that staffs reviewer/tester;
5. Tester evidence ladder not promoting proposed→added, unadded→executed or unexecuted→passed;
6. server-derived submission key including idempotency identity;
7. evidence exclusion for secrets, control files and lockfiles;
8. migration 94 additive/worker-proof/idempotency/started-state contracts;
9. reuse decision requiring completed verdict + started + handoff;
10. evidence-targeted rework paths.

**Status: NOT RUN.** The agent did not execute `npm test` or any other verification command.

---

## 10. Known blockers and unverified items

| Item | Status | Why it matters |
|---|---|---|
| Migration 86 | **NOT APPLIED** / **UNVERIFIED** | Production generation claims remain blocked until fresh Railway model evidence exists. |
| Migration 90 | **NOT APPLIED** | Separate owner-review API and new 94 task/handoff columns need the base schema. |
| Migration 91 | **NOT APPLIED** | Engineering context falls back to code-authored Layer A; normal gate treats it as read-only context. |
| Migration 94 | **NOT APPLIED** | No worker RPC, RLS, binding or marker exists in the database yet. |
| Agent-model entitlement | **UNVERIFIED** | Every review call must prove entitlement; unavailable models are refused with no fallback. |
| Live worker tick / lease proof | **UNVERIFIED** | No Railway claim proof or service-role RPC was exercised. |
| Generated code correctness | **UNVERIFIED** | A passing review or completed generation is not a build, render or deployment proof. |

---

## 11. Files added or materially changed for this integration

### Added

- `src/lib/intelligence/normal-generation-config.ts`
- `src/lib/intelligence/normal-generation-store.ts`
- `src/lib/intelligence/normal-generation-orchestration.ts`
- `supabase/migrations/94_normal_generation_multi_agent.sql`
- `tests/normal-generation-multi-agent-integration.test.ts`
- this report

### Materially changed

- `src/lib/mavly/run-agent.ts` — gate/rework seam, shared callbacks, fresh lease re-read, Stop re-check.
- `src/lib/intelligence/orchestrator.ts` — additive rework contract, cancellation and provider-attempt hooks.
- `src/lib/intelligence/review-service.ts` — signal, attempt hook, unparseable-output accounting, Tester evidence parse.
- `src/lib/intelligence/handoff.ts` — Tester evidence contract.
- `.env.example`, `docs/ENVIRONMENT_VARIABLES.md` — opt-in variables.

Existing migration `93` and migrations `86`, `90`, `91` were not rewritten. Prior uncommitted
and untracked work in the working tree was preserved, not overwritten or deleted.

---

## 12. Human rollout checklist (not performed by the agent)

1. Review and apply migrations in dependency order, with the normal approval process: 86 →
   90 → 91 → 93 → **94** (and any other prerequisite already required by the deployment).
2. Configure the four `MAVLY_NORMAL_GENERATION_AGENTS_*` variables on the generation worker
   only, with an explicit project cohort.
3. Confirm the Railway worker has `MAVLY_GENERATION_WORKER_CLAIM_SECRET` and that migration
   71/75 proof state is healthy.
4. Run the human verification set documented in `AGENTS.md` (typecheck, tests, lint, build).
5. Exercise one opted-in worker project and inspect the 94 task/handoff/usage rows.
6. Exercise Stop, duplicate resume, claim loss and a blocking-review rework in staging.
7. Confirm no credit ledger row changes for review calls.

Until those steps are completed by the human developer, the honest combined status remains:
**IMPLEMENTED — NOT APPLIED — NOT RUN — UNVERIFIED.**

---

## 13. Conclusion

The normal durable generation run now has an opt-in, adaptive, worker-safe review attachment
that uses the existing agent/model/orchestration system and the existing `generateApp` engine.
It can refuse completion and request bounded engine-owned rework, while preserving the durable
lease, cancellation, resume, checkpoint, snapshot and credit boundaries. No second engine,
no second test runner, no fallback model and no billing change was introduced.

The implementation is source-complete, but the database marker is new and unapplied and no
automated or live verification was run.
