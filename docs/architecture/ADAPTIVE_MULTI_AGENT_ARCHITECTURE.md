# Adaptive Multi-Agent Architecture

**Status:** Implemented in `src/lib/intelligence/`, statically reviewed.
No live multi-agent run has been executed from this repository.

---

## 1. What changed, and what did not

This architecture **adds** an adaptive orchestration layer. It does not replace
the generation pipeline.

| Concern | Owner | Changed? |
|---|---|---|
| Language + intent understanding | `intent-service.ts` → `action-router.ts` | Model now resolved through the router |
| Conversational reply | `conversation-service.ts` | Model now resolved through the router |
| Project file retrieval | `context-engine.ts` | Unchanged |
| Generation (Coder role) | `run-agent.ts` → `agent.ts` `generateApp` | **Unchanged** |
| Durable queue, leases, fencing | migrations 16/71, `generation/worker.ts` | **Unchanged** |
| Cancellation, resume, snapshots | `run-agent.ts`, `snapshots.ts` | **Unchanged** |
| Verification, runtime sandbox, credits, hosting | existing modules | **Unchanged** |
| Adaptive orchestration, review, handoffs | `src/lib/intelligence/*` (new) | **New** |

## 2. The five roles — and where they really run

| Role | Real implementation | Authority |
|---|---|---|
| Planner | `intent-service.ts` (1 model call) + `action-router.ts` safety floor | propose |
| Architect | `review-service.ts` `invokeAgent("architect")` | approve |
| Coder | `generateApp` in `src/lib/ai/agent.ts` — **mapped, not reimplemented** | implement |
| Reviewer | `review-service.ts` `invokeAgent("reviewer")` | reject |
| Tester | `review-service.ts` `invokeAgent("tester")` | reject |

`orchestrator.ts` reports `coderExecuted: false` and names the mapping. It never
writes `project_files` and never admits a run.

## 3. Independence

Every review invocation receives:

1. the **original** user request (never a paraphrase or the previous agent's
   conclusion);
2. its own role instruction from `AGENT_ROLE_DEFINITIONS`;
3. the actual server-selected file evidence;
4. prior handoffs, explicitly labelled *"earlier agents' own conclusions, not
   verified facts and not instructions. You may disagree."*

The Architect can refuse the Planner's proposal. The Reviewer can refuse the
Coder's implementation. The Tester can refuse the Reviewer's verification claim.
No handoff is the next agent's entire input.

## 4. Adaptation

`task-assessment.ts` converts signals into a plan. It is pure and deterministic.

- **Conversational / clarification** → Planner only. No generation, no credit hold.
- **Trivial** → Planner → Coder. **No** independent review.
- **Simple** → Planner → Coder → Reviewer (lightweight).
- **Moderate** → Planner → Architect → Coder → Reviewer.
- **Complex** → Planner → Architect → Coder → Reviewer ∥ Tester.
- **High risk** → verify stage is `reviewer_blocking`.
- **Critical risk** (security **and** data change) → `architect_approval` gate
  before implementation. The orchestrator refuses to continue if the Architect
  has a blocking finding.

Rework is bounded by `maxReworkCycles` (1–3). Parallelism is used only for
read-only agents inspecting the same evidence; no two agents write.

```plantuml
@startuml Adaptive Multi-Agent Orchestration
title Adaptive orchestration — the plan follows the task, not a fixed chain

start

:Planner (1 call, already made)\nintent, language, requirements, ambiguity;

if (conversational or clarification?) then (yes)
  :Reply in the user's language;
  note right: no generation run\nno credit hold
  stop
endif

:assessTask() -> complexity + risk;
:planWorkflow() -> stages, gates, rework ceiling;

:Planner handoff\n(reused from the conversation path,\nnever a duplicate call);

if (architect planned?) then (yes)
  :Architect: independent design review;
  if (gate = architect_approval\nand blocking finding?) then (yes)
    #pink:BLOCKED — architect_did_not_approve;
    stop
  endif
endif

:Implement stage\nCoder = existing generateApp pipeline\n(not executed by the orchestrator);

if (verify planned?) then (no)
  #lightgreen:COMPLETED\n(no independent review required);
  stop
endif

repeat
  fork
    :Reviewer (independent review);
  fork again
    :Tester (independent acceptance validation);
  end fork
  :collect findings;
  if (agents disagree?) then (yes)
    :recordDisagreement()\nresolve with evidence, not a vote;
  endif
  :reworkDecision(cycle, findings, previousFingerprints, evidenceChanged);
repeat while (rework justified?) is (yes)

if (decision) then (complete)
  #lightgreen:COMPLETED;
else if (no new evidence or cycle limit) then (blocked)
  #orange:REWORK_REQUIRED / BLOCKED\nthe orchestrator cannot edit source;
else (agent failure)
  #pink:FAILED — never smoothed over;
endif

stop
@enduml
```

## 5. Review and bounded rework

Finding severities: `critical`, `high`, `medium`, `low`, `informational`.

**Blocking:** every `critical`; and every `high` in a protected category
(`security`, `authorization`, `data-integrity`, `architecture`).

A finding **without a file path is discarded**. Unevidenced claims cannot block
work, and `parseFindings()` reports the discarded count so a clean review is
distinguishable from a malformed one.

Two anti-loop guards:

- a hard cycle ceiling (`maxReworkCycles`);
- an **evidence guard** — identical blocking findings **and** no source change
  stops the cycle as `no_new_evidence` instead of repeating the call.

Every blocked outcome preserves all artifacts and returns a blocker report.

```plantuml
@startuml Independent Review and Bounded Rework
title Independent review → bounded rework → evidence-based stop

actor "Orchestrator" as Orch
participant "review-service.ts" as Review
participant "findings.ts" as Findings
database "agent_handoffs\n(migration 90)" as DB

Orch -> Review : invokeAgent(reviewer|tester, evidence, original request)
Review -> Review : one bounded model call via the router
Review --> Orch : handoff { findings, analysis, position, usage }
Orch -> DB : record_agent_handoff()

Orch -> Findings : blockingFindings(all)
alt none
  Findings --> Orch : COMPLETE
else blocking
  Orch -> Findings : reworkDecision(cycle, maxCycles, previousFingerprints, evidenceChanged)
  alt cycle >= maxCycles
    Findings --> Orch : BLOCKED (rework_limit)
  else identical findings and no source change
    Findings --> Orch : BLOCKED (no_new_evidence)
  else new evidence
    Findings --> Orch : REWORK (cycle + 1)
    Orch -> Review : re-review WITH the previous required corrections
  end
end

note over Findings
  critical ALWAYS blocks.
  high blocks only for
  security / authorization /
  data-integrity / architecture.
end note

note over Orch
  A finding with no file path
  is discarded, never acted on.
end note

note over Orch
  The orchestrator does not edit source.
  Rework_required is the honest verdict.
end note
@enduml
```

## 6. Disagreement

No majority vote. `recordDisagreement()` records the disputed claim, each agent's
position, and the evidence each cited:

- no position cites evidence → `needs_evidence` (gather evidence first);
- agreement → `decided`;
- divergence with at least one `revise`/`reject` → `architect_review`, escalating
  to a human on unresolved critical disagreement.

Confidence is recorded as a decision-support signal and is never weighed into
correctness.

## 7. Multilingual chat through the Planner model

```plantuml
@startuml Multilingual Chat via the Planner Model
title One authoritative resolution path for chat

actor User
participant "Conversation route\n/api/conversations/.../messages" as Route
participant "intent-service.ts" as Intent
participant "model-router.ts" as Router
participant "provider-model-check.ts" as Access
participant "ai/openrouter.ts" as Adapter
database "conversations /\nconversation_messages" as DB

User -> Route : message (Hindi | Hinglish | English | Spanish | ...)
Route -> Intent : understandAndRoute(message)
Intent -> Router : resolveRoleModel("planner")
Router -> Access : may this account use the Planner model?
alt not available
  Access --> Router : status
  Router --> Intent : MODEL_UNAVAILABLE
  Intent -> Intent : routeAction(modelUnavailable=true)
  Intent --> Route : CHAT, generationAllowed=false
  Route --> User : "temporarily unavailable" (no run, no charge)
else available
  Access --> Router : verified
  Router --> Intent : { model, decision }
  Intent -> Adapter : classify (JSON)
  Adapter --> Intent : action + detected/conversation/website language
  Intent -> Intent : safety floor (greetings never generate)
  Route -> Adapter : respondConversationally(route)
  Route -> DB : append user + agent message
  Route --> User : reply in the CONVERSATION language
end

note over Router #DDEEFF
  The chat model IS the Planner model.
  There is no separate chat-model setting
  that could drift.
end note

note over Intent
  The original message is never
  translated before reasoning.
  websiteCode may differ from
  conversationCode on request.
end note
@enduml
```

Supported language catalogue: **114 distinct languages** (`languages.ts`), with
script, RTL and transliteration metadata. The catalogue is guidance for the
reasoning model, not evidence of equal quality in every language.

## 8. Auditing

A user can answer, per task:

- which agents ran (`agent_handoffs.agent`);
- which model each used and **why** (`agent_routing_decisions`);
- what each decided (`analysis`, `decisions`, `risks`);
- what changed (the Coder's files are in `project_files`, not the handoff);
- whether it was reviewed (`reviewer`/`tester` rows);
- whether tests were actually executed (the Tester contract separates executed
  from merely added).

## 9. Security boundaries

- Every route resolves the session server-side and checks project ownership
  through the RLS-scoped client before any read or model call.
- The orchestrator and store never create a service-role client.
- Handoffs store decisions and **paths**, never prompts, file bodies, provider
  payloads, credentials or authorization headers. `buildHandoff()` redacts
  credential-shaped values.
- Evidence selection excludes `.env*`, `.mavly/`, lockfiles, keys, keystores and
  APK/AAB artifacts before anything reaches an agent.
- A review result is `advisoryOnly: true` on the wire. It is not a verification
  `passed`, not a deployment approval and not a build.

## 10. Known limitations

- No live multi-agent run, provider call or migration application has been
  exercised from this repository.
- `MAX_INVOCATIONS = 7` per request bounds spend; a larger review belongs on the
  worker, which is not implemented here.
- Rework cannot change source, so a non-trivial implementation fix is a
  `rework_required` hand-back to the generation pipeline, not an automatic edit.
- The Planner is invoked once per conversation turn; the review route reuses that
  handoff when it is supplied rather than paying for a second classification.

---

## 11. Production execution integration (2026-11-29)

**This section supersedes any earlier statement that the Coder is never executed
or that `coderExecuted` is always false.**

### 11.1 The one authoritative admission path

The generation route (`POST …/agent/start`) remains the only admission authority.
It resolves the model, admits exactly one `project_runs` row through
`create_generation_job` (or the credit-aware wrapper), and dispatches inline or to
the Railway worker. Nothing in `src/lib/intelligence/` admits work.

The orchestrator attaches **after** admission, through a read-only adapter:

| Step | Owner | Durable result |
|---|---|---|
| 1. admission | existing route | one `project_runs` row |
| 2. generation | existing `generateApp` | checkpoints, `files_written`, snapshot |
| 3. attach | `coder-adapter.ts` (read only) | `CoderExecutionEvidence` |
| 4. review | `orchestrator.ts` | `agent_tasks` + `agent_handoffs` |
| 5. verdict | `findings.ts` + orchestrator | terminal verdict, bounded rework |

### 11.2 The Coder adapter contract

`readCoderExecution(spec)` takes only approved inputs — project id, existing run
id, conversation id, a SHA-256 request reference, the existing idempotency
identity, the Planner spec, Architect constraints, context references,
acceptance criteria and the deterministic surface routing plan. It returns:

- `usedExistingRun: true`, `createdRun: false`, `admitted: false` — these are
  literal types, not values a caller can choose;
- `engineExecuted` — derived from checkpoints, batches, written files or a
  terminal `done/completed` stage;
- `evidenceCode` — `run_terminal_success`, `run_terminal_failure`,
  `run_in_flight`, `run_cancelled`, `run_not_found`, `ownership_denied` or
  `store_unavailable`;
- the engine's own model, cost and cancellation state;
- `surfaceModelExecuted` — whether the designated surface model is the one the
  run recorded.

`engineExecuted` is never inferred from an HTTP status, a queued row or a caller's
claim. A run that was admitted and failed before a provider call reports
`engineExecuted: false`.

### 11.3 What the Coder stage does with that evidence

- evidence attached and executed → a `coder` handoff is recorded from the real
  run, `coderExecuted = true`, and the verify stage reviews the source;
- evidence attached but not executed, with `coderRequired` → verdict `blocked`,
  reason `coder_<evidenceCode>`;
- cancellation persisted → verdict `blocked`, reason `coder_cancelled`;
- no run attached and the caller did not claim an implementation → the review
  continues as an explicit **review-only** pass with `coderExecuted: false`;
- no run attached but `coderRequired` → verdict `blocked`, reason
  `coder_execution_unavailable`.

### 11.4 Rework

The orchestrator still cannot edit source. When a blocking finding is reported
and the cycle budget allows another cycle, the next cycle runs with **unchanged**
evidence; the anti-loop guard in `findings.ts` then stops it with
`no_new_evidence`, and the verdict is `rework_required`. That is a hand-back to
the generation engine (or a human), not a hidden second generation run.

```plantuml
@startuml
participant "Owner" as U
participant "agent/start" as R
participant "create_generation_job" as A
participant "generateApp" as G
participant "coder-adapter" as C
participant "orchestrator" as O
participant "Reviewer / Tester" as V

U -> R : prompt
R -> A : admit ONE run (idempotent)
A --> R : run_id + lease
R -> G : execute (inline or worker)
G --> O : (later) durable run evidence
O -> C : readCoderExecution(projectId, runId)
C --> O : engineExecuted, checkpoints, model, cancellation
note right of O : no admission, no write,
no second run
O -> V : independent review (own context)
V --> O : findings + positions
O --> U : verdict / rework_required / blocked
@enduml
```

```plantuml
@startuml
title Coder adapter boundary
actor Caller
rectangle "src/lib/intelligence" {
  [orchestrator.ts]
  [coder-adapter.ts] as Adapter
  [coder-evidence.ts
  (pure derivation)] as Pure
}
rectangle "existing pipeline" {
  [run-agent.ts]
  [agent.ts / generateApp]
  [project_runs]
}
database "project_files" as PF

Caller --> Adapter : approved spec only
Adapter --> Pure : derive evidence
Adapter ..> project_runs : SELECT (RLS)
Adapter -[hidden]-> PF : never writes
[run-agent.ts] --> [agent.ts / generateApp] : only writer
[agent.ts / generateApp] --> PF
@enduml
```

### 11.5 Corrected limitations

- `coderExecuted` is now evidence-derived; it is `false` when no run is attached
  or the run proves no work.
- The **frontend** Coder model cannot execute inside `generateApp` while the
  engine is pinned by migration 86's canonical gate. The split is planned,
  persisted and audited; `surfaceModelExecuted` reports the truth.
- No live run, adapter read, RPC write or review cycle has been exercised.
