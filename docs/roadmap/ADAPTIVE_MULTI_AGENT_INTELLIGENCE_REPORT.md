# Adaptive Multi-Agent Intelligence — Implementation Report

**Date:** 2026-11-29
**Branch:** `main` at `5b266c8` (clean working tree at start)
**Verdict:** **IMPLEMENTED — DEVELOPER VALIDATION PENDING**

> This report is based on static source inspection only. No test, typecheck,
> build, migration, provider call or live run was executed, because `AGENTS.md`
> prohibits automated verification by agents. Everything below that would
> normally say "verified" says what it actually is.

---

## 1. Initial architecture findings

The repository is authoritative and it disagreed with parts of the mission
brief. Three findings shaped the whole implementation:

**(a) A Planner/chat/context foundation already existed and was already wired.**
`src/lib/intelligence/` contained `contracts.ts`, `action-router.ts`,
`intent-service.ts`, `conversation-service.ts`, `context-engine.ts`,
`languages.ts`, `prompts.ts` and `observability.ts`. `understandAndRoute` and
`respondConversationally` are called by both conversation routes, and
`planContext`/`renderContextPlan` are called by `run-agent.ts` at line 2782. So
criterion 1 was partly satisfied before this mission and needed **extension, not
duplication**.

**(b) `AGENTS.md` forbids multi-model routing.** It states in four places that
there is one approved text model (`deepseek/deepseek-v4.1-flash`), that OpenRouter
is the only provider, and that *"no model override, tier, specialist selection or
fallback exists"*. Section 12 of the brief says: *"If a required change conflicts
with an existing protected invariant, stop and document the dependency."* That is
what this implementation does — see section 5.

**(c) The real gap was orchestration, not classification.** There was no
Architect, no Reviewer, no Tester, no orchestrator, no structured handoff and no
bounded rework. `resolveModel()` was a single-model resolver with no central
capability policy and no persisted routing decision.

## 2. Existing agent integrations discovered

| What existed | Where | Real call path? |
|---|---|---|
| Intent + language classification | `intelligence/intent-service.ts` | **Yes** — 1 call per conversation turn |
| Conversational reply | `intelligence/conversation-service.ts` | **Yes** |
| Deterministic routing safety floor | `intelligence/action-router.ts` | Pure, called by intent-service |
| File ranking for generation | `intelligence/context-engine.ts` | **Yes** — `run-agent.ts` |
| 114-language catalogue | `intelligence/languages.ts` | Pure data |
| Engineering text model | `ai/provider.ts` → `ai/openrouter.ts` | Yes |
| Model entitlement check | `ai/provider-model-check.ts` | Yes, cached |
| Image model | `ai/openrouter-images.ts` | Separate, untouched |
| Per-request usage accounting | `mavly/provider-usage.ts`, migration 86 | Yes |
| Agent activity journal | `agent-activity/*`, migrations 80/89 | Producer-side, untouched |
| Specialist multi-agent orchestration | `orchestration/*` | **Retired** — historical rows only |

**What did not exist:** Architect, Reviewer, Tester, an orchestrator, a central
capability-based router, a persisting handoff contract, bounded rework, or a
routing-decision audit trail.

## 3. Actual previous model-routing behaviour

- `resolveModel(requested, task)` accepted only `deepseek/deepseek-v4.1-flash`
  and threw for anything else. It performed **no availability or entitlement
  check** — that happened later inside `openrouter.ts`.
- `conversation-service.ts` and `intent-service.ts` each called
  `resolveModel(null, "app-generation")` directly. There was no shared chat-model
  resolution, so "the chat model" was an implicit consequence of two call sites
  agreeing.
- Cost-aware selection, escalation and routing reasons did not exist.
- The only guarantee against a silent model change was the catalog check inside
  `openrouter.ts`.

## 4. Implemented agent orchestration

Eight new modules under `src/lib/intelligence/`:

| Module | Responsibility |
|---|---|
| `agent-roles.ts` | The five roles: responsibility, deliverable, authority, non-skippable, real implementation |
| `model-router.ts` | The single central routing decision + entitlement gate + audit record |
| `task-assessment.ts` | Pure complexity/risk assessment → adaptive `WorkflowPlan` |
| `findings.ts` | Finding parsing, blocking rules, bounded rework, disagreement recording |
| `handoff.ts` | The structured handoff contract, sanitization and validation |
| `context-manifest.ts` | The four context layers with hash-based freshness and project isolation |
| `review-service.ts` | Real independent Architect/Reviewer/Tester invocations |
| `orchestrator.ts` | Adaptive execution, Architect gate, bounded rework, cost aggregation |
| `store.ts` | Owner-checked persistence through migration 90's RPCs |

Plus one authenticated route:
`src/app/api/projects/[projectId]/engineering-review/route.ts` (POST runs the
adaptive review; GET reads the durable journal).

**The Coder is the existing pipeline.** `generateApp` in `src/lib/ai/agent.ts`
behind `run-agent.ts` remains the only implementation path. The orchestrator
reports `coderExecuted: false` and names that mapping rather than creating a
second implementation pipeline.

## 5. Model-routing behaviour

`model-router.ts` is now the only place a role's model is decided:

1. role → declared capability requirement;
2. filter `AI_MODEL_REGISTRY` to active engineering models satisfying **every**
   required capability;
3. rank by declared cost tier (undeclared sorts last);
4. `resolveRoleModel()` additionally verifies account entitlement through the
   existing cached provider model listing;
5. return a decision record with reason, eligible set, catalog size, availability
   and escalation state.

**The honest constraint.** The active engineering catalog has exactly one entry,
so every role resolves to `deepseek/deepseek-v4.1-flash`. `catalogSize` is `1`,
`eligibleModels` has one element, and `evaluateEscalation()` always returns
`applied: false`. This is reported truthfully and is **not** a silent fallback:
there is no branch that substitutes a model.

Adding an approved model is now a two-line change (registry entry + cost tier)
with **zero call-site edits**. That is the architectural value delivered; the
multi-model behaviour itself is blocked on a product decision, not code.

## 6. Planner-based chat integration

`conversation-service.ts` and `intent-service.ts` no longer call `resolveModel`
directly. Both call `resolveRoleModel(CHAT_ROLE)` where `CHAT_ROLE = "planner"`.
`chatModelDecision()` exists so the statement *"the chat model is the Planner
model"* is code with one implementation, not documentation that can drift.

A resolution failure is a refusal, not a substitution. `action-router.ts` gained
`modelUnavailable` so that a provider outage classifies the message as `CHAT`
with `generationAllowed: false` — closing a pre-existing hole where the
deterministic fallback would have classified any non-greeting message as
`CREATE_PROJECT` and admitted a run during an outage.

## 7. Multilingual behaviour

Unchanged in mechanism, preserved in behaviour, and now provably on the Planner
model:

- 114 distinct languages (`languages.ts`), with script/RTL/transliteration hints;
- `originalMessage` is preserved verbatim and never translated before reasoning;
- `conversationCode` (reply language) is independent of `websiteCode` (generated
  content language);
- `renderLanguageDirective()` is injected into the reply system prompt.

New coverage in `tests/adaptive-multi-agent.test.ts` asserts Hindi, Hinglish and
English all keep their language and all resolve through the Planner decision.

## 8. Persistent context architecture

`context-manifest.ts` implements four layers (global / project / task / history)
with:

- **hash-based freshness** — every entry records the SHA-256 of each file it
  summarises; a changed hash marks it `stale` and it is **withheld**, never
  presented as fact;
- **cross-project isolation** — a project entry is rejected and counted for any
  other project id; global entries are shared;
- **bounded deterministic retrieval** — task → project → global → history, by
  keyword and layer priority, capped by entry count and characters;
- **explicit subordination** — the rendered block says the current files and the
  user request outrank it and "the file wins";
- **a machine-readable manifest** of references and boundaries, never a
  duplicated codebase.

`context-engine.ts` (file ranking for generation) is unchanged and still used by
`run-agent.ts`.

## 9. Context cost improvements and measurement evidence

**No cost improvement is claimed.** The architecture exposes the inputs —
`agent_handoffs.total_tokens`, `retrievalMetrics`, stale/withheld counts,
cross-project rejections, `cost_usd`/`cost_known` — but nothing was measured,
because nothing was executed.

Two real (unmeasured) reductions are structural:

- the review route reuses the Planner handoff instead of paying for a second
  classification of the same message;
- `MAX_INVOCATIONS = 7` bounds paid calls per review request, and the
  `no_new_evidence` guard prevents a repeat call with identical evidence.

## 10. Independent review and bounded rework

- Every review invocation receives the original request, its own role
  instruction, real file evidence, and prior handoffs labelled as subordinate
  conclusions it may challenge.
- Findings require a file path; unevidenced claims are discarded and counted.
- **Blocking:** all `critical`; `high` only for `security`, `authorization`,
  `data-integrity`, `architecture`.
- **Rework** is bounded by `maxReworkCycles` (1–3, risk-scaled) **and** by an
  evidence guard: identical blocking findings with no source change stop as
  `no_new_evidence`.
- The orchestrator cannot edit source, so a needed fix is `rework_required` handed
  back — it never pretends to have applied one.
- Disagreement is recorded with each position and its cited evidence; there is no
  majority vote. No evidence → `needs_evidence`; divergence → `architect_review`.

## 11. Files changed

**New — application**

- `src/lib/intelligence/agent-roles.ts`
- `src/lib/intelligence/model-router.ts`
- `src/lib/intelligence/task-assessment.ts`
- `src/lib/intelligence/findings.ts`
- `src/lib/intelligence/handoff.ts`
- `src/lib/intelligence/context-manifest.ts`
- `src/lib/intelligence/review-service.ts`
- `src/lib/intelligence/orchestrator.ts`
- `src/lib/intelligence/store.ts`
- `src/app/api/projects/[projectId]/engineering-review/route.ts`

**Modified — application**

- `src/lib/intelligence/action-router.ts` — added `modelUnavailable` safety floor
- `src/lib/intelligence/intent-service.ts` — Planner model via the router
- `src/lib/intelligence/conversation-service.ts` — Planner model via the router

**New — database**

- `supabase/migrations/90_adaptive_multi_agent_intelligence.sql`

**New — tests**

- `tests/adaptive-multi-agent.test.ts`

**New — documentation**

- `docs/roadmap/ADAPTIVE_MULTI_AGENT_INTELLIGENCE_REPORT.md` (this file)
- `docs/architecture/ADAPTIVE_MULTI_AGENT_ARCHITECTURE.md`
- `docs/architecture/MAVLY_CONTEXT_ENGINEERING.md`
- `docs/architecture/MAVLY_MODEL_ROUTING_POLICY.md`
- `docs/architecture/MAVLY_AGENT_HANDOFF_CONTRACT.md`

**Untouched, deliberately:** `run-agent.ts`, `ai/agent.ts`, `generation/worker.ts`,
all lease/fencing RPCs, snapshots, verification, runtime sandbox, credits,
hosting, secrets, payment gateway.

## 12. Database changes and unapplied migrations

One additive migration, **not applied**:

`90_adaptive_multi_agent_intelligence.sql`

- `agent_tasks`, `agent_handoffs`, `agent_routing_decisions`;
- RLS: owner **SELECT only**, predicate requires both `user_id = auth.uid()` and
  an owned `public.projects` row;
- four SECURITY DEFINER, owner-checked RPCs: `begin_agent_task`,
  `record_agent_handoff`, `record_agent_routing_decision`, `complete_agent_task`;
- `agent_handoffs` constrains `cost_known` ↔ `cost_usd` so unknown cost cannot be
  stored as zero;
- `complete_agent_task` is once-only: a replay of a terminal task is a no-op.

No existing table, column, policy, grant or RPC is altered. No service-role
requirement was added.

**Until it is applied**, the engineering-review route still runs but reports
`persisted: false` with `persistenceCode: "MIGRATION_REQUIRED"`, and GET returns
`503 MIGRATION_REQUIRED`. No task or handoff is fabricated.

## 13. Tests added and tests actually executed

**Added:** `tests/adaptive-multi-agent.test.ts` — 40 assertions across nine
groups: role registration, central routing and chat resolution, adaptive workflow
selection, greeting/outage safety floors, multilingual continuity, findings and
bounded rework, disagreement resolution, handoff sanitization/validation, and
context freshness/isolation/budget.

**Executed: NONE.** `AGENTS.md` prohibits agents from running `npm test`. Every
test above is **TESTS ADDED, NOT RUN**. The file makes no provider call, opens no
database connection and starts no server; a future run proves policy only.

## 14. AGENTS.md restrictions observed

| Restriction | Status |
|---|---|
| No `npm test` / lint / `tsc` / build / dev server | Obeyed — none run |
| No SQL execution or migration application | Obeyed |
| No commit, push or deploy | Obeyed |
| No new model provider | Obeyed — OpenRouter only |
| No new model / tier / fallback | Obeyed — routing policy is capability-based over the one approved catalog |
| Do not modify generation pipeline / worker / credits / RLS | Obeyed — none touched |
| Do not reconnect a hosted builder backend | Obeyed |
| No secret in any client surface | Obeyed — router reads no `process.env`; handoffs redact |

## 15. Regressions or risks identified

1. **Behaviour change in the outage path (intentional, safer).** When the
   understanding model cannot be resolved, a message now classifies as `CHAT`
   with `generationAllowed: false` instead of falling through to `CREATE_PROJECT`.
   This removes a generation-admission path during a provider outage, but it *is*
   a behaviour change and should be reviewed deliberately.
2. **One extra cached gate before classification.** `resolveRoleModel` calls
   `cachedOpenRouterModelAccess()`. It is cached per credential fingerprint for
   60 s and shares in-flight requests, so the cost is normally zero; on a cold
   cache it is one non-billable listing call per conversation turn.
3. **Timeout interaction.** The existing `understandAndRoute` call plus the new
   gate both run inside the conversation route's budget; the route already allows
   120 s.
4. **`catalogSize === 1` makes cost ranking and escalation inert.** Correct, but
   it cannot differentiate until a second approved model exists.
5. **`evaluateEscalation` has an unreachable branch** (`no_declared_cost_tier`)
   today. Documented rather than removed.

## 16. Remaining blockers

- **Migration 90 unapplied.** Handoff persistence and the GET journal are
  unavailable until an operator applies it.
- **Multi-model routing is blocked on product approval**, not on code. `AGENTS.md`
  forbids a second model/tier; implementing one would require explicit approval
  plus its own migration (68/86 constraints) and security review.
- **No live multi-agent run.** No provider call, no review, no rework cycle, no
  RLS/ownership write has been exercised.
- **Rework cannot change source by design.** An automatic implement→review→fix
  loop would need the Coder to be invoked inside the orchestrator, which is
  exactly the "second generation pipeline" the brief and `AGENTS.md` forbid.

## 17. Exact staging validation plan (human-run)

1. `npx tsc --noEmit` and `npm run lint`.
2. `npm test` — expect the new file to pass; it is provider-free.
3. Apply migration 90 to staging. Confirm:
   ```sql
   select to_regclass('public.agent_review_tasks'),
          to_regclass('public.agent_review_handoffs'),
          to_regclass('public.agent_review_routing_decisions');
   ```
   All three must be non-null. Do **not** check `public.agent_tasks`: that table
   already exists from migration 29 and would report non-null even if migration
   90 had never been applied.
4. As a signed-in owner, `POST /api/projects/{ownedProjectId}/engineering-review`
   with `{"objective":"Review the current source for security problems"}`
   and confirm `persisted: true`, a real `taskId`, and a `verdict`.
5. As a different signed-in user, call the same project id — expect the existing
   non-enumerating 403 from `checkProjectAccess`.
6. `GET /api/projects/{ownedProjectId}/engineering-review` — expect the task list.
7. Cross-check cost: `cost.knownUsd` must be `0` only when every handoff reported
   `costKnown: true`; `unknownInvocations` must be non-zero when a provider
   omitted cost.
8. Send a Hindi chat message and confirm the reply language matches and no
   generation run row was created.
9. Temporarily unset `OPENROUTER_API_KEY` on staging and confirm a normal chat
   message returns an unavailable reply and **no** `project_runs` row.
10. Confirm generation is unchanged: run one normal generation and diff
    `project_runs` stage progression against a pre-change baseline.

## 18. Confirmation that existing generation foundations were preserved

`git diff --stat` at the end of this work shows **no modification** to:

- `src/lib/mavly/run-agent.ts`
- `src/lib/ai/agent.ts`
- `src/lib/generation/*`
- `src/lib/sandbox/*`, `src/lib/runtime-sandbox/*`, `src/lib/android/*`
- `src/lib/credits/*`, `src/lib/hosting/*`, `src/lib/managed-backend/*`
- `supabase/migrations/16`, `31`, `36`, `71`, `72`, `86`

The only modifications outside new files are three small edits inside
`src/lib/intelligence/`, all of which replace a direct `resolveModel()` call with
the central router, plus one additive safety branch in `action-router.ts`.

---

## 19. Acceptance criteria

| # | Criterion | Status |
|---|---|---|
| 1 | Five roles implemented or correctly mapped | **IMPLEMENTED, STATICALLY REVIEWED** |
| 2 | Adaptive orchestration, not a rigid five-step chain | **IMPLEMENTED, STATICALLY REVIEWED** |
| 3 | Agents reason independently within their responsibility | **IMPLEMENTED, STATICALLY REVIEWED** |
| 4 | Structured handoffs are persisted | **TESTS ADDED, NOT RUN** (migration 90 unapplied) |
| 5 | Reviewer performs an independent assessment | **IMPLEMENTED, STATICALLY REVIEWED** |
| 6 | Rework is bounded | **TESTS ADDED, NOT RUN** |
| 7 | Dynamic model routing is centralized | **TESTS ADDED, NOT RUN** |
| 8 | Routing checks availability and entitlement | **IMPLEMENTED, STATICALLY REVIEWED** |
| 9 | Mavly chat uses the Planner model by default | **TESTS ADDED, NOT RUN** |
| 10 | Chat works across languages without needless translation | **TESTS ADDED, NOT RUN** |
| 11 | Normal chat does not invoke the full coding workflow | **TESTS ADDED, NOT RUN** |
| 12 | Persistent engineering context exists | **IMPLEMENTED, STATICALLY REVIEWED** |
| 13 | Task-specific retrieval avoids whole-codebase reads | **TESTS ADDED, NOT RUN** |
| 14 | Context freshness and invalidation handled | **TESTS ADDED, NOT RUN** |
| 15 | Cross-project context isolation preserved | **TESTS ADDED, NOT RUN** |
| 16 | Token and cost usage observable | **IMPLEMENTED, STATICALLY REVIEWED** |
| 17 | Decisions and handoffs auditable | **IMPLEMENTED, STATICALLY REVIEWED** (migration unapplied) |
| 18 | Existing generation/worker/cancel/snapshot/runtime intact | **STATICALLY REVIEWED** (no diff on those files) |
| 19 | Regression tests added | **TESTS ADDED, NOT RUN** |
| 20 | No unauthorized DB/secret/GitHub/deploy operation | **CONFIRMED** — none performed |

**No criterion is marked complete merely because documentation was created.**
No criterion is marked `VERIFIED BY EXECUTED TEST`, because no test was executed.

---

## Final verdict

**IMPLEMENTED — DEVELOPER VALIDATION PENDING**

The orchestration, independence, handoff, context and routing architecture is
written and statically reviewed. It is not verified, migration 90 is not applied,
and the mission's multi-model routing requirement cannot be satisfied without a
product decision that `AGENTS.md` currently forbids. Mavly is **not** declared
production-ready on the basis of this report.
