# Mavly — Layer B: Adaptive Multi-Agent Engineering Orchestrator

**Date:** 2026-11-30
**Branch:** `main` at `f6bd240` (dirty working tree at start — see §21)
**Verdict:** **PARTIALLY IMPLEMENTED — DEVELOPER VALIDATION PENDING**

> Static source inspection only. No test, typecheck, lint, build, migration,
> provider call or live run was executed, because `AGENTS.md:29-35` prohibits
> automated verification by agents. Anything that would normally read "verified"
> says what it actually is.

---

## 1. Executive summary

The audit changed the shape of this mission, the same way it did for Layer A.

**Most of Layer B already existed.** HEAD is literally
`47ab1e1 feat(intelligence): implement adaptive multi-agent orchestration and image
authorization`, followed by `f6bd240 refactor(intelligence): implement tiered
context loading and observability`. The repository already had:

- Adaptive workflow selection (`task-assessment.ts`) that does **not** run a fixed
  six-agent chain — it plans 1 agent for chat, 2 for a trivial change, and up to 5
  with an approval gate for a critical one.
- A central model router whose active assignment **already matches the brief's
  table** exactly, including the frontend/backend coder split.
- Versioned contracts (`UserIntent` v1, `AgentHandoff` v1 with `validateHandoff`).
- Context manifests with layers, freshness, content hashes and source refs.
- Durable engineering decisions in `engineering_decisions` (migration 91) with a
  `superseded` status.
- Evidence-based review, findings with severity, rework decisions with an
  anti-loop guard, and disagreement records that explicitly refuse to vote.
- A frontend/backend execution seam inside `generateApp` (`generation-coder.ts`,
  written by the concurrent agent) that partitions a mixed batch into sequential
  homogeneous groups.

**Three genuine gaps existed, and they are the three the brief emphasises most:**

1. **No file-ownership partitioning anywhere.** `grep` for `ownedFiles`,
   `fileOwnership`, `overlap` across the entire intelligence and orchestration
   layers returned nothing but unrelated RLS-ownership strings. The brief's
   hardest requirement — "two coding models must NEVER concurrently write the same
   files" — had no implementation. The existing `generation-coder.ts` partition is
   a *batch grouping* decision, not an ownership check: it groups a single
   manifest for one run, and never compares two tasks' scopes.
2. **No task graph.** The plan was stages (`{agents, mode, gate}`), persisted as
   JSON. There was no per-task identity, no dependency edges, no per-task
   ownership, and no way to say "these two tasks may run together and those two
   may not". `handoff.ts` carries a `dependencies: string[]` field on the *output*,
   but nothing consumed it.
3. **Contradiction handling stopped at escalation.** `findings.ts` records a
   disagreement and names how to escalate it (`needs_evidence` /
   `architect_review` / `human_review` / `decided`). It deliberately decides
   nothing. There was no authority ordering, no evidence tie-break, and no
   `blocksDependentWork` signal.

This work adds exactly those three, as four new pure modules plus one additive
observability change. It adds **no** second generation engine, no second
orchestrator, no second retry or recovery system, and no model-policy change.

## 2. Initial audit findings

### 2.1 What the repository actually contains

| Capability | Location | State |
|---|---|---|
| Adaptive workflow selection | `intelligence/task-assessment.ts` (297 lines) | **PRESERVED** |
| Five agent roles + authority | `intelligence/agent-roles.ts` (137) | **PRESERVED** |
| Central model router | `intelligence/model-router.ts` (407) | **PRESERVED** |
| Frontend/backend coder routing | `intelligence/coder-routing.ts` (193) | **PRESERVED** |
| Per-batch coder execution seam | `ai/generation-coder.ts` (331) | **PRESERVED** (concurrent agent's work) |
| Coder execution evidence | `intelligence/coder-evidence.ts` (314) | **PRESERVED** (concurrent agent's work) |
| Orchestrator | `intelligence/orchestrator.ts` (604) | **PRESERVED** |
| Intent/action contracts | `intelligence/contracts.ts` (126) | **PRESERVED** |
| Handoff contract + validation | `intelligence/handoff.ts` (291) | **PRESERVED** |
| Findings, severity, rework | `intelligence/findings.ts` (347) | **PRESERVED** |
| Review service | `intelligence/review-service.ts` (396) | **PRESERVED** |
| Context manifest + layers | `intelligence/context-manifest.ts` (420) | **PRESERVED** |
| Context service + store | `context-service.ts` (290), `context-store.ts` (350) | **PRESERVED** |
| Decision persistence | `context-store.ts` + migration 91 | **PRESERVED** |
| Agent task store | `intelligence/store.ts` (343) + migration 90 | **PRESERVED** |
| Engineering-review route | `app/api/projects/[projectId]/engineering-review/route.ts` | **PRESERVED** |
| Image authorization (Planner-only) | `images/authorization*.ts`, migration 92 | **PRESERVED** |
| Layer A recovery | `generation/recovery-*.ts`, migration 93 | **PRESERVED** |

### 2.2 The three gaps, precisely

**Gap 1 — file ownership.** The brief requires: obtain the file inventory, assign
explicit scopes, detect overlaps, partition into non-conflicting groups, and
default to sequential when uncertain. None of that existed. `generation-coder.ts`
partitions *one* manifest's entries into homogeneous batches by surface and output
budget; it never asks whether two different tasks can write the same path, because
within one run there is only one writer.

**Gap 2 — task graph.** `WorkflowStage` is `{ id, agents, mode, gate, purpose }`.
It has no task id, no dependencies, no owned files, no per-task status. The plan
is persisted as a JSON blob of stages. A stage can say `mode: "parallel"` but
nothing validates that its members are actually safe to run together — the
`verify` stage uses `parallel` for reviewer + tester, which is safe only because
both are read-only. That safety was an assumption in a comment, not a check.

**Gap 3 — contradiction resolution.** `recordDisagreement` returns
`resolution: "architect_review"` and a note. Nothing orders the claims by
authority, nothing distinguishes "one side cited a file and the other did not",
and nothing returns a signal that dependent work must stop. An orchestrator
consuming it could proceed on a guess.

### 2.3 Conflicts and things deliberately not changed

- **Model policy: no conflict.** The brief's table (Planner `gemini-3.8-flash`,
  Architect `claude-sonnet-5.5`, Frontend `claude-sonnet-5.5`, Backend
  `deepseek-v4.1-flash`, Reviewer `gpt-6-luna`, Tester `gemini-3.5-flash-lite`,
  Image `flux-3-image-klein`) matches `model-router.ts`'s documented active
  assignment and `agent-models.ts`. **No model allocation was changed.** The one
  nuance is recorded in §15.
- **`AGENTS.md` forbids multi-model *tiers* and fallback.** The brief asks for
  per-role models, which is what already exists — a role assignment, not a tier
  system. No fallback was introduced.
- **The concurrent agent owns the coder execution path.** `agent.ts`,
  `agent-models.ts`, `coder-evidence.ts`, `coder-routing.ts`, `model-router.ts`,
  `orchestrator.ts`, `provider-usage.ts`, `run-agent.ts` and four test files are
  modified, plus four untracked files. Their `orchestrator.ts` diff is purely
  additive (adds `modelsUsed` to the result shape). **I did not touch any of them.**

## 3. Existing capabilities preserved

No modification to:

- `src/lib/ai/agent.ts` (`generateApp` — the only generation engine)
- `src/lib/ai/generation-coder.ts`, `agent-models.ts`, `openrouter*.ts`, `provider.ts`
- `src/lib/mavly/run-agent.ts`, `api.ts`, `store.ts` (beyond Layer A's earlier addition)
- `src/lib/intelligence/orchestrator.ts`, `task-assessment.ts`, `agent-roles.ts`,
  `model-router.ts`, `coder-routing.ts`, `coder-evidence.ts`, `review-service.ts`,
  `findings.ts`, `handoff.ts`, `contracts.ts`, `context-*.ts`, `store.ts`
- `src/lib/images/*` (Planner-only authorization, FLUX integration, caching)
- `src/lib/credits/*`
- `src/lib/generation/*` (Layer A)
- `supabase/migrations/16`, `31`, `33`, `63`, `70`, `90`, `91`, `92`, `93`

**No second engine. No second orchestrator. No second retry system. No second
image pipeline. No billing change.**

## 4. Missing capabilities identified

| # | Gap | Severity | Status after this work |
|---|---|---|---|
| 1 | File ownership partitioning | **Critical** — the brief's hardest rule | **IMPLEMENTED** |
| 2 | Task graph with per-task identity, dependencies, scopes | High | **IMPLEMENTED** |
| 3 | Authority-ordered contradiction resolution with a blocking signal | High | **IMPLEMENTED** |
| 4 | Layer B observability events | Medium | **IMPLEMENTED** |
| 5 | `authorizeTransition` wired into production write paths | Medium | **BLOCKED** — see §14 |
| 6 | Orchestration plan persisted to a durable table | Medium | **NOT IMPLEMENTED** — see §16 |
| 7 | A Tester that actually executes tests | — | **BLOCKED** by `AGENTS.md` |

## 5. Architecture overview

```plantuml
@startuml
skinparam componentStyle rectangle
skinparam packageStyle rectangle

package "Existing — preserved" {
  [task-assessment.ts\nadaptive stage plan] as ASSESS
  [agent-roles.ts\n5 roles + authority] as ROLES
  [model-router.ts\ncentral model policy] as ROUTER
  [coder-routing.ts\nfrontend/backend split] as CROUTE
  [orchestrator.ts\nagent calls + rework] as ORCH
  [review-service.ts\nagent invocation] as REVIEW
  [findings.ts\nseverity + rework guard] as FIND
  [handoff.ts\nAgentHandoff v1] as HANDOFF
  [context-manifest.ts\nlayered context] as CTX
  [context-store.ts\nengineering_decisions] as DECISIONS
  [generation-coder.ts\nexecution seam] as EXEC
  [generateApp\nONLY writer of project_files] as ENGINE
}

package "Layer B — added (pure)" {
  [file-ownership.ts\nscope overlap + groups] as OWN
  [task-graph.ts\nAgentTask v1 + deps] as GRAPH
  [contradiction.ts\nauthority + blocking] as CONTRA
  [execution-plan.ts\nstage plan → task graph] as BUILD
}

ASSESS --> BUILD : stages
CROUTE --> BUILD : surface split
BUILD --> GRAPH : tasks
BUILD --> OWN : ownership claims
OWN --> BUILD : parallel groups
GRAPH --> ORCH : validated, ordered tasks
CONTRA --> ORCH : blocking signal
ORCH --> REVIEW : one call per task
REVIEW --> HANDOFF : validated output
ORCH --> FIND : findings → rework
ORCH -.-> ENGINE : **never calls it**
EXEC --> ENGINE : the only path
CTX --> REVIEW : bounded context
DECISIONS --> CTX : durable decisions

note right of OWN
  Plans only. No lock, no lease,
  no database row. The migration-16
  lease fence remains the real
  concurrency control.
end note

note bottom of BUILD
  A stage says "these run together".
  Ownership says "these MAY run together".
  The narrower answer wins.
end note
@enduml
```

## 6. Adaptive agent-selection algorithm

### 6.1 What already existed (preserved, not rewritten)

`assessTask` → `planWorkflow` is a pure two-step decision:

1. **Complexity** from requirement count and estimated file count
   (`trivial` / `simple` / `moderate` / `complex`).
2. **Risk** from security, database and payment signals
   (`low` / `medium` / `high` / `critical`).

Then `planWorkflow` staffs roles:

| Condition | Consequence |
|---|---|
| `CHAT` / `CLARIFY` | One `planner` stage. **No coder, no run, no credit hold.** |
| `EXPLAIN` / `PROJECT_QUESTION` | `planner` (+ `architect` if complex or risky). **Never the coder.** |
| `moderate`/`complex` OR `high`/`critical` risk | Adds `architect`; `critical` gates implementation on approval |
| `complexity !== trivial` OR `risk !== low` | Adds `reviewer` |
| `moderate`/`complex` OR `high`/`critical` risk | Adds `tester`, parallel with `reviewer` |
| `high`/`critical` risk | `verify` stage gate becomes `reviewer_blocking` |

This satisfies the brief's Examples A–E directly:

- **A (simple landing page)** → `plan` → `implement` → `verify(reviewer)`. No
  Architect, no Tester.
- **B (restaurant booking)** → `plan` → `design` → `implement` → `verify(reviewer ∥ tester)`.
- **C (simple UI modification)** → `plan` → `implement` → `verify(reviewer)`.
- **D (complex SaaS)** → full chain with an approval gate and up to 3 rework cycles.
- **E (conversational)** → `converse` only.

**No fixed six-agent chain exists.** The role count is 5, and the minimum is 1.

### 6.2 What this work adds

`buildExecutionPlan` converts that stage plan into a task graph. It decides
nothing new about *which* roles run — that would be a second source of truth. It
adds:

- per-task identity (`{planId}:coder:frontend`), status and skip reason;
- dependency edges derived from the stage order (coder depends on planner and,
  when contracts are being designed, on the architect; reviewer/tester depend on
  every coder task);
- the coder split into two surface tasks with disjoint declared scopes;
- an explicit `skippedRoles` list so "not needed" and "dropped to save tokens"
  are distinguishable.

```plantuml
@startuml
start
:Planner signals\n(action, requirements, files, risk);
if (conversational?) then (yes)
  :plan = converse\n1 task;
  stop
endif
if (explanation?) then (yes)
  :plan = explain\nplanner (+ architect);
  stop
endif
:plan = plan stage;
if (moderate/complex OR high/critical risk?) then (yes)
  :add design stage\n(architect);
endif
:add implement stage;
:split coder by surface\n(frontend / backend / both);
if (complexity > trivial OR risk > low?) then (yes)
  :add verify stage;
  if (moderate/complex OR high/critical risk?) then (yes)
    :reviewer ∥ tester;
  else (no)
    :reviewer only;
  endif
endif
:buildExecutionPlan;
:partition by file ownership;
if (ownership bounded?) then (yes)
  :parallel groups;
else (no)
  :one sequential group;
endif
stop
@enduml
```

## 7. Typed contract definitions

### 7.1 What already existed (preserved)

| Contract | Version | Validation |
|---|---|---|
| `UserIntent` | 1 | `normalizeIntent` — rejects invalid action, clamps lists |
| `AgentHandoff` | 1 | `validateHandoff` — version, taskId, agent, objective, cost coherence |
| `Finding` | — | `parseFindings`, `normalizeSeverity`, `isSeverity` |
| `Disagreement` | — | `recordDisagreement` |

### 7.2 What was missing: the INPUT contract

`AgentHandoff` is what an agent *returns*. Nothing described what a task *is*.
`AgentTask` v1 fills that:

```ts
interface AgentTask {
  schemaVersion: 1;
  taskId: string;
  runId: string | null;
  planId: string;
  agentRole: AgentRole;
  objective: string;
  inputContext: readonly string[];
  requiredCapabilities: readonly string[];
  dependencies: readonly string[];
  ownedFiles: readonly string[];      // ← the ownership scope
  acceptanceCriteria: readonly string[];
  constraints: readonly string[];
  status: AgentTaskStatus;
  skipReason: SkipReason | null;
  required: boolean;
}
```

`validateAgentTask` enforces, in this order:

1. **Version first.** `schemaVersion !== 1` returns immediately with
   `unsupported task schema version N; this reader accepts 1 only`. Every later
   check assumes v1 semantics, so running them on a v2 payload would produce
   confident nonsense.
2. Required fields, role membership, status membership.
3. **Skip coherence:** a `skipped` task must carry a `skipReason`; a non-skipped
   task must not. This is what makes "skipped" auditable.
4. **No self-dependency** — that is an unstartable task, not a cycle.

`ExecutionPlan` v1 is validated the same way, plus one cross-field rule: a role
that appears in `tasks` may not also appear in `skippedRoles`.

### 7.3 No new validation dependency

Validation is hand-written in the same style `validateHandoff` already uses.
Adding zod or ajv for two interfaces would be a dependency for its own sake, and
`AGENTS.md` asks for a concrete need. There is none.

## 8. Context isolation design

**Preserved entirely.** `context-manifest.ts` already implements what the brief
asks for:

| Brief requirement | Existing implementation |
|---|---|
| Schema version | `CONTEXT_MANIFEST_VERSION = 1` |
| Run / task id | `ManifestInput` |
| Agent role | `ManifestInput` |
| Included references | `ContextEntry.sourceRefs` |
| Excluded categories | `ContextSelectionRequest` |
| Source attribution | `ContextSourceRef` per entry |
| Size / token estimate | `estimatedChars` |
| Freshness | `entryFreshness`, `withFreshness`, `markStaleEntries` |
| Untrusted content cannot override policy | `GLOBAL_INVARIANTS` + `globalContextManifest()` |

`selectContextEntries` already ranks and bounds what an agent receives, so the
brief's "do not send the entire repository to every agent" is satisfied. Layer B
does not duplicate it; `AgentTask.inputContext` carries the *references* the
manifest selected, not the content.

## 9. Persistent decision design

**Preserved.** Migration 91's `engineering_decisions` already has every field the
brief lists:

| Brief field | Column |
|---|---|
| Decision ID | `id` |
| Schema version | migration marker `91` |
| Run ID | `run_id` |
| Related task IDs | `task_id` |
| Decision category | `decision_type` (1–80 chars) |
| Decision statement | `decision` |
| Supporting evidence | `evidence_references` |
| Alternatives considered | `alternatives` |
| Rationale | `rationale` |
| Authoring agent | recorded via the run/task |
| Timestamp | `created_at` |
| Status | `status` ∈ `proposed`/`accepted`/`rejected`/`superseded` |
| Superseded reference | `status = 'superseded'` retains the row |

`recordEngineeringDecision` and `listEngineeringDecisions` are the existing
accessors; the latter already filters to `accepted`/`proposed`, so a superseded
decision is traceable in the table but never injected as current context.

**No new decision table was created.**

## 10. Contradiction-resolution algorithm

### 10.1 The authority order

```
user_requirement  <  security_constraint  <  accepted_architecture
                  <  verified_evidence    <  unverified_claim
```

Lower index wins. **A later agent does not outrank an earlier one, and a more
confident model does not outrank a less confident one.** Confidence is recorded
and never used to break a tie — that is the specific failure the brief names
("do not blindly accept the most confident-sounding model").

### 10.2 The algorithm

```plantuml
@startuml
start
:two or more claims\nabout one proposition;
if (fewer than 2 claims?) then (yes)
  :resolved_by_authority\n(no contradiction exists);
  stop
endif
:rank claims by authority;
if (exactly one claim at the top rank?) then (yes)
  :resolved_by_authority\nwinner = top claim;
  stop
endif
:tied at the top rank;
if (exactly one tied claim cites evidence?) then (yes)
  :resolved_by_evidence\nwinner = the one with evidence;
  stop
endif
if (no tied claim cites evidence?) then (yes)
  :needs_evidence\nblocks if critical/high;
  stop
endif
:both sides cite evidence;
if (subject is a design question?) then (yes)
  :needs_architect\nblocks if critical/high;
else (no)
  :needs_human\nblocks if critical/high;
endif
stop
@enduml
```

Design subjects are `api_contract`, `data_model`, `architecture` and
`file_ownership`. Everything else (`security`, `requirement_coverage`,
`test_outcome`, `other`) escalates to a human, because an Architect is not the
authority on whether a test passed.

### 10.3 Blocking

`blocksDependentWork` is true when the contradiction is `critical` or `high` and
no claim won. `contradictionsBlock` returns `blocked: true` if **any** resolution
blocks — partial progress on a disputed foundation is how a run reports success
while building on a guess.

`dedupeContradictions` collapses a dispute re-raised with reworded prose in a
rework cycle, so a stalled loop does not look like accumulating findings.

### 10.4 What it does not do

It does not invent evidence. It does not pick a winner by recency, verbosity or
confidence. It does not silently drop an unresolved contradiction — it returns
`nextAction` naming the concrete next step.

## 11. File ownership and parallel execution algorithm

### 11.1 The rule

Two tasks may share a group only if no pair of their declared scopes can match a
common path. Everything uncertain resolves to sequential.

### 11.2 Scope parsing

A scope is normalized to segments: literal, `*` (single) or `**` (deep). The
**literal prefix** (segments before the first wildcard) is what makes overlap
decidable.

### 11.3 Overlap test

| Case | Result |
|---|---|
| Identical raw scope | `exact` conflict |
| Both fully literal, different | **No conflict** — equal or disjoint, nothing between |
| Both have literal prefixes, one contains the other | `glob_overlap` conflict |
| Both have literal prefixes, disjoint | **No conflict** |
| Either side has no literal prefix | Refused before this point |

### 11.4 Refusals (the bias toward sequential)

| Input | Result |
|---|---|
| `**` or `*` at the root | `unknown_ownership` / `wildcard_scope` — a wildcard hides every conflict |
| A task declaring no paths | `unknown_ownership` — unknown is not empty |
| Empty claim set | `no_claims` |

A single unbounded task **fails the whole plan**. Silently dropping it would
parallelise the rest against an unknown writer.

### 11.5 Grouping

Greedy in declaration order: a task joins the first group where it conflicts with
nobody already placed, otherwise it opens a new group. Order is preserved so the
caller's dependency order is never reordered.

```plantuml
@startuml
skinparam defaultTextAlignment left
start
:collect OwnershipClaims\n(taskId, surface, paths);
if (any claim has a pure wildcard?) then (yes)
  :REFUSE unknown_ownership;
  stop
endif
if (any task declares no paths?) then (yes)
  :REFUSE unknown_ownership;
  stop
endif
:parse every scope into segments;
:pairwise overlap test;
:record every conflict for the audit;
partition "grouping (declaration order)" {
  :for each task;
  :join first group with no conflict;
  :else open a new group;
}
if (groups == 1?) then (yes)
  :sequential = true;
else (no)
  :parallel across groups\nsequential within each;
endif
:launchableGroup() re-runs the guard\nover the group about to launch;
stop
@enduml
```

### 11.6 The pre-launch guard

`launchableGroup` re-runs `planFileOwnership` over exactly the tasks in the group
about to launch. This exists because **a plan can go stale**: it was computed from
declared scopes, and a task may widen its scope before launch. Re-checking is
cheap and is the difference between "safe when planned" and "safe now".

### 11.7 What this is not

There is **no lock, no lease and no database row**. `generateApp` remains the only
writer of `project_files`, and migration 16's lease fence remains the real
concurrency control. This module is the *planning* decision that keeps two
concurrent model calls from being pointed at one path. A lock would be a second
concurrency system beside the one that already exists.

## 12. Review and targeted rework flow

**Preserved.** `findings.ts` already implements the brief's requirements:

- Severity: `critical` / `high` / `medium` / `low` / `informational`.
- `blocksCompletion` / `blockingFindings` — critical and high block.
- `findingFingerprint` — stable identity for anti-loop detection.
- `reworkDecision` — returns `complete` / `rework` / `blocked`, checking
  **no-new-evidence before the cycle ceiling**, because a stalled loop and an
  exhausted budget need different operator actions.

`orchestrator.ts` already:

- runs rework cycles bounded by `plan.maxReworkCycles` (1–3);
- refuses a duplicate `role:cycle` invocation;
- enforces a hard `maxInvocations` ceiling (default 10, max 40);
- distinguishes "call never made" (`null`, ceiling) from "call made and failed"
  (non-completed handoff) — reporting both as "agent failed" would hide a spend
  ceiling behind a provider error;
- records disagreement between verify agents and routes it.

**What Layer B adds:** `resolveContradiction` gives that disagreement a decision,
and `blocksDependentWork` gives the orchestrator a signal it can act on. The
rework *mechanism* is unchanged.

## 13. Failure propagation

| Failure | Existing handling | Preserved? |
|---|---|---|
| Agent call fails | Handoff status `failed` → verdict `failed` | **PRESERVED** |
| Invocation ceiling | `notes: invocation_ceiling_reached` → `failed` | **PRESERVED** |
| Architect refuses a gated design | Verdict `blocked`, `architect_did_not_approve` | **PRESERVED** |
| Coder evidence absent when required | Verdict `blocked`, `coder_execution_unavailable` | **PRESERVED** |
| Coder cancelled | Verdict `blocked`, `coder_cancelled` | **PRESERVED** |
| Rework limit reached | Verdict `rework_required`, `rework_limit` | **PRESERVED** |
| No new evidence | Verdict `blocked`, `no_new_evidence` | **PRESERVED** |
| Persistence failure | `notes: handoff_persist_failed` — never fabricates success | **PRESERVED** |

**What Layer B adds:** `blockedByFailure` computes which tasks a failure blocks,
transitively, and **stops at an optional dependent** — continuing past it would
block a required grandchild on a failure its own optional parent already absorbed.

```plantuml
@startuml
participant "Task A\n(required)" as A
participant "Task B\n(optional)" as B
participant "Task C\n(required)" as C
participant "Orchestrator" as O

O -> A : run
A --> O : failed
O -> O : blockedByFailure(A)
note right of O
  B is optional → recorded, NOT blocked.
  The chain STOPS at B, so C is not
  blocked on a failure B absorbed.
end note
O -> B : skipped (optional_failure_recorded)
O -> C : run (its dependency B did not fail)
@enduml
```

## 14. Layer A integration

| Layer A capability | Layer B usage |
|---|---|
| Recovery Coordinator (`recovery-*.ts`) | **Not used.** It is read-only and must not become an orchestration scheduler. |
| `authorizeTransition` | **NOT WIRED** — see below |
| Lease fencing | Untouched; still the only real concurrency control |
| Cancellation / resume | Untouched; `coderEvidence.cancellationRequested` already blocks |
| Admission control | Untouched; orchestration admits no run |
| Retry policy | Untouched; no second retry system |
| Dead-letter | Untouched |
| Credit reconciliation | Untouched; orchestration spends no credits |

**`authorizeTransition` wiring status: still unwired.** `grep -rn
"authorizeTransition" src/ --include=*.ts` returns **zero callers** outside
`state-machine.ts`. This is unchanged from Layer A's report, and it remains
blocked for the same reason: the natural call sites are `run-agent.ts` and
`api.ts`, both of which the concurrent agent is actively modifying. Wiring it now
would risk overwriting their work.

**Layer B does not duplicate it.** `task-graph.ts` has its own `AgentTaskStatus`
(`pending`/`ready`/`running`/`completed`/`failed`/`skipped`/`blocked`), which is
**orchestration task state, not durable run state**. The two vocabularies are
deliberately separate: a task is not a run, and conflating them would create the
parallel run lifecycle the architecture forbids. A task's status never writes
`project_runs.stage`.

## 15. Model-routing status and policy conflicts

**No conflict requiring a product decision.** The brief's intended allocation and
`model-router.ts`'s documented active assignment agree:

| Role | Brief | `model-router.ts` | Match |
|---|---|---|---|
| Planner | `google/gemini-3.8-flash` | `google/gemini-3.8-flash` | ✅ |
| Architect | `anthropic/claude-sonnet-5.5` | `anthropic/claude-sonnet-5.5` | ✅ |
| Frontend Coder | `anthropic/claude-sonnet-5.5` | `FRONTEND_CODER_MODEL_ID` | ✅ |
| Backend Coder | `deepseek/deepseek-v4.1-flash` | `BACKEND_CODER_MODEL_ID` | ✅ |
| Reviewer | `openai/gpt-6-luna` | `openai/gpt-6-luna` | ✅ |
| Tester | `google/gemini-3.5-flash-lite` | `google/gemini-3.5-flash-lite` | ✅ |
| Image | `black-forest-labs/flux-3-image-klein` | image path | ✅ |

**One nuance, recorded honestly.** `model-router.ts` resolves the `coder` *role*
to `deepseek/deepseek-v4.1-flash` and says so explicitly:

> "The frontend/backend Coder split is a SURFACE decision, not a role decision."

So there are five role assignments plus a surface split, not six independent role
assignments. This is a deliberate design choice already in the code, not a gap.
The frontend model is reached through `coder-routing.ts` → `generation-coder.ts`,
which is the execution seam. **I changed nothing here.**

**`AGENTS.md` forbids tiers, specialist selection and fallback.** The brief asks
for per-role models, which is a fixed assignment table — not a tier system, not a
fallback chain. No fallback was introduced. `model-router.ts` refuses rather than
falling back, which is the correct behaviour.

## 16. Database changes and migration status

**No migration was created.** The brief says: "Reuse existing tables and
structures whenever practical. Only introduce a new migration when a genuine
persistence requirement cannot be satisfied by the current schema."

| Requirement | Existing support | Verdict |
|---|---|---|
| Plan persistence | `agent_tasks.plan` JSONB (migration 90) | **SUFFICIENT** |
| Task records | `agent_tasks` (migration 90) | **SUFFICIENT** |
| Decision persistence | `engineering_decisions` (migration 91) | **SUFFICIENT** |
| Context documents | `engineering_context_documents` (migration 91) | **SUFFICIENT** |
| Handoff records | `agent_review_handoffs` (migration 90) | **SUFFICIENT** |
| Run/lease state | `project_runs` (migration 16) | **SUFFICIENT** |

**One honest gap.** `beginAgentTask` persists the *stage* plan as JSONB. It does
not persist the new task graph. Extending that payload is a one-line change to an
existing RPC call, but it belongs to `intelligence/store.ts`, and adding a
`tasks` key to a JSONB column that a live migration-90 RPC validates is a change
the developer should make deliberately with the migration in front of them. It is
**NOT IMPLEMENTED** and is listed in §20.

**Migrations actually applied: unknown, and deliberately not inferred from
filenames.** `AGENTS.md` states migration 86 is not applied and no Railway runtime
evidence has been observed. No database connection was made.

## 17. Security and tenant isolation

| Concern | Analysis |
|---|---|
| New attack surface | **None.** Four pure modules: no I/O, no network, no database, no environment read. |
| Cross-tenant context | Untouched. `context-store.ts` uses the caller's RLS-scoped client and checks `projects` ownership. |
| Decision read/write authorization | Untouched. Migration 91's policies are unchanged. |
| Task scoping | `AgentTask` carries `runId` and `planId`; the store binds them to the caller's project. |
| Stale worker overwrite | Unchanged. Migration 16's lease fence is the control; Layer B does not touch it. |
| User content overriding policy | `GLOBAL_INVARIANTS` + `globalContextManifest()` already subordinate project content. |
| Secrets in context | Untouched; `AgentTask.inputContext` carries references, not content. |
| Review claims require evidence | `validateHandoff` rejects a `completed` handoff with no analysis and no findings. |
| Log injection | New event fields (`planId`, `taskId`, `agentRole`, `resolution`) are validated against `^[A-Za-z0-9._:-]{1,80}$`, so no whitespace or sentence punctuation can enter a log line. |

**No existing security control was weakened.**

## 18. Cost and performance controls

| Requirement | Mechanism |
|---|---|
| Do not invoke every agent | `planWorkflow` staffs 1–5 roles by complexity and risk |
| Do not send full context | `selectContextEntries` bounds and ranks |
| Do not invoke Architect for trivial work | `architectRequired` is false below `moderate` and below `high` risk |
| Do not invoke Backend Coder with no backend work | `coderRouting.subtasks` contains only the surfaces the classifier found |
| Do not invoke Tester with no test task | `testerRequired` gate + explicit `skipReason` |
| Do not repeat successful tasks | `invoked` set refuses a duplicate `role:cycle` |
| Do not rerun the whole workflow for localized rework | Rework re-invokes only the verify stage |
| Bounded orchestration | `maxInvocations` default 10, hard max 40 |
| Bounded rework | `maxReworkCycles` 1–3, plus a no-new-evidence stop |
| No unbounded loops | Both ceilings above |
| No extra paid calls to demo orchestration | Layer B makes **zero** model calls |

**Layer B adds no model call of its own.** Every function is pure.

## 19. Test coverage added and verification status

**Added: 3 files, 62 assertions.**

### `tests/file-ownership.test.ts` (24 assertions)

Disjoint scopes share a group; literal disjoint paths stay parallel; identical
paths serialise; a containing glob serialises; nested globs serialise; disjoint
globs stay parallel; a single-segment wildcard conflicts; three mutually
conflicting tasks get three groups; pure wildcard refused; top-level `*` refused;
no-scope task refused; empty set refused; one unbounded task fails the whole plan;
the pre-launch guard passes disjoint and fails a late overlap; a task does not
conflict with itself; surface concurrency rules; determinism; schema stamp;
declaration order preserved.

### `tests/execution-plan.test.ts` (27 assertions)

Contract validation: well-formed accepted; **v2 rejected**; missing field
rejected; unknown role rejected; unknown status rejected; skipped-without-reason
rejected; reason-on-non-skipped rejected; self-dependency rejected; non-object
rejected; version stamped.

Graph: chain ordered; independent tasks share a level; **cycle refused and named**;
unknown dependency refused; duplicate id refused; ready set computed; skipped
dependency counts as satisfied.

Propagation: required dependent blocked transitively; optional dependent not
blocked; unrelated task not blocked.

Adaptive planning: chat staffs no coder; every unstaffed role has a reason;
trivial change skips the Architect; complex security-sensitive change staffs it;
full-stack splits into two surface tasks; frontend-only stays one.

Ownership partitioning: disjoint surfaces do not conflict; a task owning a path
twice is not a conflict; nested same-surface scopes stay one group; **unknown
manifest does not parallelise**; the pre-launch guard passes disjoint and
single-task groups.

Plan validation: built plan accepted; v99 rejected; task-less plan rejected.

### `tests/contradiction.test.ts` (21 assertions)

Authority ordering is total and in the documented direction; user requirement
beats a verified file; security beats convenience evidence; accepted decision
beats an unverified claim; **confidence never breaks a tie**; evidence beats no
evidence at equal authority; whitespace is not evidence; both-unsupported →
`needs_evidence`; design contradiction with evidence both sides → `needs_architect`;
non-design → `needs_human`; low severity does not block; one claim is not a
contradiction; zero claims handled; one unresolved critical blocks the set;
all-resolved does not block; rework re-raise deduped; distinct disputes kept;
schema stamped.

### Execution status

**Executed: NONE.** `AGENTS.md:29-35` prohibits agents from running `npm test`,
`tsc`, lint, build or a dev server. Every test above is **TESTS ADDED, NOT RUN**.

A syntax-only parse (`ts.transpileModule`) confirmed all new and modified files
have no syntax errors. **That is not a typecheck and is not reported as one.**

## 20. Remaining gaps and blockers

1. **`authorizeTransition` is still unwired** (Layer A carry-over). Zero callers
   outside `state-machine.ts`. The natural call sites are under concurrent
   modification. **BLOCKED.**
2. **The task graph is not persisted.** `beginAgentTask` still stores the stage
   plan only. Extending its JSONB payload is small but should be done with
   migration 90 in front of the developer. **NOT IMPLEMENTED.**
3. **No orchestration plan is executed end-to-end.** `buildExecutionPlan` and
   `launchableGroup` are pure and tested, but nothing in the request path calls
   them yet. Wiring them into `orchestrator.ts` means editing a file the
   concurrent agent is modifying. **NOT IMPLEMENTED — deliberate.**
4. **The Tester cannot execute tests.** `AGENTS.md` forbids it. The Tester role
   already handles this correctly by separating designed/executed/passed/failed
   and reporting a human-run plan. **BLOCKED by policy, correctly handled.**
5. **Migrations 90 and 91 are not applied.** Without them the review route reports
   `MIGRATION_REQUIRED` and `persisted: false`; context falls back to Layer A plus
   saved source. **NOT VERIFIED.**
6. **No live multi-agent run has been observed.** No plan has been built against a
   real project, no ownership conflict has been seen in production, and no
   contradiction has been resolved against real agent output. **NOT VERIFIED.**

## 21. Exact changed files

**Added — application (4 files, all pure)**

- `src/lib/intelligence/file-ownership.ts` (13,150 bytes) — scope parsing, overlap
  test, grouping, pre-launch guard
- `src/lib/intelligence/task-graph.ts` (17,384 bytes) — `AgentTask` v1,
  `ExecutionPlan` v1, validation, dependency resolution, failure propagation
- `src/lib/intelligence/contradiction.ts` (10,244 bytes) — authority ordering,
  evidence tie-break, blocking signal, dedupe
- `src/lib/intelligence/execution-plan.ts` (18,837 bytes) — stage plan → task
  graph → ownership groups

**Modified — application (1 file)**

- `src/lib/observability/events.ts` — five new event names
  (`orchestration.plan_created`, `orchestration.task_outcome`,
  `orchestration.ownership_conflict`, `orchestration.contradiction`,
  `orchestration.rework_requested`), nine new allowlist fields, and the new
  identifier fields added to the closed-vocabulary sanitizer branch.

**Added — tests (3 files, 62 assertions)**

- `tests/file-ownership.test.ts`
- `tests/execution-plan.test.ts`
- `tests/contradiction.test.ts`

**Added — documentation**

- `docs/roadmap/MAVLY_ADAPTIVE_MULTI_AGENT_ORCHESTRATOR_REPORT.md` (this file)

**Concurrent agent work preserved, not touched:** `src/lib/ai/agent.ts`,
`agent-models.ts`, `generation-coder.ts`, `src/lib/intelligence/coder-evidence.ts`,
`coder-routing.ts`, `model-router.ts`, `orchestrator.ts`,
`src/lib/mavly/provider-usage.ts`, `run-agent.ts`,
`src/lib/credits/generation-cost-evidence.ts`, and the four modified test files
plus `MAVLY_FRONTEND_CLAUDE_EXECUTION_INTEGRATION_REPORT.md`.

## 22. Deployment prerequisites

1. `npx tsc --noEmit` and `npm run lint` (human-run).
2. `npm test` — the three new files are provider-free, database-free and
   deterministic; they should pass without any environment.
3. Apply migration 90 before relying on `agent_tasks`; apply 91 before relying on
   `engineering_decisions` and the context layers. Both are additive.
4. Apply migration 93 (Layer A) before relying on recovery backlog counts.
5. Confirm the model catalog still lists all seven designated models:
   `grep -n "FRONTEND_CODER_MODEL_ID\|BACKEND_CODER_MODEL_ID" src/lib/ai/agent-models.ts`.
6. Confirm no fallback was introduced:
   `grep -rn "fallback" src/lib/intelligence/model-router.ts` should show only
   refusal language.

**Manual staging verification for this work:**

1. Build a plan for a chat request: expect 1 task, 0 coder tasks, 4 skipped roles.
2. Build a plan for a full-stack request with disjoint paths: expect 2 coder
   tasks, 0 ownership conflicts.
3. Build a plan for a full-stack request with no known paths: expect
   `sequential: true`.
4. Declare `**` as a coder scope: expect `ownership_refused` in the notes.
5. Feed two claims with equal authority, one with evidence: expect
   `resolved_by_evidence`.
6. Feed two critical claims with no evidence: expect `blocksDependentWork: true`.

## 23. Implementation status table

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1 | Adaptive selection, not a fixed six-agent chain | **PRESERVED** | `task-assessment.ts:163-274` |
| 2 | Every agent invoked only when applicable | **PRESERVED** | `planWorkflow` gates per role |
| 3 | Validated, versioned contracts | **PARTIALLY IMPLEMENTED** | Handoff/Intent preserved; `AgentTask` v1 + `ExecutionPlan` v1 added |
| 4 | Context isolated per task and agent | **PRESERVED** | `context-manifest.ts`, `selectContextEntries` |
| 5 | Decisions persist durably | **PRESERVED** | migration 91, `engineering_decisions` |
| 6 | Contradictions detected and resolved with evidence | **IMPLEMENTED** | `contradiction.ts` |
| 7 | Two coders never concurrently own the same files | **IMPLEMENTED** | `file-ownership.ts` + `launchableGroup` |
| 8 | Review findings trigger bounded targeted rework | **PRESERVED** | `findings.ts:243-274`, `orchestrator.ts:509-598` |
| 9 | Agent failures cannot become success | **PRESERVED** | `orchestrator.ts` verdict logic |
| 10 | `generateApp` remains the only generation engine | **PRESERVED** | no diff to `agent.ts` |
| 11 | `project_files` persistence ownership unchanged | **PRESERVED** | no diff to the write path |
| 12 | Layer A reused, not duplicated | **PARTIALLY IMPLEMENTED** | reused; `authorizeTransition` still unwired |
| 13 | Model and image policy preserved | **PRESERVED** | no diff to `model-router.ts`, `agent-models.ts`, `images/*` |
| 14 | Regression tests added | **TESTS ADDED, NOT RUN** | 3 files, 62 assertions |
| 15 | Report distinguishes implementation from verification | **DONE** | this document |

**No row is marked complete merely because documentation was written. No row is
marked `VERIFIED BY EXECUTED TEST`, because no test was executed.**

---

## Final verdict

**PARTIALLY IMPLEMENTED — DEVELOPER VALIDATION PENDING**

Layer B was mostly built before this mission started, and the parts that existed
were good: the adaptive planner genuinely does not run a fixed chain, the model
router already matches the intended allocation, and the review/rework loop already
refuses to let a confident model win.

The three things that were genuinely missing are the three the brief leans on
hardest: **file ownership**, **the task graph**, and **evidence-based
contradiction resolution**. Those are now implemented as four pure modules with 62
assertions, and they add no second engine, no second orchestrator, no lock beside
the lease fence, and no model-policy change.

Three things are honestly unfinished: `authorizeTransition` is still unwired, the
task graph is not yet persisted, and nothing in the request path calls
`buildExecutionPlan` yet. All three are blocked on files the concurrent agent is
actively editing, and all three are named above rather than papered over.

Mavly is **not** declared production-ready on the basis of this report.
