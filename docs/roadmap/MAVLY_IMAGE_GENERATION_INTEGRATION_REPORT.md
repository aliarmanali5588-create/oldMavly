# Mavly — Image Generation Integration Report

**Date:** 2026-11-29  
**Scope:** Planner-controlled FLUX image generation, durable authorization, asset persistence, failure isolation, INR cost evidence, and integration with the existing generation run.  
**Verification basis:** static source/SQL/document inspection and the published OpenRouter image API contract. No live provider or database call was made.

> **Verification policy:** no test, lint, typecheck, build, dev server, HTTP probe, SQL statement, migration, paid provider call, commit, push or deployment was executed. `NOT RUN` below is literal.

---

## Executive status

| Item | Status | Evidence-backed conclusion |
|---|---|---|
| Image stage inside the existing durable run | **IMPLEMENTED** | `run-agent.ts` calls `runImageStage(...)` after the persisted plan and before code batches; no second pipeline. |
| Planner-only authority in the application path | **IMPLEMENTED** | The Planner decision is parsed, bound to trusted project/run/model, recorded and consumed before any stage provider call. |
| Database-enforced Planner origin | **PARTIALLY IMPLEMENTED** | Migration 92 enforces one authorization per run, consumed status, project/run scope and asset keys. It does not recompute the canonical Planner hash; authenticated owners can call the authorization RPCs. This residual is documented, not hidden. |
| Exact model on the dedicated image endpoint | **IMPLEMENTED in source / NOT VERIFIED live** | Locked model `black-forest-labs/flux-3-image-klein`; fixed `POST https://openrouter.ai/api/v1/images`; chat-completions image requests are not used. |
| Durable, idempotent and recoverable assets | **IMPLEMENTED in source / NOT VERIFIED live** | Claim-before-pay, reuse of ready rows, cache keys, per-asset terminal states and truthful partial results are present. |
| Failure isolation | **IMPLEMENTED in source** | One asset failure cannot abort the run; timeout/network failures stay uncertain; paid-but-not-stored spend is recorded; only persisted URLs reach the coding prompt. |
| INR-first evidence and unchanged credits | **IMPLEMENTED in source / NOT VERIFIED live** | INR paise is evidence only through `src/lib/credits/accounting.ts`; no credit ledger, price, reservation or charge was changed. |
| Migration 92 applied | **BLOCKED** | Repository evidence says it is not applied; stage fails closed with `authorization_unavailable` and generates nothing. |
| Live RLS / Storage / provider / end-to-end generation | **NOT VERIFIED** | No live validation was performed. |
| Overall production readiness | **NOT VERIFIED** | Source completeness is not production readiness. |

---

## 1. Audit findings before this mission

1. **The full application path already existed.**  
   `run-agent.ts` already:
   - asked the Planner for an image decision when `MAVLY_IMAGE_PLANNING_ENABLED` is on;
   - parsed and bound that decision through `src/lib/images/authorization.ts`;
   - called `authorize_image_plan` and `consume_image_authorization`;
   - called `runImageStage` with a bounded slice of the run deadline;
   - injected only persisted references into the coding prompt.

2. **The paid stage lacked a focused regression guard in the authorization test file.**  
   `tests/image-authorization.test.ts` covered decision parsing, binding, expiry and cost rules, but did not prove that a changed or missing authorization prevents any provider call.

3. **The FX evidence variables were read by code but absent from `.env.example`.**  
   `src/lib/images/cost.ts` reads `MAVLY_USD_INR_RATE`, `MAVLY_USD_INR_RATE_SOURCE` and `MAVLY_USD_INR_RATE_CAPTURED_AT`, while the example file listed only the image feature flags and budgets.

4. **Migration 92 was not applied.**  
   Repository evidence (`docs/roadmap/MAVLY_FOUNDATION_HARDENING_REPORT.md`, `AGENTS.md`, `MAVLY_CLEAN_BASELINE.md`) states that migration 92 is not applied and its SQL has not been executed. The system is designed to fail closed in that state.

5. **The standalone route remains a separate provider surface.**  
   `POST …/images/generate` is authenticated, unbilled, persists nothing and uses a best-effort per-instance limiter. It does not bypass the Planner stage, but any claim that “no other code path can reach the image provider” would be false.

---

## 2. Architecture preserved

- `generateApp` remains the only generation engine and only writer of `project_files`.
- The image stage runs inside the existing durable run, not beside it.
- Run admission, leases, fencing, retries, cancellation, checkpoints and snapshots are unchanged.
- Credits are untouched: image provider spend is evidence, not a user debit.
- OpenRouter remains the only provider; images use its dedicated endpoint with a server-only key.
- No URL-only provider response is fetched or trusted; bytes are validated before storage.
- Generated image URLs are public website content in the `project-images` bucket; plan and asset rows remain owner-only through `projects` RLS.
- No migration was edited or applied.

---

## 3. What was completed in this mission

1. **Added two focused stage-boundary tests** in `tests/image-authorization.test.ts`:
   - the stage returns `unauthorized` / `planner_authorization_missing` and makes zero provider calls when no authorization is supplied;
   - a plan changed after authorization returns `unauthorized` / `planned_assets_not_authorized` before any claim or provider call.

   These are source-level regression guards, not live provider tests.

2. **Documented the operator-owned INR evidence variables** in `.env.example`:
   - `MAVLY_USD_INR_RATE`
   - `MAVLY_USD_INR_RATE_SOURCE`
   - `MAVLY_USD_INR_RATE_CAPTURED_AT`

   They are non-secret. Missing or invalid values keep INR evidence unknown; they never become zero and never change credit accounting.

3. **Produced this report** with source/SQL proof, migration status, residual risks and human-run actions.

No image stage logic, model catalog, SQL, storage policy or credit code was changed.

---

## 4. Before / after execution path

```plantuml
@startuml MavlyImageAuthorityChain
title Planner-controlled image path — enforced before the paid call

actor User
participant "run-agent" as Run
participant "Planner" as Planner
participant "images/authorization.ts" as Bind
participant "authorize_image_plan" as AuthRPC
participant "consume_image_authorization" as ConsumeRPC
participant "images/service.ts" as Stage
participant "claim_image_asset" as ClaimRPC
participant "OpenRouter /images" as ImageAPI
database "project-images bucket" as Storage
database "image plan/asset rows" as DB
participant "coding batch prompt" as Coder

group BEFORE — audit finding
  User -> Run: prompt
  Run -> Planner: image addendum
  Planner --> Run: decision + assets
  Run -> Bind: parse + bind
  Run -> AuthRPC: record
  Run -> Stage: plan
  note right of Stage
    Path was implemented in source, but the
    authorization test file did not prove
    the paid stage would refuse a changed
    or absent authorization.
  end note
end

group AFTER — source path with this mission's guards
  User -> Run: prompt
  Run -> Planner: bounded addendum (backend ceiling stated)
  Planner --> Run: imagesRequired, category, style, reason, assets
  Run -> Bind: parse, derive decision id, bind project/run/model
  Bind --> Run: authorization or explicit invalid code
  Run -> AuthRPC: durable authorize
  AuthRPC --> Run: authorized / idempotent duplicate
  Run -> ConsumeRPC: consume exact decision id
  ConsumeRPC --> Run: consumed (resume-safe)
  Run -> Stage: runImageStage(plan + authorization + deadline)
  Stage -> Stage: check project/run/model and exact asset set
  Stage -> ClaimRPC: claim each asset before payment
  ClaimRPC -> DB: require consumed authorization containing asset key
  Stage -> ImageAPI: FLUX 3 Klein, b64_json only
  ImageAPI --> Stage: bytes + provider cost or failure
  Stage -> Storage: validate bytes, upload
  Stage -> DB: complete / fail / finish with truthful state
  Stage --> Run: only persisted URL references
  Run -> Coder: image block with ready URLs only
  note right of Stage
    Missing or changed authorization =>
    unauthorized, zero provider calls.
    Timeout stays unknown cost; no fake zero.
  end note
end

@enduml
```

---

## 5. Exact model and endpoint proof

| Contract | Exact value / proof |
|---|---|
| Model catalog | `src/lib/ai/image-models.ts` — single entry `black-forest-labs/flux-3-image-klein`. |
| Selector behavior | `MAVLY_IMAGE_MODEL` selects only from that catalog; an unknown value resolves to the locked model and is never forwarded. |
| Endpoint | `src/lib/ai/openrouter-images.ts` — fixed `https://openrouter.ai/api/v1/images`. |
| Request shape | `model`, `prompt`, `aspect_ratio`, `n: 1`, `response_format: "b64_json"`, plus validated `resolution` / `output_format`. |
| Response policy | Base64 bytes only; URL-only responses are refused; PNG/JPEG signatures and size caps are enforced. |
| No chat image call | The chat-completions boundary in `src/lib/ai/openrouter.ts` contains no image generation path. |
| Ratios / resolutions | `IMAGE_PLAN_ASPECT_RATIOS` and `IMAGE_PLAN_RESOLUTIONS`; migration 92 widens the SQL constraint to FLUX 3's 16 ratios. |

The API contract was checked from published documentation. No paid generation was performed, so live acceptance and image quality are **NOT VERIFIED**.

---

## 6. Source and SQL proof

| Claim | Proof |
|---|---|
| Planner receives an explicit decision requirement | `src/lib/images/prompt.ts` (`plannerImageAddendum`) appended to the planner prompt in `src/lib/ai/agent.ts`. |
| Decision is parsed and bounded | `src/lib/images/authorization.ts` (`parsePlannerImageDecision`) — rejects contradictions, chain-of-thought-shaped reasoning and invalid assets. |
| Identity is derived, not trusted | `src/lib/images/authorization.ts` (`bindPlannerImageAuthorization`) — SHA-256 decision id from trusted project/run/model/time; claimed ids are compared, never accepted as authority. |
| Run-side authority gate | `src/lib/mavly/run-agent.ts` — `authorizeImagePlan(...)` then `consumeImageAuthorization(...)` before `runImageStage(...)`. |
| Stage refuses unauthorized work | `src/lib/images/service.ts` — checks missing decision, project/run/model scope, model match and exact authorized asset set before any claim. |
| Claim requires consumed authorization | `supabase/migrations/92_planner_image_authorization.sql` — replacement `claim_image_asset` checks `status = 'consumed'`, `images_required` and `p_asset_key = any(asset_keys)`. |
| One authorization per run | Same migration — unique `(project_id, run_id)` and idempotent same-decision consume; a different decision id is refused as duplicate. |
| Durable plan/assets | `supabase/migrations/33_project_image_assets.sql` — `project_image_plans`, `project_image_assets`, owner-checked sync/claim/complete/fail/finish RPCs and public `project-images` bucket. |
| Storage path | `src/lib/images/asset-store.ts` — server-derived `<project_id>/<run_id>/<asset_key>.<ext>`; no provider URL is fetched. |
| Cost evidence | `src/lib/images/cost.ts` → `src/lib/credits/accounting.ts`; `record_image_asset_inr_cost` in migration 92. |
| Marker | `project_image_schema_version()` returns `92`. No TypeScript caller was found; runtime gating relies on RPC absence and fail-closed errors. |

---

## 7. Security, failure isolation and truthfulness

- A missing, expired, revoked or scope-mismatched authorization prevents a provider call.
- A plan changed after authorization is refused wholesale rather than partially executed.
- Asset claims are database-claimed before payment, so retries and concurrent workers cannot generate the same asset twice.
- Ready rows are reused; `cache_key` supports deterministic reuse.
- Timeout, network, transient and unknown failures are recorded as uncertain with NULL cost where unknown.
- A definite configuration/auth/content refusal may be known-zero; it is never used to hide a possible paid attempt.
- Provider bytes that were paid for but failed upload or completion are recorded as spend and are **not** marked ready.
- One asset exception does not abort other assets or the website run.
- Unavailable assets are named to the coder; only persisted URLs are supplied. No broken or invented URL is presented as ready.
- No raw provider secret, authorization header or webhook body is logged by this path.

### Documented residual

Migration 92 grants the authorization RPCs to `authenticated` owners and stores the canonical hash supplied by the trusted server. It does not itself recompute Planner origin from a signed model transcript. Therefore “Planner-only authority” is **IMPLEMENTED** in the application pipeline and enforced at the claim layer, but only **PARTIALLY IMPLEMENTED** as a database-level proof of origin. This is self-only and is reported rather than disguised.

---

## 8. Cost accounting

- One normalized actual AI cost between ₹0.30 and ₹0.35 remains one credit. That rule belongs to the unchanged credit foundation.
- Image generation has **no credit price, reservation, charge, refund or settlement**.
- `actual_cost_inr_paise` and related columns are evidence only; migration 92 explicitly documents this.
- Unknown provider cost remains unknown. No estimated rate is invented; FX values are operator-owned and captured with source and timestamp.
- The standalone `/images/generate` route returns bytes to the caller, persists nothing and is unbilled. It is not part of the Planner stage.

---

## 9. Tests added / tests executed

| Test file | Added coverage |
|---|---|
| `tests/image-authorization.test.ts` | Stage makes no provider call without authorization; changed plan is refused before claim/provider call. |

Existing focused suites inspected but not executed:

- `tests/image-planning.test.ts` — persistence before payment, claim/reuse, failure, timeout, cancel, partial and deferred assets;
- `tests/image-generation.test.ts` — locked model, endpoint shape, byte validation, URL-only refusal, retry and redaction;
- `tests/image-generation-limits.test.ts` — best-effort standalone route windows;
- `tests/inr-credit-accounting.test.ts` — INR quantum, provenance, service-role-only recorder, unknown cost handling.

**Tests executed:** **NOT RUN**.  
**Typecheck / lint / build / migrations / live provider / Storage / end-to-end run:** **NOT RUN**.

---

## 10. Migration status and blockers

| Migration | Status | Blocker |
|---|---|---|
| 33 — project image assets | **PARTIALLY IMPLEMENTED / NOT VERIFIED** | SQL present; no applied evidence in this mission. |
| 92 — Planner image authorization | **BLOCKED** | Repository evidence says not applied. Without it the stage fails closed and generates nothing. |
| Marker 92 check | **NOT IMPLEMENTED** | `project_image_schema_version()` exists in SQL but has no TypeScript preflight caller. Runtime relies on RPC errors. |

Other blockers:

- Live OpenRouter image acceptance, byte format, resolution and reported cost are **NOT VERIFIED**.
- Real Storage bucket policies, public URLs and owner RLS are **NOT VERIFIED**.
- The database-level Planner-origin proof remains partial as described above.
- FX evidence variables must be operator-supplied; missing values are not an error and do not become zero.

---

## 11. Live validation status

- Live migration 92 schema: **NOT VERIFIED**.
- Live RLS / RPC / Storage: **NOT VERIFIED**.
- Real FLUX generation and provider cost: **NOT VERIFIED**.
- Real durable image stage inside a run: **NOT VERIFIED**.
- End-to-end website with ready image URLs: **NOT VERIFIED**.
- Credit ledger changed by imagery: **NOT IMPLEMENTED** by design.

No production-readiness claim is made.

---

## 12. Exact files modified or added in this mission

Modified:

- `tests/image-authorization.test.ts`
- `.env.example` (non-secret INR evidence variables only)

Added:

- `docs/roadmap/MAVLY_IMAGE_GENERATION_INTEGRATION_REPORT.md`

Not modified:

- `src/lib/images/*` stage logic
- `src/lib/ai/openrouter-images.ts`
- `src/lib/ai/image-models.ts`
- any file under `supabase/migrations/`
- credit, payment or pricing code
- the standalone image route

---

## 13. Manual actions required

1. Human operator applies migration **33** first, then **92**, after staging verification. Do not apply migrations from an agent run.
2. Verify:
   - `project_image_authorizations` exists with owner SELECT and no authenticated writes;
   - `project_image_schema_version()` returns `92`;
   - FLUX 3 aspect-ratio constraint contains the 16 approved values;
   - `claim_image_asset` refuses an asset without a consumed authorization.
3. Set the image flags and server-only provider key in the operator environment. Set the three INR evidence variables only with a real captured rate and source.
4. Run the human-run checks (`npm test`, typecheck, lint, build) outside this mission.
5. Exercise one bounded staging project where the Planner requires no images and confirm zero provider calls; then one where it requires an image and confirm authorize → consume → claim → generate → upload → complete.
6. Confirm the coding prompt contains only ready persisted URLs and that the credit ledger shows no image debit.
7. Decide whether the standalone `/images/generate` route should remain available; if strict “only the Planner stage reaches the image provider” becomes a requirement, it needs a separate product decision.

---

## Final declaration

The image integration is **PARTIALLY IMPLEMENTED** in source with a complete application-path authority chain and truthful failure handling, but **BLOCKED** for live use until migration 92 is applied and **NOT VERIFIED** against Supabase, Storage or OpenRouter. This mission added focused regression guards and operator configuration documentation; it did not alter the stage, model, SQL, credits or any live system.
