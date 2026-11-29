# Mavly — Frontend Claude Execution Integration Report

**Date:** 2026-11-30
**Scope:** real Frontend Coder execution with `anthropic/claude-sonnet-5.5` inside the existing `generateApp` / durable-run pipeline, while DeepSeek keeps backend and engineering work.
**Verification basis:** static source, SQL and test inspection only.

> **Verification policy:** per `AGENTS.md`, no automated verification was executed by the agent. No test, lint, typecheck, build, dev server, HTTP probe, SQL statement, migration, provider call, commit, push or deployment was run. Where this report says **NOT VERIFIED**, no live evidence exists. Where it says **BLOCKED**, a named prerequisite is absent.

---

## Executive status

| Item | Status | Evidence-backed conclusion |
|---|---|---|
| Preserve `generateApp` as the only generation engine and only `project_files` writer | **IMPLEMENTED** | The change adds a trusted model selector and batch partitioner inside `src/lib/ai/agent.ts`; no second generator, queue, worker or file writer was added. |
| Real frontend coding calls on `anthropic/claude-sonnet-5.5` | **IMPLEMENTED** | `src/lib/ai/generation-coder.ts` authorizes frontend paths to the exact Claude id; `generateApp` uses that model for policy, prompt construction, the call and focused repair. |
| Backend coding stays on `deepseek/deepseek-v4.1-flash` | **IMPLEMENTED** | Backend and shared paths keep the canonical engineering model; no DeepSeek behavior in admission, checkpoints, resume or finalization was replaced. |
| Client/model override rejection | **IMPLEMENTED** | `input.requestedModel` is still validated by `resolveRequestedModel()` and never used as a coding-model override (`src/lib/ai/agent.ts:1397`, `:1520-1521`). |
| Unknown, unauthorized or mixed model assignments | **IMPLEMENTED** | One-way approval table (`src/lib/ai/generation-coder.ts:158`), mixed-group refusal (`:225`) and sequential homogeneous partitioning (`:265`). A missing approved catalog entry refuses instead of falling back. |
| Per-attempt role/task/surface attribution | **IMPLEMENTED** | Agent events, bounded run attempts and provider-usage logs always carry server-derived `role`, `taskKey` and `surface`. Relational pre-dispatch rows are written where migration 32 exists; a non-credit run without that migration degrades to logs rather than changing DeepSeek behavior. |
| Exact models from durable evidence | **IMPLEMENTED** | `coder-evidence.ts` derives `modelsUsed` only from durable batch/repair attempts; designations and run-level single-model fields are never counted as execution. |
| INR cost evidence on every attempt | **PARTIALLY IMPLEMENTED** | Bounded run attempts and provider-usage logs carry reproducible paise and ₹0.35-normalized credits. Migration 86's relational row has no INR columns, so relational INR querying remains a forward-only schema task. |
| Migration 86 compatibility | **IMPLEMENTED** | No SQL migration was rewritten. The canonical DeepSeek verification gate, RPC signature and owner/run checks remain intact; role/task survive when migration 32 pre-marks the worker attempt. |
| Production Railway execution with Claude entitlement | **BLOCKED** | Migration 86 and fresh Railway DeepSeek evidence are absent; Claude entitlement on the same OpenRouter key is unverified. |
| Live Supabase, OpenRouter, worker, RLS, credits and end-to-end runs | **NOT VERIFIED** | No live system was contacted. |
| Automated test, lint, typecheck, build and smoke checks | **NOT VERIFIED** | Focused tests were authored but not run under the repository's verification policy. |

---

## 1. Audit: what was actually wired before this mission

1. **`generateApp` was a single-model engine.** The planner and every coding batch used the model returned by `resolveModel(undefined, "app-generation")`, pinned to `deepseek/deepseek-v4.1-flash`.
2. **`coder-routing.ts` designated a split but did not execute it.** It described frontend → Claude and backend → DeepSeek. `coder-evidence.ts` correctly warned that a designation is not execution.
3. **The wire path already accepted agent-catalog models safely.** `chatCompletion` refuses any id outside the OpenRouter or agent catalog, then checks entitlement for the exact model it is about to send (`src/lib/ai/openrouter.ts:208-232`). No Anthropic-specific key or SDK was needed.
4. **Migration 86 does not constrain `ai_usage_attempts.model`.** It hard-pins only `engineering_model_verification.model_id` to DeepSeek (`supabase/migrations/86_canonical_engineering_model_request_usage.sql:51-61`, `:80`). The per-request RPC accepts `p_model` (`:252`) and validates stage, identity, owner and run, not a single model literal.
5. **Migration 32 already carries role and task.** `begin_ai_provider_attempt` accepts and stores `p_role` / `p_task_key`, and refuses a conflicting repeat (`supabase/migrations/32_credit_reliability_hardening.sql:313-427`). The missing piece was using it for non-credit worker runs with the true Coder role.
6. **Batches were homogeneous by byte budget, not by model.** A single validated group could contain frontend and backend paths. Calling one model for that group would have made attribution false, so partitioning had to precede dispatch.

---

## 2. Architecture preserved

These boundaries were treated as non-negotiable and were not changed:

- One engine: `generateApp` (`src/lib/ai/agent.ts`). One writer of `project_files`.
- One durable lifecycle: admission, leases, fencing, cancellation, resume, checkpoints, snapshots and restore points.
- One queue path: inline `after()` locally, Railway worker in production; no new worker or bypass.
- One text provider: OpenRouter. One server-only key. No fallback, no silent substitution, no second image model.
- One credit authority: the append-only ledger and fixed successful reservation. Provider USD and INR figures are evidence only.
- One RLS ownership model: caller-scoped reads; service-role confined to worker/trusted boundaries.
- Generated source remains data. This change imports no generated file and executes none on a Mavly host.

---

## 3. Before / after execution path

### Before

```text
browser prompt
  → /api/vcaas catch-all → auth → scope → ownership
  → run-agent claim / durable worker lease
  → generateApp
      → planner call:          DeepSeek
      → every coding batch:    DeepSeek
      → repair:                DeepSeek
  → one model in events, attempts and `model_used`
  → coder-routing says "frontend → Claude" but no attempt proves it
```

### After

```text
browser prompt
  → /api/vcaas catch-all → auth → scope → ownership
  → run-agent claim / durable worker lease
  → generateApp
      → planner call:          DeepSeek (unchanged)
      → legacy byte batches
          → partitionCoderBatch(path, size, profile)
              frontend-capable file  → Claude batch
              backend/shared file    → DeepSeek batch
              oversize frontend file → DeepSeek batch (explicit size rule)
              missing approved model → refusal, never fallback
      → each batch resolves ONE assignment before policy/prompt/call/repair
      → attempt: role + taskKey + surface + exact model + request ids
  → run-agent offers EVERY worker attempt to migration 32
      credit/hold runs require the row; non-credit runs degrade to logs if absent
  → migration 86 upserts the same attempt key with request-level evidence
  → run JSON + provider-usage logs carry role, task, model, cost and INR evidence
  → coder-evidence proves execution from durable attempts, not designations
```

No batch writes overlap: `partitionCoderBatch` preserves order and each path belongs to exactly one group.

---

## 4. Exact role / model authority

| Surface or role | Exact model | Generation-engine behavior | Status |
|---|---|---|---|
| Planner catalog assignment | `google/gemini-3.8-flash` | Catalog authority is unchanged; generation-engine manifest planning remains DeepSeek under the current canonical contract. This mission did not move the manifest call. | **PARTIALLY IMPLEMENTED** |
| Architect (intelligence-layer role) | `anthropic/claude-sonnet-5.5` | Role catalog and advisory architecture resolution are unchanged; no new structural Architect stage was added to `generateApp`. | **PARTIALLY IMPLEMENTED** |
| Frontend Coder (generation execution) | `anthropic/claude-sonnet-5.5` | Frontend coding batches now call this exact id through OpenRouter from the trusted per-batch selector. | **IMPLEMENTED** |
| Backend Coder / canonical engineering model | `deepseek/deepseek-v4.1-flash` | Backend/shared files, oversize frontend files, manifest and repair stay on DeepSeek. | **IMPLEMENTED** |
| Reviewer | `openai/gpt-6-luna` | Role catalog and advisory review path unchanged; not part of `project_files` generation. | **PARTIALLY IMPLEMENTED** |
| Tester | `google/gemini-3.5-flash-lite` | Role catalog and advisory review path unchanged; not part of `project_files` generation. | **PARTIALLY IMPLEMENTED** |
| Image engine | `black-forest-labs/flux-3-image-klein` | Separate image API and catalog unchanged; no image model was added or aliased. | **IMPLEMENTED** |

Catalog anchors: `src/lib/ai/agent-models.ts:96`, `:122`, `:149`, `:174`, `:192`, `:232`, `:235`; `src/lib/intelligence/model-router.ts:21-35`; `src/lib/ai/image-models.ts:77`.

---

## 5. Implementation detail with file:line evidence

### 5.1 Server-owned path/surface selector

`src/lib/ai/generation-coder.ts` is pure and contains no environment lookup, provider call or browser input:

- surface vocabulary and the typed partition result: `:31-60`;
- frontend/backend path evidence, including `app/api`, `src/server`, SQL/Prisma and UI extensions: `:66-150`;
- one-way approval `frontend_coder → Claude`, `backend_coder → DeepSeek`: `:152-165`;
- assignment construction with `generation:frontend` / `generation:backend` task keys: `:167-199`;
- size ceiling derived from the model's own output budget: `:215-219`;
- homogeneous assignment resolution and refusal, with no raw `throw`: `:225-262`;
- sequential partitioning returning a typed result with no duplicate path: `:264-310`;
- attribution identity for exact model ids: `:312-329`.

### 5.2 Dispatch inside `generateApp`

- import boundary: `src/lib/ai/agent.ts:64-76`;
- attempt fields `role`, `taskKey`, `surface`, `costEvidence`: `:514-523`;
- `modelsUsed` on failure and success: `:558`, `:588`, `:1470`, `:2520`;
- typed batching refusal before any provider call, mapped to `GENERATION_MODEL_NOT_ALLOWED` or `GENERATION_MALFORMED`: `:1876-1890`;
- trusted dispatch fence before a call: `:1927-1948`;
- one `activeModel` for policy, prompt, call and repair: `:1946-1990`, `:2247-2259`;
- model-specific partial-response reuse: `:1965-1971`;
- `buildBatches` wrapper partitions before any provider call: `:2961-2974`;
- trusted attribution context: `:3355-3365`;
- dispatching event carries server-derived identity: `:3444-3452`;
- result attempts inherit identity: `:3526-3528`, `:3601-3603`, `:3680-3682`;
- first-use exact-model list from provider-resolved `model` only: `:3696-3708`.

`input.requestedModel` is validated at `:1395-1400`; any non-engineering id is refused at `:1520-1521` before a provider call. The accepted canonical value is not used as a Coder override. No prompt word, env var or browser field participates in model choice.

### 5.3 Durable run boundary

- worker offers relational attribution for every attempt, not only credit-cohort runs; credit/hold runs fail closed while ordinary runs degrade if migration 32 is missing: `src/lib/mavly/run-agent.ts:911-972`;
- start-row role/task come from the server event: `:3203-3218`;
- INR evidence is attached once at the trusted boundary: `:3259-3262`;
- provider attempt event carries role/task/surface and INR evidence: `:3278-3315`;
- one migration-86 request row per real call: `:3328-3334`;
- bounded persisted attempts preserve attribution: `src/lib/mavly/store.ts:533-583`;
- observability typed fields, allowlist and sanitizers: `src/lib/observability/events.ts:194-354`, `:408-415`, `:536-556`, `:613-745`;
- provider-usage log fields, RPC unchanged: `src/lib/mavly/provider-usage.ts:106-140`.

### 5.4 Execution evidence, not designation

- `modelsUsed` interface and durable extraction: `src/lib/intelligence/coder-evidence.ts:65-91`, `:147-177`;
- attempt-only derivation from provider-resolved `model` (no `requestedModel`, `model_used` or designation fallback): `:147-177`;
- surface truth computed from every designated model: `:179-185`, `:245-250`;
- reported alongside the run: `:266-281`, `:308-312`;
- orchestrator handoff/objective includes actual models: `src/lib/intelligence/orchestrator.ts:138`, `:231`, `:271`, `:464`;
- designation/execution comment boundaries were corrected in `src/lib/intelligence/coder-routing.ts:15-20` and `src/lib/intelligence/model-router.ts:29-35`.

---

## 6. Migration 86 compatibility

| Concern | Finding | Status |
|---|---|---|
| Canonical verification gate | Still `deepseek/deepseek-v4.1-flash` only (`86_...sql:51-61`, `:80`). No model row was added. | **IMPLEMENTED** |
| `ai_usage_attempts.model` | Migration 86 adds request identity columns but does not constrain the model to the canonical id (`:246-278`, `:335-373`). Claude rows are legal. | **IMPLEMENTED** |
| Per-request RPC signature | Unchanged. `src/lib/mavly/provider-usage.ts` still calls the same service-role RPC; no SQL parameter was added. | **IMPLEMENTED** |
| Role/task persistence | Where migration 32 exists, worker rows are pre-marked with real role/task (`32_...sql:320-321`, `:389-390`), and migration 86's conflict update does not overwrite them. Credit/hold runs require that row; ordinary non-credit runs degrade instead of failing. | **IMPLEMENTED** |
| Insert-only fallback | When no migration-32 row exists, migration 86 inserts `engineering` / `generation:<stage>` (`86_...sql:346`). The true role still exists in the run's bounded attempt JSON and provider-usage log, but the relational row is generic. | **PARTIALLY IMPLEMENTED** |
| Applying migration 86 | Not applied; no live schema check was performed. | **BLOCKED** |
| Forward-only role-aware usage RPC | Would require a new migration adding role/task parameters and an owner/claim fence. Not authored in this mission. | **NOT IMPLEMENTED** |

Historical DeepSeek rows remain valid. No migration was edited, applied or re-run.

---

## 7. Railway worker and provider configuration

- The worker's preclaim model check still verifies the canonical DeepSeek model (`src/lib/generation/worker.ts:275`, `:293-334`; `src/lib/ai/provider-model-check.ts:125-128`). It is unchanged.
- Every outbound chat call independently rechecks the exact model it is about to use (`src/lib/ai/openrouter.ts:224`). A Claude batch therefore refuses if that exact account entitlement is absent; it does not degrade to DeepSeek.
- No `ANTHROPIC_API_KEY` was introduced. Frontend Claude uses the existing server-only `OPENROUTER_API_KEY`.
- No new environment variable, provider, hosted builder backend or worker identity was added.
- Production remains blocked until migration 86, fresh Railway evidence and verified entitlements exist. A successful account model listing is not a paid completion.

| Prerequisite | Status |
|---|---|
| Migration 86 applied fresh | **BLOCKED** |
| Fresh Railway canonical-model evidence | **NOT VERIFIED** |
| OpenRouter entitlement for `anthropic/claude-sonnet-5.5` | **NOT VERIFIED** |
| OpenRouter entitlement for the other agent-catalog models | **NOT VERIFIED** |
| No fallback on model refusal | **IMPLEMENTED** |

---

## 8. Usage, INR evidence and credit boundary

`src/lib/credits/generation-cost-evidence.ts` is the single new accounting bridge:

- explicit operator rate and capture time via `imageCostConfig`, with a separate explicit-source check (`:25-33`, `:67`, `:87-107`);
- `normalizeProviderCost` is the only converter (`:128`);
- unknown provider cost stays `unknown_cost`, `inrPaise: null`, `credits: null` (`:82`);
- missing source, missing rate and missing capture time are distinct, truthful codes (`:103`, `:118`);
- ₹0.35 = one credit is inherited from `src/lib/credits/accounting.ts:38`, `:124-127`;
- no ledger, reservation, settlement, refund or balance write exists in this path.

The evidence is persisted in the bounded run attempt JSON and emitted in provider-usage events. It is not written into migration 86's relational columns because those columns do not exist.

| Accounting item | Status |
|---|---|
| Provider USD preserved verbatim | **IMPLEMENTED** |
| INR paise + credit-equivalent evidence | **PARTIALLY IMPLEMENTED** |
| Unknown cost never becomes zero | **IMPLEMENTED** |
| Credit ledger unchanged | **IMPLEMENTED** |
| Relational INR columns for provider attempts | **NOT IMPLEMENTED** |

---

## 9. Recovery, idempotency and cancellation

- `providerAttemptId` is generated before dispatch and reused on retry/resume/usage write.
- Where migration 32 is applied, `begin_ai_provider_attempt` inserts once by attempt key and refuses conflicting identity/role/task (`32_...sql:379-421`). A missing RPC is a deferred attribution event for a non-credit run, never a silent success for a credit run.
- Checkpoints are written only after verified batch content; partition order preserves resume semantics.
- A cancelled run remains fenced by the existing lease/claimed-at checks; this change adds no write after a lost lease.
- A model-specific partial response is reused only when its recorded model equals the current assignment (`src/lib/ai/agent.ts:1955-1958`).
- A missing approved catalog entry or mixed assignment returns a typed refusal from the selector and a normal `GENERATION_MODEL_NOT_ALLOWED` / `GENERATION_MALFORMED` failure before any provider call; no raw `throw` escapes and no half-written file group is possible.

---

## 10. Focused tests authored

All tests below were **written but NOT RUN**.

| File | Coverage |
|---|---|
| `tests/generation-coder-execution.test.ts` | path classification, exact approval pairs, mixed-batch refusal and partitioning, typed no-throw selector contract, real Claude/DeepSeek dispatch through `generateApp`, non-engineering client override refusal before any call, role/task/surface on attempts, `modelsUsed`, INR known/unknown/no-rate/no-source cases. |
| `tests/adaptive-multi-agent.test.ts` | durable coding attempts prove every designated full-stack model ran; a planning attempt is ignored. |
| `tests/credit-foundation.test.ts` | worker relational attribution is gated by reservation/config; role/task come from the server event; missing migration defers non-credit attribution. |
| `tests/multi-agent-orchestration.test.ts` | no role-hardcoding regression in the unified path. |
| `tests/provider-request-usage.test.ts` | attribution and INR scalar fields survive observability sanitization. |

---

## 11. Exact files changed

| File | Status |
|---|---|
| `src/lib/ai/generation-coder.ts` (new) | **IMPLEMENTED** |
| `src/lib/ai/agent-models.ts` (comment only) | **IMPLEMENTED** |
| `src/lib/ai/agent.ts` | **IMPLEMENTED** |
| `src/lib/mavly/run-agent.ts` | **IMPLEMENTED** |
| `src/lib/mavly/store.ts` | **IMPLEMENTED** |
| `src/lib/mavly/provider-usage.ts` | **IMPLEMENTED** |
| `src/lib/observability/events.ts` | **IMPLEMENTED** |
| `src/lib/credits/generation-cost-evidence.ts` (new) | **PARTIALLY IMPLEMENTED** |
| `src/lib/intelligence/coder-evidence.ts` | **IMPLEMENTED** |
| `src/lib/intelligence/coder-routing.ts` (comment only) | **IMPLEMENTED** |
| `src/lib/intelligence/model-router.ts` (comment only) | **IMPLEMENTED** |
| `src/lib/intelligence/orchestrator.ts` | **IMPLEMENTED** |
| `tests/generation-coder-execution.test.ts` (new) | **IMPLEMENTED** |
| `tests/adaptive-multi-agent.test.ts` | **IMPLEMENTED** |
| `tests/credit-foundation.test.ts` | **IMPLEMENTED** |
| `tests/multi-agent-orchestration.test.ts` | **IMPLEMENTED** |
| `tests/provider-request-usage.test.ts` | **IMPLEMENTED** |
| this report | **IMPLEMENTED** |

No migration, `.env*`, dependency, OAuth, ownership or RLS file was changed.

---

## 12. Residual blockers

1. **Production generation remains blocked** by migration 86 and the absence of fresh Railway canonical-model evidence.
2. **Claude entitlement is unverified** on the production OpenRouter account. A refusal is correct behavior, not a fallback trigger.
3. **Planner still uses DeepSeek in the generation engine.** Moving manifest planning to `google/gemini-3.8-flash` is a separate product/contract decision.
4. **Architect, Reviewer and Tester are advisory paths**, not structural stages of `generateApp`. No structured handoff/evaluation gate was added.
5. **Adaptive journal, durable engineering context and planner image authorization** remain dependent on migrations 90, 91 and 92 respectively.
6. **Relational role/task for insert-only usage rows** remains generic where migration 32 is absent; a forward-only migration would be required for relational INR and exact role on every path. Non-credit runs continue with bounded JSON/log evidence.
7. **No live evidence exists** for Supabase, RLS, OpenRouter, Railway, Cloudflare, credits, images, E2B or generated-app behavior.

---

## 13. Manual acceptance checklist for the human developer

1. Run the repository's test, typecheck, lint and build commands; this agent did not.
2. Apply migration 86 through the normal operator process and confirm the canonical marker and fresh Railway evidence.
3. Confirm the production OpenRouter account is entitled to both `deepseek/deepseek-v4.1-flash` and `anthropic/claude-sonnet-5.5`.
4. On a disposable project, generate a prompt containing frontend files and an API route. Confirm:
   - Claude and DeepSeek both appear in bounded `provider_attempts`;
   - `role`, `taskKey`, `surface`, exact `model`, request ids, tokens, cost, latency and outcome are present;
   - where migration 32 is applied, its rows preserve the real role for worker runs; without it, non-credit runs show `deferred` attribution and still complete;
   - no `openai/gpt-6-luna` or other client-supplied id reaches the provider;
   - no fallback occurs when an entitlement check fails.
5. Confirm INR evidence uses `MAVLY_USD_INR_RATE`, source and capture time, and that unknown cost stays null.
6. Confirm credit settlement is unchanged: fixed successful reservation only; provider cost and INR never touch the ledger.
7. Exercise cancel/resume with a verified checkpoint and confirm no duplicate provider attempt is dispatched.
8. If relational exact role and INR columns are required, author a separate forward-only migration; do not rewrite migration 86.

---

## 14. Final verification statement

Static inspection supports the source-level conclusions in this report. It does **not** establish that any migration is applied, that any model entitlement exists, that RLS behaves as intended, that a live run succeeded, or that automated checks passed. All such items remain **NOT VERIFIED** or **BLOCKED** exactly as marked above.
