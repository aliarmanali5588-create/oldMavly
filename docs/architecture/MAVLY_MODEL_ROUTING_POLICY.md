# Mavly Model Routing Policy

**Status:** Implemented, statically reviewed. NOT verified against a live provider.
**Router:** `src/lib/intelligence/model-router.ts`
**Authoritative model list:** `src/lib/ai/agent-models.ts`
**Coder surface split:** `src/lib/intelligence/coder-routing.ts`
**Generation engine model:** `src/lib/ai/models.ts` (`ENGINEERING_MODEL_ID`, unchanged)

---

## 1. The one rule

Every agent role resolves its model through `model-router.ts`. No agent, prompt
builder, route or component carries a model id. If a call site needs a model it
asks the router.

There are **two catalogs, and they answer different questions**:

| Catalog | Answers | May be changed by |
|---|---|---|
| `src/lib/ai/models.ts` (`OPENROUTER_MODEL_CATALOG`) | which model the **generation engine** runs | product decision + migration 86 verification evidence |
| `src/lib/ai/agent-models.ts` (`AGENT_MODEL_CATALOG`) | which model each **agent role** runs | product decision (this document) |

The generation engine is pinned to one canonical model. That pin is enforced by
migration 86's runtime gate, not only by this router.

## 2. The active assignment

| Agent / responsibility | Exact model id | Verified public listing | Price in / out (USD per token) | Context |
|---|---|---|---|---|
| Planner (and Mavly Chat default) | `google/gemini-3.8-flash` | yes | 0.000000825 / 0.000004125 | 1,048,576 |
| Architect | `deepseek/deepseek-v4.1-flash` | yes | 0.000000051 / 0.000000567 | 1,048,576 |
| Frontend Coder | `deepseek/deepseek-v4.1-flash` | yes | 0.000000051 / 0.000000567 | 1,048,576 |
| Backend Coder | `deepseek/deepseek-v4.1-flash` | yes | 0.000000051 / 0.000000567 | 1,048,576 |
| Reviewer | `openai/gpt-6-luna` | yes | 0.0000001 / 0.0000005 | 1,050,000 |
| Tester | `google/gemini-3.5-flash-lite` | yes | 0.0000003 / 0.0000025 | 1,048,576 |

Prices were read from OpenRouter's live public catalog
(`GET https://openrouter.ai/api/v1/models`) on 2026-11-29. They order candidates
and produce a pre-call estimate. They are **not** a billing statement: the
authoritative cost of an attempt is whatever the provider reports on that
response, and an unreported cost stays NULL.

## 3. What the router decides

For a given `AgentRole`:

1. Read the role's **capability requirement** from `ROLE_MODEL_REQUIREMENTS`.
2. Take the catalog entries whose `roles` array includes this role (`agentModelsForRole`).
   The role assignment is data, so it is configuration — not a hardcoded call site.
3. Filter to entries that publish **every** required capability. A mis-edited
   entry therefore fails closed instead of staffing the role badly.
4. Rank the survivors by advertised blended price, cheapest first, with the id as
   a deterministic tie-break.
5. Return a **decision record**: role, required capabilities, eligible set,
   catalog size, selected model, label, prices, context window, structured-output
   support, entitlement state, reason, availability, escalation state,
   `fallbackUsed: false`.
6. `resolveRoleModel()` additionally asks the provider whether the account may
   use **that exact model** (`cachedOpenRouterModelAccess(env, fetch, modelId)`)
   and **refuses** when the answer is not `available`.

## 4. Entitlement, availability and failure classes

A public catalog listing is **not** an entitlement. OpenRouter's authenticated
`/api/v1/models/user` listing is the per-account answer. The router distinguishes:

| Status | Meaning | Operator action |
|---|---|---|
| `available` | this account may use this model | none |
| `unavailable` | account lacks the model | enable it on the account |
| `unauthorized` | key rejected (401) or not permitted (403) | rotate or widen the key |
| `rate_limited` | listing throttled (429) | retry later |
| `provider_error` | non-2xx / malformed listing | inspect provider status |
| `unreachable` | network/DNS/timeout | inspect egress |
| `not_configured` / `malformed` | no usable server key | configure `OPENROUTER_API_KEY` |

**No status except `available` produces a call.** There is no retry storm: one
listing call per `(credential, model)` per 60 s, shared by concurrent callers.

## 5. Frontend / backend / full-stack classification

The Coder role is not one call. `coder-routing.ts` classifies the task
deterministically before implementation:

- **frontend only** → one subtask, `deepseek/deepseek-v4.1-flash`
- **backend only** → one subtask, `deepseek/deepseek-v4.1-flash`
- **full stack** → two subtasks, one per surface. The whole task is **never**
  sent to both surfaces as one request.

> **Both coder surfaces now execute on the canonical engineering model.** The
> frontend/backend split is retained as an authorization and attribution
> boundary — each subtask still carries its own surface, role and task key, and
> `approveCoderAssignment` still refuses a role/model pair it did not approve —
> but it no longer separates two different models. `resolveCoderBatchAssignment`
> refuses a group that mixes surfaces, and `partitionCoderBatch` splits such a
> group into sequential homogeneous batches before any provider call.
- **shared / cross-layer** → two subtasks **and** `architectDefinesContracts: true`,
  so interfaces are fixed before either side implements.

Path evidence outranks prose ("an `src/app/api/**` file is a stronger statement
about the layer than the word API in a prompt"). An unclassifiable task defaults
to the backend/engine model and records `no_surface_signal:defaults_to_engine_model`
rather than pretending it detected a frontend task.

### 5.1 What the split can and cannot execute today

`generateApp` is the only writer of `project_files`, and its model is pinned by
the canonical model gate. Therefore:

- the **plan** is real and persisted;
- the **backend/frontend designation** is real as a decision;
- the **executed** model is read back from the durable run, and
  `surfaceModelExecuted` is `false` whenever the designated surface model is not
  the model the run recorded.

Changing the generation engine's model per surface requires widening migration
86's fixed-model verification contract and collecting Railway runtime evidence
for each model. That is an operator decision and is **not** done here.

## 6. Chat

`CHAT_ROLE = "planner"`. `chatModelDecision()` and `respondConversationally()`
both resolve through the Planner role. There is no independent chat-model
setting that could drift. If the Planner model is unavailable, chat reports the
refusal — it does not fall back to a different model.

Normal chat never enters the implementation workflow (`task-assessment.ts` maps a
conversational action to a Planner-only plan).

## 7. Escalation

Escalation is bounded and currently inert: with one model configured per role,
`evaluateEscalation()` returns `applied: false` with
`no_stronger_registered_model`. When a stronger model is configured for the same
role it reports `escalation_not_enabled` and names the candidates — it never
switches silently.

## 8. Audit

`routingAuditRecord()` produces a metadata-only row (role, model id, provider,
reason, required capabilities, eligible set, catalog size, availability,
escalation). It carries no credential, no prompt and no file body. The route
persists it through migration 90's `record_agent_routing_decision`.

```plantuml
@startuml
title Agent model routing (implemented, entitlement unverified)
start
:AgentRole requested;
:read ROLE_MODEL_REQUIREMENTS;
:entries = AGENT_MODEL_CATALOG
 where roles includes role
 and active = true;
if (entry publishes every\nrequired capability?) then (yes)
  :rank by advertised blended price;
  :selected = cheapest;
else (no)
  :NO_ELIGIBLE_MODEL refusal;
  stop
endif
:checked = cachedOpenRouterModelAccess
 (credential, selected.id);
if (status == "available"?) then (yes)
  :return decision + AiModel
   (entitlement = verified);
  :chatCompletion(selected.id);
else (no)
  :MODEL_UNAVAILABLE refusal
   (no substitution);
  stop
endif
stop
@enduml
```

## 9. Known limitations

- **Per-account entitlement has not been observed.** Only the public listing was
  verified. Every routing outcome therefore reports `entitlement: "unverified"`
  until a real call proves it.
- No live multi-agent call, chat reply or generation run has been executed from
  this repository.
- The frontend Coder's designated model cannot yet execute in the generation
  path (see 5.1).
- Prices are a ranking input and an estimate, not an invoice.
