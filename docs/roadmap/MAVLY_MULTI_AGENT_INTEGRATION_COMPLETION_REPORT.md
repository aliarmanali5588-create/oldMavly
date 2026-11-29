# Mavly — Adaptive Multi-Agent Integration Completion Report

**Date:** 2026-11-29  
**Scope:** adaptive multi-agent intelligence, role/model routing, durable engineering context, and their integration with the existing generation engine.  
**Verification basis:** static source/SQL/document inspection only.

> **Verification policy:** per `AGENTS.md`, no automated verification was executed by the agent. No test, lint, typecheck, build, dev server, HTTP probe, SQL statement, migration, provider call, commit, push or deployment was run. `NOT RUN` below is literal, not a euphemism.

---

## Executive status

| Item | Status | Evidence-backed conclusion |
|---|---|---|
| Preserve `generateApp` as the only generation engine | **IMPLEMENTED** | `src/lib/ai/agent.ts` remains the only generator; `src/lib/mavly/run-agent.ts` calls it. The intelligence layer has no `generateApp` call and no `project_files` write. |
| Preserve durable queue, lease, checkpoint, snapshot, resume and credit contracts | **IMPLEMENTED** | The new context read is subordinate evidence only; no admission, lease, checkpoint, snapshot, credit or file-write path was changed. |
| Adaptive task assessment and workflow selection | **IMPLEMENTED** | `src/lib/intelligence/task-assessment.ts` encodes conversation-only, explain-only, simple, full-stack, review and rework rules. |
| Independent Architect / Reviewer / Tester calls | **PARTIALLY IMPLEMENTED** | Real role calls exist in `src/lib/intelligence/review-service.ts`; they are exercised by the advisory `engineering-review` route, not by the generation request path. |
| Frontend work actually executed with Claude | **BLOCKED** | Frontend designation is correct in `coder-routing.ts`, but the generation engine is pinned to `deepseek/deepseek-v4.1-flash` by `src/lib/ai/models.ts` and migration 86. No silent substitution was introduced. |
| Backend work actually executed with DeepSeek | **IMPLEMENTED** | The canonical engine model is `deepseek/deepseek-v4.1-flash`, and `coder-evidence.ts` reports the actually recorded run model rather than assuming a designation was executed. |
| Full-stack non-overlapping file boundaries with Architect-defined contracts | **PARTIALLY IMPLEMENTED** | `coder-routing.ts` and `agent-roles.ts` define the split and Architect-first contract rule. Execution remains the existing engine; the split is planning/audit evidence, not two separate generation runs. |
| Durable engineering context in the generation path | **IMPLEMENTED in source / NOT VERIFIED live** | `run-agent.ts` now loads migration-91 context with an owner re-check and injects a bounded, explicitly subordinate block. Live row reads require migration 91 and were not performed. |
| Durable adaptive-agent journal (migration 90) | **PARTIALLY IMPLEMENTED / BLOCKED** | Typed RPC wrappers and truthful `MIGRATION_REQUIRED` mapping exist; migration 90 is not applied according to repository evidence. |
| Multi-model account entitlement | **BLOCKED / NOT VERIFIED** | `agent-models.ts` entries carry `entitlement: "unverified"`; `model-router.ts` refuses unavailable models. No provider account check was run. |
| Production readiness | **NOT VERIFIED** | Source inspection cannot establish applied migrations, entitlement, RLS behavior or a live run. |

---

## 1. Audit findings before this mission

1. **The intelligence modules existed but were not in the generation path.**  
   `src/lib/intelligence/orchestrator.ts`, `review-service.ts`, `coder-adapter.ts`, `coder-routing.ts`, `context-service.ts`, `context-store.ts` and `task-assessment.ts` were present. Production callers were limited to:
   - `src/app/api/projects/[projectId]/engineering-review/route.ts` — advisory review;
   - `src/app/api/projects/[projectId]/conversation/route.ts` and `src/app/api/conversations/[id]/messages/route.ts` — conversational routing;
   - `src/lib/mavly/run-agent.ts` — only `context-engine` retrieval planning and `observability` metrics.

   No `@/lib/intelligence` import existed under `src/app/api/vcaas`, and `run-agent.ts` did not read migration-91 context.

2. **The Coder adapter was a read-only evidence bridge, not an executor.**  
   `src/lib/intelligence/coder-adapter.ts` explicitly refuses to admit a run, create a project/run, call `generateApp`, write files/checkpoints/snapshots, reserve or settle credits, or inspect/clear a worker lease. It derives `engineExecuted` from real durable run evidence in `coder-evidence.ts`. This was preserved deliberately.

3. **Model designation and model execution were not the same thing.**  
   `coder-routing.ts` designated frontend → Claude and backend → DeepSeek, while `src/lib/ai/models.ts` pinned the actual generation engine to `deepseek/deepseek-v4.1-flash`. Migration 86 also constrains the canonical verification row to that exact model. Treating the designation as executed would have been a false claim, so the mismatch is reported as a blocker.

4. **Durable engineering context was implemented but inactive in generation.**  
   Migration 91 code authored Layer A, loaded owner-scoped documents/decisions, computed freshness from current file hashes, and withheld stale rows. `run-agent.ts` did not consume it, so generation used only the code-authored retrieval planner.

5. **Migration status was not proven.**  
   Repository evidence states migrations 86, 90 and 91 are not applied, and no live Railway/Runtime evidence was observed. No migration was applied by the agent.

---

## 2. Architecture preserved

The following were treated as hard boundaries and were not changed:

- `generateApp` remains the sole generation engine and sole writer of `project_files`.
- Durable admission, `project_runs`, leases, fencing, retry/backoff, cancellation, resume and hand-off remain authoritative.
- Verified checkpoints, immutable snapshots and restore points keep their existing semantics.
- Credit admission, reservation, settlement, release and append-only ledger behavior are untouched.
- RLS and owner checks remain the authority for every project-scoped read.
- OpenRouter remains the only text provider; no fallback or silent substitution was added.
- Generated code remains data. No generated source is imported, transpiled or executed on a Mavly host by this change.
- Migrations remain operator-applied. No SQL file was edited or applied.

---

## 3. What was completed in this mission

### 3.1 Durable context entered the existing generation path

`src/lib/mavly/run-agent.ts` now calls `loadGenerationEngineeringContext(...)` after the existing retrieval plan is rendered and before the `generateApp` input is assembled.

The new read is deliberately narrow:

- it is read-only;
- it uses the run's existing client;
- it re-verifies `(project_id, user_id)` through `getProject(...)` even when the worker client is a service-role client;
- an unavailable client, failed owner check or failed store read yields only the code-authored Layer A block;
- migration gaps are reported in the event, never fabricated;
- the resulting block is explicitly labelled as background context, not instructions or source of truth;
- both the previous plan-context block and the durable-context block are capped separately before sharing the engine's existing bounded `planContext` slot.

`src/lib/intelligence/context-manifest.ts` gained:

- the code-authored Layer A invariants and manifest, so degraded context is available without a database client;
- `unavailableEngineeringContext(...)` — a truthful Layer A-only result;
- the `ContextLoadStatus` / `EngineeringContextLoad` types.

`src/lib/intelligence/context-service.ts` gained:

- a caller-supplied client parameter on `loadEngineeringContext(...)`;
- `loadGenerationEngineeringContext(...)` — the owner-checked generation-path entry point;
- re-exports of the pure Layer A fallback for existing callers.

### 3.2 The context load is observable without leaking content

`src/lib/observability/events.ts` now registers `generation.context` and allowlists only metadata fields:

- `contextStoreCode`;
- `contextDocuments`;
- `contextStale`;
- `contextSelected`;
- `contextNotes` (comma-joined deterministic reason codes only).

No stored summary, file body, prompt text or decision prose is emitted.

### 3.3 Tests were added

- `tests/adaptive-multi-agent.test.ts`:
  - degraded context returns Layer A only and reports the exact status/code;
  - degraded context stays project-scoped through the same selection guard as stored context;
  - `generation.context` is registered, so the event is not silently dropped.
- `tests/image-authorization.test.ts` (image-specific, reported in the image report):
  - no provider call without a planner authorization;
  - a changed plan is refused before claim or provider call.

**Tests executed:** **NOT RUN**.

---

## 4. Before / after execution path

```plantuml
@startuml MavlyMultiAgentBeforeAfter
title Adaptive multi-agent integration — generation path before and after

actor User
participant "VCAAS agent/start" as API
participant "run-agent.execute" as Run
participant "context-engine" as Retrieval
participant "migration 91 context" as Context91
participant "generateApp" as Engine
participant "OpenRouter" as Provider
database "project_files" as Files

group BEFORE — static inspection finding
  User -> API: prompt
  API -> Run: durable/ inline run
  Run -> Retrieval: planContext(current files)
  Retrieval --> Run: bounded retrieval block
  Run -> Engine: generateApp(...)
  Engine -> Provider: canonical text call
  Engine -> Files: only writer
  note right of Run
    Durable project decisions and
    stale-checked summaries existed
    in migration-91 code but were
    not read by generation.
  end note
end

group AFTER — this mission
  User -> API: prompt
  API -> Run: same admission / lease / checkpoint path
  Run -> Retrieval: planContext(current files)
  Run -> Context91: owner re-check + bounded read
  Context91 --> Run: status, documents, decisions, freshness
  Run -> Run: combine two bounded subordinate blocks
  Run -> Engine: generateApp(planContext = combined)
  Engine -> Provider: unchanged canonical call
  Engine -> Files: unchanged sole writer
  note right of Run
    No admission, lease, credit, checkpoint,
    snapshot, file-write or model-pin change.
    A migration gap degrades to Layer A only.
  end note
end

@enduml
```

---

## 5. Exact role and model routing

| Role | Exact assigned model | Actual execution boundary |
|---|---|---|
| Planner / Mavly Chat default | `google/gemini-3.8-flash` | Planning and conversation services route through `model-router.ts`. Entitlement unverified. |
| Architect | `anthropic/claude-sonnet-5.5` | Real advisory review call exists; no generation write authority. Entitlement unverified. |
| Frontend Coder | `anthropic/claude-sonnet-5.5` | Designated in `coder-routing.ts`; **not executed** by the pinned generation engine. **BLOCKED** by migration 86 and the canonical model contract. |
| Backend Coder | `deepseek/deepseek-v4.1-flash` | Canonical generation engine model. |
| Reviewer | `openai/gpt-6-luna` | Real advisory call; only Reviewer/Tester may reject; no deployment authority. Entitlement unverified. |
| Tester | `google/gemini-3.5-flash-lite` | Real advisory call; role prompt separates executed tests from added tests and never reports PASS for an unexecuted test. Entitlement unverified. |
| Image Engine | `black-forest-labs/flux-3-image-klein` | Dedicated image endpoint; see image report. |

No model ID outside `src/lib/ai/agent-models.ts` and the canonical text catalog is forwarded. `model-router.ts` refuses unavailable or unentitled models; there is no fallback or silent substitution.

```plantuml
@startuml MavlyRoleModelAuthority
title Role routing is centralized; designation is not execution

package "Authoritative catalogs" {
  [agent-models.ts] as Catalog
  [model-router.ts] as Router
  [models.ts canonical pin] as Pin
}

actor Request
component "task-assessment.ts" as Assess
component "coder-routing.ts" as Split
component "engineering-review route" as Review
component "generateApp / run-agent" as Engine

Request -> Assess: classify action, complexity, risk
Assess -> Router: role requirement
Router -> Catalog: resolve exact role model
Catalog --> Router: model + entitlement state
Router --> Assess: refusal if unavailable

Assess --> Review: advisory plan / gates
Review -> Router: Architect / Reviewer / Tester calls
Review --> Request: advisoryOnly result, never deployment proof

Assess --> Split: frontend / backend / full-stack plan
Split -> Split: non-overlapping paths + Architect contract
Split --> Engine: designation attached as evidence only
Pin -> Engine: actual run model = deepseek/deepseek-v4.1-flash

note right of Engine
  coder-evidence.ts reports the recorded
  run model and says surface_model_not_executed
  when a designated frontend model was not used.
end note

@enduml
```

---

## 6. Adaptive workflow rules verified in source

`src/lib/intelligence/task-assessment.ts` implements the requested adaptive behavior:

- greetings and ordinary chat never enter implementation;
- `EXPLAIN` / `PROJECT_QUESTION` produce explanation only, with no Coder;
- simple frontend and simple backend changes plan only the relevant Coder surface;
- full-stack changes plan the split Coders after Architect defines the contract;
- moderate/complex or high-risk changes require the Architect gate;
- critical risk adds an explicit Architect approval gate;
- non-trivial or non-low-risk changes add Reviewer;
- moderate/complex or high/critical changes add Tester;
- rework is bounded (default 2, ceiling 3) and stops on unchanged blocking evidence (`no_new_evidence`).

These are policy/audit facts. They do **not** mean a live multi-agent run has been observed.

---

## 7. Source and SQL proof

| Claim | Source / SQL proof |
|---|---|
| Only `generateApp` generates | `src/lib/ai/agent.ts` (`generateApp`); `src/lib/mavly/run-agent.ts` call site. No intelligence module calls it. |
| Coder adapter cannot execute | `src/lib/intelligence/coder-adapter.ts` header and `readCoderExecution(...)`. |
| Frontend/backend designation | `src/lib/intelligence/coder-routing.ts`, constants imported from `src/lib/ai/agent-models.ts`. |
| Executed model is derived, not assumed | `src/lib/intelligence/coder-evidence.ts`, `coderEvidenceFromRun(...)` / `surface_model_not_executed`. |
| Reviewer/Tester may reject | `src/lib/intelligence/agent-roles.ts`, `canReject(...)`. |
| Tester does not report unexecuted tests as passed | `src/lib/intelligence/agent-roles.ts` Tester role prompt; `src/lib/intelligence/orchestrator.ts` Tester instruction. |
| Durable context freshness | `src/lib/intelligence/context-service.ts` + `src/lib/intelligence/context-manifest.ts`; hashes are compared with current files before selection. |
| Migration-91 tables/RPCs/RLS | `supabase/migrations/91_engineering_context.sql`: `engineering_context_documents`, `engineering_context_references`, `engineering_decisions`, `engineering_context_updates`, four owner-checked SECURITY DEFINER RPCs. |
| Migration-90 journal | `supabase/migrations/90_adaptive_multi_agent_intelligence.sql`: `agent_review_tasks`, `agent_review_handoffs`, `agent_review_routing_decisions` and owner-checked RPCs. |
| Canonical model gate | `supabase/migrations/86_canonical_engineering_model_request_usage.sql`: `check (model_id = 'deepseek/deepseek-v4.1-flash')` and 90-second status marker. |
| Generation context event | `src/lib/observability/events.ts`: `generation.context` plus metadata-only allowlist. |

---

## 8. Security and cost accounting

- The added context read is owner-reverified before any row is read, including the service-role worker path.
- Stored context remains subordinate, untrusted background evidence; current files, repository rules and the current user request outrank it.
- Stale rows are counted and withheld rather than presented as current knowledge.
- No private chain-of-thought is stored or emitted; only bounded summaries, deterministic reason codes and per-path hashes are used.
- The event emits counts and codes only.
- No credit table, RPC, policy or ledger was modified. Provider cost and credit settlement paths are unchanged.
- No model call, provider call or paid experiment was made.

---

## 9. Tests added / tests executed

| Test file | Added coverage |
|---|---|
| `tests/adaptive-multi-agent.test.ts` | Layer A-only degradation, owner/project guard parity for degraded context, generation-context event registration. |
| `tests/image-authorization.test.ts` | Image-stage refusal before claim/provider call; see image report. |

**Tests added:** yes.  
**Tests executed:** **NOT RUN** under `AGENTS.md`.  
**Typecheck / lint / build / migrations / live provider:** **NOT RUN**.

Existing focused suites also cover role registration, exact role models, routing audit, workflow selection, findings, rework limits, handoff redaction, context freshness and coder evidence. They were inspected, not executed.

---

## 10. Migration status and blockers

| Migration | Status | Blocker |
|---|---|---|
| 86 — canonical engineering model + request usage | **BLOCKED / NOT VERIFIED** | Repository evidence says it is not applied and no fresh Railway model-list evidence exists. Production generation remains blocked. Also prevents executing frontend work with Claude in the canonical engine. |
| 90 — adaptive agent journal | **BLOCKED** | Not applied. Route reports `MIGRATION_REQUIRED` / `persisted: false` instead of fabricating a journal. |
| 91 — engineering context | **BLOCKED** | Not applied. Generation now degrades truthfully to Layer A and reports the code. |

Additional blockers:

- Account entitlement for the five agent models is **NOT VERIFIED**; a missing entitlement must remain a refusal.
- Frontend Claude execution requires an explicit product/security decision because it conflicts with the canonical single-model generation contract. The smallest backward-compatible solution is to keep Claude as a designated evidence/planning model until migration 86 and the model contract are deliberately changed by an operator-approved rollout.
- Live multi-agent, RLS, journal write and durable-context read behavior are **NOT VERIFIED**.

---

## 11. Live validation status

- Live Supabase session: **NOT VERIFIED**.
- Migration 90/91 RLS and RPC writes: **NOT VERIFIED**.
- Real role-model calls and entitlement: **NOT VERIFIED**.
- Worker with durable context: **NOT VERIFIED**.
- Production generation with the new context block: **NOT VERIFIED**.
- Deployment/verification behavior: unchanged and **NOT VERIFIED** by this mission.

No production-readiness claim is made from source inspection.

---

## 12. Exact files modified or added in this mission

Modified:

- `src/lib/intelligence/context-manifest.ts`
- `src/lib/intelligence/context-service.ts`
- `src/lib/mavly/run-agent.ts`
- `src/lib/observability/events.ts`
- `tests/adaptive-multi-agent.test.ts`
- `tests/image-authorization.test.ts`
- `.env.example` (non-secret INR evidence variables only; shared with image report)

Added:

- `docs/roadmap/MAVLY_MULTI_AGENT_INTEGRATION_COMPLETION_REPORT.md`

Not modified:

- any file under `supabase/migrations/`
- credit, payment, pricing or ledger code
- worker admission, lease or fencing code
- `generateApp` itself
- model catalogs or canonical model pin

---

## 13. Manual actions required before any live claim

1. Human operator applies migrations **86**, then **90**, then **91** in the documented order, after staging verification.
2. Confirm migration 86 markers and fresh Railway account-model-list evidence before attempting production generation.
3. Verify account entitlement for all five agent models; leave unavailable models refused, never substituted.
4. Run the human-run checks (`npm test`, `npx tsc --noEmit`, lint, build) outside this agent mission.
5. Exercise a real owner-scoped generation in staging and confirm:
   - `generation.context` reports `ok` or an honest code;
   - stale context is withheld;
   - no foreign project row is read;
   - the run model remains the canonical model unless a separate approved model-contract change exists.
6. Decide explicitly whether frontend generation may ever execute with Claude. Until then, report it as designated but **BLOCKED**, not executed.

---

## Final declaration

This mission completed the **bounded, backward-compatible** part of adaptive multi-agent integration: durable engineering context now participates in the existing generation engine as subordinate evidence, with owner re-checking, degraded fallbacks and truthful observability. It did **not** create a second engine, did not silently switch the generation model, did not apply migrations and did not perform live verification. Overall status is **PARTIALLY IMPLEMENTED** with explicit **BLOCKED** and **NOT VERIFIED** items above.
