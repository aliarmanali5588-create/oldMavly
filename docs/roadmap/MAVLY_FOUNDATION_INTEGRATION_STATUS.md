# Mavly — Foundation Integration Status Report

**Date:** 2026-11-29  
**Scope:** consolidated status of the existing generation foundation after the adaptive multi-agent and Planner-controlled image integration work.  
**Verification basis:** static source/SQL/document inspection only.

> **Verification policy:** the agent ran no automated verification of any kind. No test, lint, typecheck, build, dev server, browser probe, HTTP probe, SQL statement, migration, provider call, paid experiment, commit, push or deployment was executed. Every runtime claim below is therefore **NOT VERIFIED**.

---

## Status vocabulary

| Term | Meaning used in this report |
|---|---|
| **IMPLEMENTED** | Source and/or SQL exists and is wired into the intended boundary. It does not imply live execution. |
| **PARTIALLY IMPLEMENTED** | A real boundary exists but has a documented residual, degraded mode or incomplete execution path. |
| **BLOCKED** | A live path cannot be relied upon until an operator migration, configuration or product decision is completed. |
| **NOT IMPLEMENTED** | Deliberately absent or not built; no claim is made. |
| **NOT VERIFIED** | No live evidence exists in this repository or from this mission. This is the default for runtime, migration and provider claims. |

---

## 1. Consolidated status matrix

| Subsystem / requirement | Status | Notes |
|---|---|---|
| `generateApp` as sole generation engine | **IMPLEMENTED** | No second engine was added. Intelligence reads evidence only. |
| Durable queue, worker, lease, fencing, retry, backoff, dead letters | **IMPLEMENTED in source / NOT VERIFIED live** | Unchanged by this mission. |
| Inline → worker hand-off, checkpoint and snapshot semantics | **IMPLEMENTED in source / NOT VERIFIED live** | Unchanged by this mission. |
| Cancellation and resume with verified checkpoints | **IMPLEMENTED in source / NOT VERIFIED live** | Unchanged by this mission. |
| Project-file persistence and restore points | **IMPLEMENTED in source / NOT VERIFIED live** | Only `generateApp` writes files. |
| Verification sandbox, runtime preview and RLS ownership | **IMPLEMENTED in source / NOT VERIFIED live** | Unchanged by this mission. |
| Credit foundation, append-only ledger, INR normalization | **IMPLEMENTED in source / NOT VERIFIED live** | No credit/payment/pricing code was edited. |
| Adaptive workflow policy | **IMPLEMENTED** | `task-assessment.ts` encodes chat, explain, simple, full-stack, review, gate and bounded rework rules. |
| Independent Architect / Reviewer / Tester advisory calls | **PARTIALLY IMPLEMENTED** | Real model calls exist in `review-service.ts`; no generation write authority. |
| Durable agent journal (migration 90) | **PARTIALLY IMPLEMENTED / BLOCKED** | Wrappers and fail-closed mapping exist; migration not applied. |
| Durable engineering context (migration 91) | **IMPLEMENTED in generation path / BLOCKED live** | New owner-checked read added; migration not applied and no live row read occurred. |
| Frontend generation with Claude | **BLOCKED** | Designation exists, but canonical engine and migration 86 pin DeepSeek. No silent model substitution. |
| Backend generation with DeepSeek | **IMPLEMENTED in source / NOT VERIFIED live** | Canonical engine model. |
| Planner-controlled image authority in application path | **IMPLEMENTED** | Parse → bind → authorize → consume → stage gate. |
| Database-enforced Planner origin | **PARTIALLY IMPLEMENTED** | Migration 92 enforces consumed authorization and asset keys, not canonical hash recomputation. |
| FLUX 3 Klein image model and dedicated endpoint | **IMPLEMENTED in source / NOT VERIFIED live** | Fixed catalog and fixed image endpoint. |
| Image failure isolation and only-persisted-URL coding prompt | **IMPLEMENTED in source** | Truthful partial/uncertain outcomes. |
| Per-image credit charging | **NOT IMPLEMENTED** | Deliberately absent; image cost is evidence only. |
| Migration 86 | **BLOCKED / NOT VERIFIED** | Not applied; no fresh Railway evidence; production generation blocked. |
| Migration 90 | **BLOCKED** | Not applied. |
| Migration 91 | **BLOCKED** | Not applied; degraded context is truthful. |
| Migration 92 | **BLOCKED** | Not applied; image stage fails closed. |
| Production readiness | **NOT VERIFIED** | Source inspection is not a deployment certificate. |

---

## 2. Preserved architecture

```plantuml
@startuml MavlyFoundationIntegrationBoundary
title Preserved generation foundation with the new read-only context boundary

actor User
participant "proxy.ts" as Proxy
participant "VCAAS API" as API
participant "durable worker / inline" as Worker
participant "run-agent.execute" as Run
participant "intelligence/context-service" as Context
participant "generateApp" as Engine
participant "image stage" as Image
participant "credits + snapshots" as Guard
database "Supabase / project_files" as DB
participant "OpenRouter" as OR

User -> Proxy: authenticated session
Proxy -> API: server-verified identity + scope
API -> Worker: admission (unchanged)
Worker -> Run: lease / resume / checkpoint fence
Run -> Context: read-only owner re-check + context load
Context --> Run: Layer A / durable rows / status code
note right of Context
  New boundary. No admission, no file write,
  no credit mutation, no model call.
end note

Run -> Engine: single generation call
Engine -> OR: canonical text completion
Engine -> DB: sole project_files writer
Run -> Guard: snapshots, checkpoints, credit settlement unchanged

Run -> Image: optional bounded stage
Image -> DB: authorization + asset rows
Image -> OR: dedicated /images call only after consume
Image -> DB: validated bytes only; ready URL or truthful failure

note bottom of Engine
  No orchestrator, review service, coder adapter
  or route writes project_files or starts a run.
end note

@enduml
```

---

## 3. Audit findings and what changed

### 3.1 Audit findings

- The intelligence layer already contained the adaptive policy, role catalog, routing, reviewer/tester services and migration-91 context code, but generation did not consume durable context.
- The Coder adapter was deliberately read-only; treating it as an executor would have required crossing admission, lease, credit and file-write boundaries.
- The image path already contained the full Planner authorization chain, but migration 92 was not applied and the authorization test file lacked stage-level refusal guards.
- FX evidence variables were read by `src/lib/images/cost.ts` but absent from `.env.example`.
- No migration status, entitlement, Storage policy or provider behavior was proven by repository evidence.

### 3.2 Source changes made

| File | Change | Boundary preserved |
|---|---|---|
| `src/lib/intelligence/context-manifest.ts` | Moved code-authored Layer A invariants, `globalContextManifest()`, `unavailableEngineeringContext(...)` and the load result types here. | Pure; no database, model or clock. The degraded path cannot require a Supabase client. |
| `src/lib/intelligence/context-service.ts` | Re-exports the pure fallback; added caller-supplied client support and `loadGenerationEngineeringContext(...)` with owner re-check. | Read-only; no writes. |
| `src/lib/mavly/run-agent.ts` | Reads durable context once, emits metadata-only status, combines it with the existing plan context under separate caps. | No admission, lease, credit, checkpoint, snapshot, file-write or model change. |
| `src/lib/observability/events.ts` | Registered `generation.context` and allowlisted only metadata fields. | No stored summary, prompt or file body can be emitted. |
| `tests/adaptive-multi-agent.test.ts` | Added degraded-context, guard-parity and event-registration tests. | Tests added, **NOT RUN**. |
| `tests/image-authorization.test.ts` | Added stage-level no-provider-call guards. | Tests added, **NOT RUN**. |
| `.env.example` | Documented non-secret `MAVLY_USD_INR_RATE*` evidence variables. | No secret, pricing or credit change. |

Added reports:

- `docs/roadmap/MAVLY_MULTI_AGENT_INTEGRATION_COMPLETION_REPORT.md`
- `docs/roadmap/MAVLY_IMAGE_GENERATION_INTEGRATION_REPORT.md`
- `docs/roadmap/MAVLY_FOUNDATION_INTEGRATION_STATUS.md` (this file)

No migration file was edited. No commit was created.

---

## 4. Before / after execution paths

### Multi-agent generation path

**Before:** prompt → VCAAS API → `run-agent.execute` → `context-engine` retrieval → `generateApp` → OpenRouter → `project_files`. Migration-91 context code existed but was not read by generation.

**After:** the same path, plus one owner-reverified, bounded, read-only migration-91 context load whose block is explicitly subordinate and degrades to Layer A on failure. See Diagram 1 in the multi-agent report.

### Image path

**Before:** Planner decision → bind → authorize → consume → image stage existed in source, but no focused test in the authorization suite proved that a missing or changed authorization prevents the paid call.

**After:** the same durable chain, with stage-level regression guards and operator documentation for INR evidence. See Diagram 3 in the image report.

### Model authority

**Before and after:** frontend designation lives in `coder-routing.ts`; actual execution remains the canonical engine model pinned by `models.ts` and migration 86. The mismatch is reported as **BLOCKED**, not hidden. See Diagram 2 in the multi-agent report.

---

## 5. Source and SQL proof ledger

| Area | Proof |
|---|---|
| Session and ownership | `src/proxy.ts`, `src/lib/supabase/*`, `src/app/api/vcaas/_shared.ts`; unchanged. |
| Generation engine | `src/lib/ai/agent.ts` `generateApp`; sole call in `src/lib/mavly/run-agent.ts`. |
| Durable queue | `src/lib/generation/worker.ts`, `workers/supervisor.mjs`, migrations 10/16/36/63/71 and later hardening; unchanged. |
| Context read | `src/lib/intelligence/context-service.ts` `loadGenerationEngineeringContext`; pure fallback and Layer A in `src/lib/intelligence/context-manifest.ts`; `src/lib/mavly/run-agent.ts` call site. |
| Context SQL | `supabase/migrations/91_engineering_context.sql` — four tables, owner SELECT RLS, four SECURITY DEFINER RPCs. |
| Agent journal SQL | `supabase/migrations/90_adaptive_multi_agent_intelligence.sql` — `agent_review_*` tables and RPCs. |
| Canonical model SQL | `supabase/migrations/86_canonical_engineering_model_request_usage.sql` — canonical constraint, 90-second status, per-request usage RPC. |
| Image SQL | `supabase/migrations/33_project_image_assets.sql` and `supabase/migrations/92_planner_image_authorization.sql` — plan/asset tables, authorization/consume/claim chain, INR evidence, marker 92. |
| Image provider | `src/lib/ai/openrouter-images.ts` — fixed `/api/v1/images`, `b64_json`, byte validation. |
| Cost authority | `src/lib/images/cost.ts` → `src/lib/credits/accounting.ts`; no ledger write from image code. |
| Observability | `src/lib/observability/events.ts` — `generation.context` plus metadata-only field allowlist. |

---

## 6. Migration status

| Migration | Repository evidence | This mission |
|---|---|---|
| 86 | Not applied; no fresh Railway evidence; production generation blocked. | Not applied. |
| 90 | Not applied; route reports `MIGRATION_REQUIRED` / `persisted: false`. | Not applied. |
| 91 | Not applied; no live row read or write. | Not applied; generation now degrades truthfully. |
| 33 | SQL present; no applied evidence. | Not applied. |
| 92 | Not applied; SQL unexecuted; image stage fails closed. | Not applied. |

Relative human-run order documented by the repository includes: 86 after 85; 90 then 91 after 88; 92 after 33. No agent applied or re-ran any migration.

---

## 7. Security invariants checked

1. A session is verified server-side; no identity was inferred from headers, URL or cookies alone.
2. Project access remains an owned `public.projects` row read through the caller's client; the new context helper re-checks `(project_id, user_id)` before reading rows with a worker client.
3. No secret was exposed via `NEXT_PUBLIC_*`, committed, logged or requested.
4. Generated code remains data; no generated source was imported, transpiled or executed on a Mavly host.
5. No upstream URL is built from decoded route params; the image endpoint is a fixed server-side constant.
6. Stored context is untrusted subordinate evidence; stale rows are withheld; current files outrank summaries.
7. No model can approve, authorize or mutate credits, deployments or payments through this change.
8. Image provider bytes are validated and uploaded through server-derived paths; no provider URL is fetched.
9. Reviewer/Tester output remains advisory; it is not a build, runtime, health, verification or deployment proof.
10. The image stage's database claim requires a consumed authorization for the exact asset key.

---

## 8. Cost accounting

- The unchanged rule is: ₹0.30–₹0.35 normalized actual AI cost equals one credit.
- Credit accounting remains whole-number `bigint` credits and `numeric` USD; no floating-point accounting was introduced.
- Unknown provider cost remains NULL/unknown; no estimate is invented and zero is never substituted for uncertainty.
- Images have no credit price and do not reserve, charge, refund or settle credits.
- INR paise columns are evidence only, with operator-captured rate, source and timestamp.
- No paid provider call was made by this mission.

---

## 9. Tests added / tests executed

Added coverage:

- `tests/adaptive-multi-agent.test.ts`: degraded Layer A context, project-scoped selection, event registration.
- `tests/image-authorization.test.ts`: no provider call without authorization; changed plan refused before claim/provider call.

Existing focused suites were inspected for this status report, including:

- adaptive multi-agent, coder evidence and context freshness;
- image planning, image generation and image authorization;
- model verification, provider-model check, provider request usage;
- INR credit accounting;
- generation observability and completion integrity.

**Tests executed:** **NOT RUN**.  
**Typecheck:** **NOT RUN**.  
**Lint:** **NOT RUN**.  
**Build:** **NOT RUN**.  
**Dev server / smoke test:** **NOT RUN**.  
**Migrations / SQL:** **NOT RUN**.  
**Provider / Storage / worker / browser:** **NOT RUN**.

The human developer runs these before merge.

---

## 10. Blockers and unresolved risks

1. Migration 86 is not applied and no fresh Railway evidence exists; production generation is blocked.
2. Migrations 90, 91 and 92 are not applied; durable journal, durable context and image authorization are blocked live.
3. Account entitlement for Planner, Architect, Frontend Coder, Reviewer and Tester models is **NOT VERIFIED**.
4. Frontend Claude execution conflicts with the canonical single-model engine contract; it requires an explicit operator/product decision, not a silent wiring change.
5. Migration 92 does not recompute canonical Planner hash at the database level; database proof of origin is partial.
6. `project_image_schema_version()` has no TypeScript preflight caller; runtime relies on RPC-absence errors.
7. The standalone `/images/generate` route remains a separate unbilled provider surface with a best-effort limiter.
8. No live RLS, Storage, worker, provider or end-to-end verification was performed.

---

## 11. Manual actions before merge or production claims

1. Human operator applies migrations in the documented order: 86 after 85; 90 then 91 after 88; 33 before 92. Do not apply them from an agent session.
2. Verify migration markers and object existence from a controlled staging database:
   - engineering model verification marker `86`;
   - `agent_review_*` tables/RPCs;
   - `engineering_context_*` tables/RPCs and RLS;
   - `project_image_authorizations`, marker `92`, FLUX 3 ratio constraint, consumed-authorization claim gate.
3. Confirm fresh Railway model-list evidence and exact-model entitlement for every agent role. Missing entitlement must be a refusal.
4. Set the operator-owned image and INR evidence variables, including the three newly documented `MAVLY_USD_INR_RATE*` values.
5. Human-run `npm test`, `npx tsc --noEmit`, lint and build; fix anything found before merge.
6. Exercise one owner-scoped staging generation with migration 91 applied and confirm:
   - `generation.context` status is `ok`;
   - stale rows are withheld;
   - no foreign owner row is read;
   - `generateApp` remains the only file writer.
7. Exercise one Planner-declines-images run and one Planner-requires-images run; confirm zero paid calls in the first and the exact authorize → consume → claim → generate → upload → complete chain in the second.
8. Confirm the credit ledger shows no image debit and that unknown costs remain unknown.
9. Make a product decision on frontend Claude execution and the standalone image route. Until then, report both as limited/blocked rather than complete.

---

## 12. Final declaration

The foundation was preserved and the two requested integrations were advanced only at safe, auditable boundaries:

- durable engineering context is now read by the existing run path as subordinate evidence, with owner re-check and truthful degradation;
- image authorization and cost evidence are documented with stage-level refusal tests and complete operator configuration.

Everything requiring a live database, provider, worker or operator decision remains **BLOCKED** or **NOT VERIFIED**. This report does **not** claim production readiness.
