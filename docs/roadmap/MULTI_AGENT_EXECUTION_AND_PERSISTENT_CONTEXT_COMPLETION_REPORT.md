# Multi-Agent Execution & Persistent Context — Completion Report

**Date:** 2026-11-29
**Base commit:** `5b266c8` on `main`, working tree carried the previous mission's
uncommitted adaptive-intelligence foundation (preserved, not reset).
**Verdict:** **PARTIALLY IMPLEMENTED — BLOCKERS DOCUMENTED**

Nothing in this report was executed. No test, lint, typecheck, build, dev
server, SQL statement, provider call, migration or deployment was run, because
`AGENTS.md` prohibits agent-run automated verification and SQL application. Every
behavioral claim below is a **source review**, not an observation.

---

## 1. Previous implementation findings (verified, not assumed)

I re-read the code rather than trusting the earlier report. What was actually
true at the start of this mission:

| Claim from the earlier report | Verified state |
|---|---|
| Five roles registered, Reviewer/Tester can reject | true (`agent-roles.ts`) |
| Adaptive planning, not a fixed chain | true (`task-assessment.ts`) |
| Findings, blocking rules, bounded rework | true (`findings.ts`) |
| `coderExecuted: false` hardcoded | **true** — a literal type, no adapter existed |
| `catalogSize: 1`, no escalation | **true** — router filtered the two-entry operational registry |
| Chat/Planner routed through the router | true (3 modified files) |
| Context A/B/D in-process only | **true** — no store, no migration |
| Migration 90 unapplied | **true** (file existed only) |

Two real defects were found in the router while re-reading:

1. It validated the selection through `resolveModel(selected.id, "app-generation")`,
   which refuses anything that is not the generation engine. Routing could only
   ever return one model — the "capability filter" was decorative.
2. `ProviderModelCheck.modelId` was typed `typeof ENGINEERING_MODEL_ID`, and the
   access check answered only for the generation engine. A second model would
   have been "verified" by checking the wrong model.

Both are fixed (see §7).

## 2. Actual Coder execution integration

The existing `generateApp` pipeline remains the **only** generation engine and the
only writer of `project_files`. I did not create a second engine, a second
admission path, or a second run.

The integration point is deliberately **after** admission, not around it:

```
POST …/agent/start → create_generation_job (ONE run) → generateApp (inline|worker)
                                                     ↓ durable rows
engineering-review POST { runId } → readCoderExecution → orchestrator → review
```

`readCoderExecution` (`src/lib/intelligence/coder-adapter.ts` +
`coder-evidence.ts`) is read-only. Its result type fixes
`usedExistingRun: true`, `createdRun: false`, `admitted: false` as literals, so no
caller can ask it to admit or create. `engineExecuted` is derived from the run's
own checkpoints, batches, written files or terminal `done/completed` stage — never
from an HTTP status or a caller's claim.

`OrchestrationResult.coderExecuted` is now a real boolean derived from that
evidence, and `coder` reports the run id, evidence code, status, model, file
count, checkpoint count, routing plan and `surfaceModelExecuted`.

**What I deliberately did not do:** I did not wrap `generateApp` inside the
orchestrator, and I did not add an automatic post-generation review inside
`run-agent.ts`. Either would have created a second control path over the same
run, added unbounded cost to every successful generation, and risked corrupting a
successful run when an optional review failed.

## 3. `generateApp` adapter design

| Concern | Decision |
|---|---|
| Project / run / conversation identity | taken from the existing rows; never minted |
| Idempotency | the existing key is echoed, never re-used to admit |
| Worker lease / fencing | untouched — the adapter only reads |
| Snapshots / checkpoints | read (`checkpointCount`, `filesWritten`), never written |
| Credits | untouched — no reserve, settle, refund or release |
| Cancellation | read from `cancellation_requested_at`; a cancelled run blocks the review |
| Progress events | untouched |
| Verification / repair | untouched |

Failure classification is explicit: `run_terminal_success`,
`run_terminal_failure`, `run_in_flight`, `run_cancelled`, `run_not_found`,
`ownership_denied`, `store_unavailable`.

## 4. Actual end-to-end orchestration path

1. **Planner** — `understandAndRoute` classifies via the Planner model; the route
   reuses that intent instead of paying for a second classification.
2. **Architect** — planned when complexity ≥ moderate or risk ≥ high; the gate is
   `architect_approval` only at critical risk.
3. **Coder** — the existing engine, attached read-only as described in §2.
4. **Reviewer ∥ Tester** — independent model calls with their own instruction, the
   original request, the durable context block and the file evidence.
5. **Orchestrator** — completion requires a real handoff from every planned agent,
   an approving Architect when gated, and no blocking finding.

Skipped stages are recorded: a conversational action plans only the Planner; an
explanation plans the Planner (plus Architect when complex) and never the Coder.

```plantuml
@startuml
title Actual generation orchestration
actor Owner
participant "agent/start" as R
participant "create_generation_job" as A
participant "generateApp" as G
participant "coder-adapter" as C
participant "orchestrator" as O
participant "Architect" as AR
participant "Reviewer" as RV
participant "Tester" as TS

Owner -> R : request
R -> A : admit ONE run
A --> R : run id
R -> G : execute
G --> C : durable run evidence (read only)
C --> O : engineExecuted + evidenceCode
O -> AR : design review (when planned)
AR --> O : approve / revise / clarify
O -> RV : independent review
O -> TS : acceptance validation
RV --> O : findings
TS --> O : test assessment
O --> Owner : completed | rework_required | blocked
@enduml
```

## 5. Independent Reviewer and Tester integration

Each is one bounded provider call through the central router, with:

- its own role instruction (`AGENT_ROLE_DEFINITIONS`);
- the **original** request, never a paraphrase;
- prior handoffs labelled as another agent's conclusions it may challenge;
- the actual file evidence last in the prompt, so a stale summary cannot outrank
  the source;
- a hard JSON output contract; an unparseable response is a failure, not a pass.

The Reviewer's model (`openai/gpt-6-luna`) is not the Coder's model, and the
Tester's (`google/gemini-3.5-flash-lite`) is not the Reviewer's. Independence is
contextual first and model-diverse second.

## 6. Rework behaviour and limitations

- Cycle ceiling comes from the workflow plan (`default 2`, ceiling `3`).
- The anti-loop guard (`no_new_evidence`) stops a repeat review when the blocking
  findings are identical and no source changed.
- **Rework cannot edit source.** A blocking finding produces `rework_required`
  (or `blocked`), which is a hand-back to the generation engine or a human.
- The system never claims rework happened when only a recommendation was
  persisted: `notes` records `rework_requested:cycle=N`, and the verdict is
  `rework_required`.

## 7. Actual model catalog and entitlement evidence

OpenRouter's public catalog (`GET https://openrouter.ai/api/v1/models`) was read
on 2026-11-29. All five requested ids exist:

| Id | Public listing | Prompt USD/token | Completion USD/token | Context |
|---|---|---|---|---|
| `google/gemini-3.8-flash` | yes | 0.000000825 | 0.000004125 | 1,048,576 |
| `anthropic/claude-sonnet-5.5` | yes | 0.000002 | 0.00001 | 1,000,000 |
| `openai/gpt-6-luna` | yes | 0.0000001 | 0.0000005 | 1,050,000 |
| `google/gemini-3.5-flash-lite` | yes | 0.0000003 | 0.0000025 | 1,048,576 |
| `deepseek/deepseek-v4.1-flash` | yes | 0.000000051 | 0.000000567 | 1,048,576 |

**Entitlement is still unverified.** A public listing is not an account
entitlement, and no authenticated `/api/v1/models/user` call was made from this
mission. Every catalog entry therefore carries `entitlement: "unverified"`, and
every routing decision reports it until a real call proves otherwise.

This is why the model-policy wording in `AGENTS.md` changed: the **generation
engine** still has exactly one canonical model and no override; the **agent plane**
now has a five-model catalog with an exact role assignment, no fallback and no
silent substitution.

## 8. Active role-to-model routing configuration

`src/lib/ai/agent-models.ts` is the single source. `roles` on each entry is the
assignment; the router derives candidates from it and ranks by advertised blended
price. Changing an assignment is a one-entry edit, not a call-site edit.

| Role | Model | Cost tier |
|---|---|---|
| planner | `google/gemini-3.8-flash` | 4 |
| architect | `anthropic/claude-sonnet-5.5` | 5 |
| coder | `deepseek/deepseek-v4.1-flash` | 1 |
| reviewer | `openai/gpt-6-luna` | 2 |
| tester | `google/gemini-3.5-flash-lite` | 3 |

Frontend / backend / full-stack routing (`coder-routing.ts`):

- frontend-only → `anthropic/claude-sonnet-5.5`
- backend-only → `deepseek/deepseek-v4.1-flash`
- full-stack → two subtasks, one model each; never the whole task to both
- shared/cross-layer → two subtasks **plus** Architect-defined contracts
- unclassifiable → engine/backend model, with the reason recorded

**Blocker:** the generation engine cannot yet execute the frontend model. Its
model is pinned by migration 86's fixed-model verification gate. The split is
planned, persisted and audited; `surfaceModelExecuted` reports `false` and the
notes explain why. Changing it needs a widened canonical-model contract **and**
Railway runtime evidence per model — an operator decision.

## 9. Planner-based chat model resolution

`CHAT_ROLE = "planner"`. `intent-service.ts` and `conversation-service.ts` both
call `resolveRoleModel(CHAT_ROLE)`; there is no separate chat-model setting. An
unroutable Planner returns a `model_unavailable`/`model_unroutable` result and the
deterministic fallback answers CHAT — it can never admit a generation run for an
ordinary message. Normal chat plans a Planner-only workflow.

## 10. Persistent context database schema (migration 91)

| Table | Key columns | Notes |
|---|---|---|
| `engineering_context_documents` | `project_id`, `user_id`, `context_layer`, `document_type`, `title`, `content`, `content_hash`, `refs jsonb`, `source_revision`, `schema_version`, `verification`, `status`, `run_id`, `task_id` | unique on `(project_id, layer, type, title)` |
| `engineering_context_references` | `document_id`, `source_path`, `source_hash`, `reference_type`, `stale`, `metadata` | unique `(document_id, source_path)` |
| `engineering_decisions` | `decision_type`, `decision`, `rationale`, `evidence_references`, `alternatives`, `status` | append-only |
| `engineering_context_updates` | `change_summary`, `affected_paths`, `source_revision`, `validation_status` | never auto-`verified` |

Layer A (global) is **code-authored** and hashed with the release
(`GLOBAL_CONTEXT_ENTRY`), not stored per user.

## 11. Migration 90 compatibility review

Checked statically against the application calls:

- **Signatures match.** `begin_agent_task(6)`, `record_agent_handoff(26)`,
  `record_agent_routing_decision(10)`, `complete_agent_task(7)`; the TypeScript
  RPC wrappers pass exactly those named parameters.
- **Response types match.** Every function returns `uuid`; the wrapper rejects a
  non-string with a classified error rather than reporting success.
- **Ownership.** Every RPC re-derives the user from `auth.uid()` and re-checks
  `(project_id, user_id)`; the handoff copies the task's project and user.
- **RLS.** SELECT-only for `authenticated` through an owned `projects` row; all
  writes revoked and routed through the SECURITY DEFINER RPCs.
- **Constraints.** `cost_known`/`cost_usd` agree (`null` when unknown);
  `agent_handoffs.agent` includes `coder`; `status` includes `blocked`.
- **Schema search path** is pinned (`public, pg_temp`) on every function.

One gap found and fixed on the application side: the route previously persisted
no routing decision. The `persist` hook now writes the handoff and the routing row
together (best-effort; a routing write failure does not fabricate a handoff).

## 12. Additional migration files and dependencies

- `90_adaptive_multi_agent_intelligence.sql` — tasks, handoffs, routing. Apply
  after 88.
- `91_engineering_context.sql` — durable context, decisions, updates. Apply
  **after 90**.
- Neither is applied. Neither is edited in a historical file.
- Both are additive, non-destructive, and leave generation, credits, snapshots,
  verification, runtime and hosting untouched.

## 13. RLS and ownership design

- Context and agent tables are owner-scoped through `public.projects`
  (`project_id text`, `user_id = auth.uid()`).
- Reads: SELECT only. Writes: SECURITY DEFINER RPCs only.
- Cross-project leakage is prevented twice: RLS at the row level, and
  `selectContextEntries` counts and rejects an entry whose `projectId` differs.
- Global context has no project row, so it cannot be written by a user at all.

## 14. Context freshness and invalidation

- Every document stores per-path SHA-256 refs.
- On read, `markStaleEntries` recomputes against the current files; a mismatch is
  `stale` and is **excluded** from selection and rendered as withheld.
- `mark_engineering_context_stale(project_id, paths)` invalidates only documents
  referencing a changed path.
- An entry with no refs is `unverifiable`, never `fresh`.

## 15. Token and cost accounting

- Each agent handoff records prompt/completion/total tokens and the
  provider-reported `cost_usd`; an unreported cost stays `null` with
  `costKnown: false`.
- The Coder review handoff deliberately carries no cost: the generation run owns
  its cost row, so review accounting does not double-count.
- Prices in the catalog order candidates and produce an estimate
  (`estimateCostUsd`); the estimate is a separate number from reported cost.
- `MAX_INVOCATIONS` bounds paid calls per review request (route: 7).

**Not implemented:** ranking on *historical success evidence*. There is no
per-model outcome store to rank from, and inventing one from memory would be
fabrication.

## 16. Files changed

**Modified (tracked):**
- `src/lib/ai/provider-model-check.ts` — per-model access + per-model cache
- `src/lib/ai/openrouter.ts` — accepts the agent catalog; checks the called model
- `src/lib/ai/registry.ts` — comment only: points at the separate agent catalog
- `AGENTS.md` — agent-plane model policy; migrations 90/91 note

**Modified (previous mission's uncommitted files, extended):**
- `src/lib/intelligence/model-router.ts` — catalog-based routing, real prices
- `src/lib/intelligence/orchestrator.ts` — evidence-derived Coder stage, context
- `src/lib/intelligence/review-service.ts` — context block in the prompt
- `src/app/api/projects/[projectId]/engineering-review/route.ts` — run attach,
  context load/record, coder reporting
- `tests/adaptive-multi-agent.test.ts` — updated assertions + 11 new tests

**New:**
- `src/lib/ai/agent-models.ts`
- `src/lib/intelligence/coder-routing.ts`
- `src/lib/intelligence/coder-evidence.ts`
- `src/lib/intelligence/coder-adapter.ts`
- `src/lib/intelligence/context-store.ts`
- `src/lib/intelligence/context-service.ts`
- `supabase/migrations/91_engineering_context.sql`
- this report

**Documentation updated:** `ADAPTIVE_MULTI_AGENT_ARCHITECTURE.md` (§11),
`MAVLY_CONTEXT_ENGINEERING.md` (§11), `MAVLY_MODEL_ROUTING_POLICY.md` (rewritten),
`MAVLY_AGENT_HANDOFF_CONTRACT.md` (§7).

**Untouched by this mission:** `src/lib/ai/agent.ts`, `src/lib/mavly/run-agent.ts`,
`src/lib/generation/*`, `src/lib/credits/*`, `src/lib/sandbox/*`,
`src/lib/runtime-sandbox/*`, `src/lib/ai/models.ts` (generation pin),
`src/lib/ai/model-verification.ts`, migrations 00–90.

### 16.1 Concurrent mission (not mine)

While this work was in progress, the working tree gained unrelated changes from a
concurrent durable-generation/resume mission. They are preserved untouched and
are **not** part of this report: `src/lib/mavly/run-agent.ts`,
`src/app/project/[projectId]/page.tsx`,
`src/components/workspace/generation/ThinkingStream.tsx`,
`src/components/workspace/generation/useRunResume.ts`, `src/lib/run-progress.ts`
and `src/i18n/en.ts`. The Coder adapter reads `project_runs` columns only, so that
work does not change this integration's contract; a reviewer should still confirm
no overlapping edit to the run row or resume state.

## 17. Tests added

In `tests/adaptive-multi-agent.test.ts` (provider-free, database-free):

1. every role resolves its exact assigned model;
2. the router only ever returns a catalogued model;
3. catalog has five unique models with real prices;
4. frontend-only → one frontend subtask;
5. backend-only → one backend subtask;
6. full-stack → two subtasks with distinct models;
7. shared → Architect defines contracts;
8. unclassifiable → engine model with the reason;
9. real run attaches with `createdRun: false`, `admitted: false`;
10. admitted run with no work is not "executed";
11. cancellation reported from persisted state;
12. missing/foreign run never implies execution;
13. unknown cost stays `null`;
14. surface model reported as not executed when the engine is pinned;
15. backend surface model matches the executed engine model;
16. `engineExecuted` is derived, not asserted.

## 18. Tests actually executed

**None.** `AGENTS.md` prohibits agent-run tests. No test result is claimed.

## 19. Tests blocked by `AGENTS.md`

`npm test`, `npx tsc --noEmit`, `npm run lint`, `npm run build`, `npm run dev`,
browser automation and manual HTTP probes. Migration application is reserved to
the operator.

## 20. Regressions and remaining risks

- **Frontend Coder execution is blocked** by the canonical generation-model gate
  (migration 86). The split is planned and audited, not executed.
- **No entitlement evidence.** All five models are publicly listed; none is
  proven for the account. A missing entitlement is a refusal, not a fallback.
- **Migrations 90/91 unapplied.** Persistence and durable context are unavailable
  until applied; the API reports `MIGRATION_REQUIRED`/degraded status.
- **Chat now depends on a different model.** If `google/gemini-3.8-flash` is not
  entitled, chat reports `model_unavailable` instead of silently using DeepSeek.
  This is intended but is a behavior change operators must expect.
- **Cost exposure changed.** Reviewer/Tester/Architect calls are new paid calls
  with larger context; `MAX_INVOCATIONS = 7` bounds them, but a review is not
  free.
- **`catalogSize` and `entitlement` are not persisted** by migration 90 (its
  columns predate them); the routing row stores the pre-existing subset.
- **No live read** of `project_runs` by the adapter has occurred, so the
  ownership-denied path is reviewed, not observed.

## 21. Exact developer-controlled staging validation plan

1. Apply `90_adaptive_multi_agent_intelligence.sql`, then
   `91_engineering_context.sql` to staging. Confirm the seven tables exist and
   that `authenticated` has SELECT only.
2. `npx tsc --noEmit` and `npm run lint`; then `npm test` (the new tests are
   provider-free and database-free).
3. Prove entitlement: call OpenRouter's `/api/v1/models/user` with the staging key
   and confirm each of the five ids is listed. If one is absent, stop — the router
   will refuse it by design.
4. Run one ordinary chat message and confirm it is answered by
   `google/gemini-3.8-flash` and creates **no** `project_runs` row.
5. Run one generation via `agent/start`; note the run id and confirm exactly one
   `project_runs` row exists.
6. `POST /api/projects/{ownedProjectId}/engineering-review` with
   `{ "objective": "...", "runId": "<that run id>" }`. Confirm
   `coderExecuted: true`, `coder.usedExistingRun: true`, no new run row, and
   `context.status: "ok"`.
7. Repeat without `runId` and confirm the review is labelled review-only
   (`coderExecuted: false`) rather than blocked.
8. Attempt the same review as a second user and confirm the existing
   non-enumerating 403.
9. Change one referenced source file, re-read `GET …/engineering-review` and
   confirm the affected context document is `stale` and withheld.
10. Unset `OPENROUTER_API_KEY` and confirm chat reports `model_unavailable`, and
    that no `project_runs` row is created for a chat message.
11. Record the observed per-model token counts and provider-reported costs, and
    compare them with the catalog estimate before enabling this in production.

---

## Acceptance criteria

Statuses are limited to the mission's vocabulary. No criterion is marked verified.

### Coder integration

| Criterion | Status |
|---|---|
| Existing `generateApp` invoked through a Coder adapter contract | IMPLEMENTED, STATICALLY REVIEWED |
| No parallel generation engine | IMPLEMENTED, STATICALLY REVIEWED |
| One durable run used (`createdRun: false`, `admitted: false` literals) | IMPLEMENTED, STATICALLY REVIEWED |
| Worker, lease, snapshot, cancellation, credit protections intact | IMPLEMENTED, STATICALLY REVIEWED (nothing under those modules changed) |
| Actual execution evidence derived and persisted in the handoff | IMPLEMENTED, STATICALLY REVIEWED |
| Live evidence read from a real run | BLOCKED (needs an applied migration and a real run) |

### Model routing

| Criterion | Status |
|---|---|
| Central registry and router operational | IMPLEMENTED, STATICALLY REVIEWED |
| Planner model is the default chat model | IMPLEMENTED, STATICALLY REVIEWED |
| Role-aware selection for the five approved models | IMPLEMENTED, STATICALLY REVIEWED |
| No unapproved model invoked | IMPLEMENTED, STATICALLY REVIEWED (catalog + wire gate) |
| Entitlement and cost decisions auditable | IMPLEMENTED, STATICALLY REVIEWED |
| Per-account entitlement proven | BLOCKED (no authenticated listing called) |
| Frontend Coder model actually executes | BLOCKED (canonical generation-model gate) |
| Historical-success ranking | NOT IMPLEMENTED (no outcome store; documented) |
| Focused frontend/backend/full-stack tests | TESTS ADDED, NOT RUN |

### Persistent context

| Criterion | Status |
|---|---|
| Layers A/B/C/D durably stored or correctly mapped | IMPLEMENTED, STATICALLY REVIEWED (A in code, B/C/D in migration 91) |
| Context survives process restart | IMPLEMENTED, STATICALLY REVIEWED (relational rows) |
| Freshness validated against current files | IMPLEMENTED, STATICALLY REVIEWED |
| Retrieval scoped and bounded | IMPLEMENTED, STATICALLY REVIEWED |
| Cross-project isolation | IMPLEMENTED, STATICALLY REVIEWED (RLS + selection guard) |
| Incremental updates only | IMPLEMENTED, STATICALLY REVIEWED |
| Live read/write and RLS behaviour | BLOCKED (migration 91 not applied) |

### Database

| Criterion | Status |
|---|---|
| Migration 90 statically checked against application code | IMPLEMENTED, STATICALLY REVIEWED |
| Additional migration additive | IMPLEMENTED, STATICALLY REVIEWED |
| Persistence failures honestly represented | IMPLEMENTED, STATICALLY REVIEWED |
| RLS and ownership preserved | IMPLEMENTED, STATICALLY REVIEWED |
| No migration applied by the agent | VERIFIED (none executed) |
| Migrations applied in staging | BLOCKED (operator action) |

### Quality

| Criterion | Status |
|---|---|
| Independent Reviewer executes | IMPLEMENTED, STATICALLY REVIEWED (real call path) |
| Tester executes where permitted | IMPLEMENTED, STATICALLY REVIEWED |
| Bounded rework implemented | IMPLEMENTED, STATICALLY REVIEWED |
| No false success status | IMPLEMENTED, STATICALLY REVIEWED (evidence-derived verdicts) |
| Regression tests added | TESTS ADDED, NOT RUN |
| Existing pipeline foundations preserved | IMPLEMENTED, STATICALLY REVIEWED (no protected file edited) |

### PlantUML: independent review and bounded rework

```plantuml
@startuml
start
:reviewer + tester run in parallel\n(own context, own model);
:findings (evidence required);
if (blocking finding?) then (no)
  :verdict = completed;
  stop
else (yes)
  if (same fingerprints AND\nno source changed?) then (yes)
    :blocked: no_new_evidence;
    stop
  endif
  if (cycle >= plan.maxReworkCycles?) then (yes)
    :rework_required: rework_limit;
    stop
  else (no)
    :hand back to generation / human;
    :review next cycle with new evidence;
  endif
endif
stop
@enduml
```

### PlantUML: persistent context lifecycle

```plantuml
@startuml
start
:files change;
:mark_engineering_context_stale(paths);
:only referencing documents go stale;
:load = Layer A + B/C/D;
:recompute hashes;
if (stale?) then (yes) :withhold; endif
:select within budgets;
:render subordinate block;
:agents work from source + context;
:recordReviewContext(unverified);
stop
@enduml
```

---

## Final verdict

**PARTIALLY IMPLEMENTED — BLOCKERS DOCUMENTED**

Delivered and statically reviewed: evidence-derived Coder integration against the
single existing engine, a five-model agent catalog with the exact requested
assignment, per-model entitlement checks, deterministic frontend/backend/
full-stack routing, durable four-layer context with freshness and invalidation,
and additive migrations 90/91 with owner-scoped RLS.

Blockers, all requiring a human: migration 90/91 application, per-account
entitlement evidence, and the canonical-model gate that prevents the frontend
Coder model from executing inside `generateApp`. No test, migration, provider call
or deployment was run, so nothing here is claimed as verified.
