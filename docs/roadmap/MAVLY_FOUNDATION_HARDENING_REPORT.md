# Mavly — Foundation Hardening & Planner-Controlled FLUX Image Integration

**Date:** 2026-11-29
**Verdict:** **PARTIALLY IMPLEMENTED — BLOCKERS DOCUMENTED**
**Why not "implemented":** migration 90/91 (prior mission) and migration **92** are not applied,
no provider or database call was executed, and one requested item (per-image credit ledger
charges) is a deliberate, documented conflict with the existing billing contract.

---

## 1. Architecture (after this change)

```
┌──────────────────────────────────────────────────────────────────────────────┐
│ EXISTING GENERATION ENGINE  (unchanged, the only generator)                  │
│  launch/admission ─► project_runs (queue, lease, fencing, retry)             │
│        │                                                                     │
│        ▼                                                                     │
│  run-agent.ts ──► agent.ts (Planner call) ──► OpenRouter chat completions     │
│        │                 │                                                   │
│        │                 └─ manifest { files, imagesRequired, assets, … }    │
│        │                                                                     │
│        ├── prepareImageStage ─────────────────────────────────────────────┐  │
│        │     1. parsePlannerImageDecision (pure validation)               │  │
│        │     2. bindPlannerImageAuthorization (project+run+model, digest) │  │
│        │     3. authorize_image_plan   → project_image_authorizations     │  │
│        │     4. consume_image_authorization (ONE atomic transition)       │  │
│        │     5. runImageStage ─────────────────────────────────────────┐  │  │
│        │           sync_image_plan → claim_image_asset (needs consumed  │  │  │
│        │           authorization for THIS asset key)                   │  │  │
│        │           → FLUX adapter → validate bytes → Storage → complete │  │  │
│        │           → INR evidence (no ledger write)                     │  │  │
│        ▼                                                               │  │  │
│  code batches (existing) ◄── only persisted public asset URLs ─────────┘  │  │
└───────────────────────────────────────────────────────────────────────────┘  │
                                                                              │
┌─────────────────────────────────────────────────────────────────────────────┘
│ PLANNER-ONLY AUTHORITY
│   Planner    → may decide + authorize images
│   Architect  → may review requirements; cannot authorize
│   Coders     → receive URLs only; no provider credential, no import path
│   Reviewer   → may review usage; cannot authorize
│   Tester     → may test failure handling; cannot authorize
└─────────────────────────────────────────────────────────────────────────────
```

The image engine is **not** a second generation engine: it is one bounded stage inside the
existing durable run, with its own durable rows, and it never writes `project_files`.

## 2. Model replacement

| Item | Before | After |
| --- | --- | --- |
| Model id | `black-forest-labs/flux.2-klein-4b` | `black-forest-labs/flux-3-image-klein` |
| Aspect ratios | 1:1, 4:3, 3:4, 16:9, 9:16, auto | 21:9, 2:1, 16:9, 3:2, 7:5, 4:3, 5:4, 1:1, 4:5, 3:4, 5:7, 2:3, 9:16, 1:2, 9:21, auto |
| Resolution | not supported | 768 / 1K / 1.5K / 2K / 4K (default 1K) |
| Output format | provider-decided, not sent | `jpeg` / `png`, sent explicitly |
| `response_format` | implicit | pinned `b64_json` |
| Price floor | $0.007/image | $0.008/image (estimate only) |
| Endpoint | `POST /api/v1/images` | `POST /api/v1/images` (unchanged) |

Verified against OpenRouter's model page and endpoint record on 2026-11-29. Text-model routing
was not touched; the image catalog remains separate from `models.ts`, and the adapter refuses
any unregistered slug.

## 3. Planner authorization (the security boundary)

- `src/lib/images/authorization.ts` defines the decision contract: `imagesRequired`,
  `websiteCategory`, `visualStyle`, `brandGuidelines` (≤12), `reasoningSummary` (≤600),
  assets (id, purpose, description via prompt, ratio, **resolution**, priority, placement,
  required/optional). It rejects a decline that lists assets and an approval that lists none.
- `plannerDecisionId` is **derived** over `(project, run, model, authorized asset keys)`.
  A model-supplied id is compared and refused on mismatch; a malformed id is refused.
- A claimed `project_id`/`run_id` that is not the real one is `authorization_scope_mismatch`.
- `reasoningSummary` is refused if it looks like a chain-of-thought transcript.
- Migration 92 stores the record (`project_image_authorizations`), enforces the same
  consistency in SQL, and exposes:
  - `authorize_image_plan` — idempotent for the identical decision; refuses a different one
    (`AUTHORIZATION_DUPLICATE`), a consumed/revoked one, or a wrong-run scope;
  - `consume_image_authorization` — the single `authorized → consumed` transition with TTL;
  - `revoke_image_authorization`.
- `claim_image_asset` now **requires** a consumed authorization whose `asset_keys` contain the
  requested asset. This is the database half of "coding agents cannot call FLUX": even a
  caller that reached the RPC by another route gets `null`.
- With migration 92 absent, the run reports `authorization_unavailable` and generates nothing.
  It never degrades to un-authorized generation.

## 4. Reliability and recovery

| Invariant | How it is held |
| --- | --- |
| Refresh/close/network loss must not cancel a run | Unchanged: runs are backend-owned; the browser abort signal is not the run's lifetime. |
| Stop must be durable | Unchanged: `cancellation_requested_at` + fences; the image stage awaits `assertRunnable` before each claim. |
| Duplicate submissions must not duplicate runs | Unchanged admission/idempotency; image authorization is additionally unique per run. |
| A stale worker must never overwrite a newer one | Unchanged run lease fencing; image claim is attempt-bounded and 5-minute stale-claim reclaimable. |
| Cancelled runs must not become successful | Unchanged terminal writes; the image stage records `cancelled` and leaves rows pending. |
| Failed generation must preserve work | Unchanged checkpoints/snapshots; image rows persist independently. |
| Resume continues the same logical run | Resume re-derives `imagesRequired: true`, re-records and consumes a fresh authorization for the same run, and reuses ready assets. |
| Image work must not bypass the run lifecycle | The stage runs inside the run; it creates no run and writes no project file. |

A crash between a paid provider call and the completion write leaves the row `generating`;
after five minutes it is claimable again and the upload path is deterministic/`upsert`, so a
retry overwrites the same object instead of duplicating it.

## 5. Failure isolation

- Provider timeout / 429 / 502 / 503 → bounded retry (unchanged), then `failed`.
- Provider unavailable, invalid base64, wrong signature, oversized → `failed`, never `ready`.
- Storage failure → `failed` **with the provider cost recorded** so a failed upload cannot
  look free.
- One asset's exception cannot abort the stage (`handleOne` wrapper).
- The website still generates: missing placements are named in the coding prompt and rendered
  as placeholders; no broken URL is ever inserted.
- `retryable_failed` vs `permanent_failed` is a pure projection (`src/lib/images/lifecycle.ts`)
  over stored facts, so no historical enum was rewritten.

## 6. Cost and billing

- Per attempt: provider-reported USD (`actual_cost_usd`, `cost_known`), unchanged.
- Per attempt: INR evidence (`actual_cost_inr_paise`, `fx_rate_micros`, `fx_source`,
  `fx_captured_at`) via migration 92's fill-once RPC, computed with
  `src/lib/credits/accounting.ts` (`normalizeProviderCost`).
- The rate must come from the operator: `MAVLY_USD_INR_RATE`,
  `MAVLY_USD_INR_RATE_SOURCE`, `MAVLY_USD_INR_RATE_CAPTURED_AT`. Missing → INR unknown,
  never zero, never an assumed rate.
- A single unknown attempt makes the run's INR total unknown (`summarizeImageCost`).
- **No credit ledger write.** ⚠️ **Documented conflict:** the mission asked for FLUX cost to be
  included in the existing credit ledger. `AGENTS.md` states there is no image credit price
  and that adding one would be a new charging policy; the §0.35/credit rule also needs a
  product decision about whether an image is charged at all. Implementing it would change a
  production billing contract, so it was **not** done. The evidence path is in place, so a
  future migration can settle it without re-measuring anything.

## 7. Security implications

- `OPENROUTER_API_KEY` remains server-only; no new `NEXT_PUBLIC_` variable.
- Coding roles never import `openrouter-images.ts` and never receive the key.
- The authorization is validated server-side and bound to a durable row; role labels in a
  prompt are irrelevant.
- RLS: the new table is SELECT-only for its owner; every write is a SECURITY DEFINER RPC that
  re-checks `(project_id, user_id)` or trusts `service_role`.
- Prompts and asset ids are bounded; page paths reject schemes, traversal, query/fragment.
- Concurrency/attempt/count/spend ceilings are backend-owned; a planner cannot raise them.
- Assets stay in the public-read `project-images` bucket at unguessable paths; rows remain
  owner-only.

## 8. Files added / modified

**Added**

- `src/lib/images/authorization.ts`
- `src/lib/images/authorization-store.ts`
- `src/lib/images/lifecycle.ts`
- `src/lib/images/cost.ts`
- `supabase/migrations/92_planner_image_authorization.sql`
- `tests/image-authorization.test.ts`
- `docs/roadmap/MAVLY_FOUNDATION_AND_IMAGE_ENGINE_AUDIT.md`
- `docs/roadmap/MAVLY_FOUNDATION_HARDENING_REPORT.md`

**Modified**

- `src/lib/image-generation-options.ts` — widened ratios, resolution tiers.
- `src/lib/ai/image-models.ts` — new locked model, resolutions, request validation.
- `src/lib/ai/openrouter-images.ts` — sends `resolution`, `output_format`, `response_format`.
- `src/lib/ai/registry.ts` — label/comment.
- `src/lib/images/policy.ts` — `defaultResolution`, resolution enum export, new price floor.
- `src/lib/images/manifest.ts` — `resolution`, deterministic `cacheKey`, validation.
- `src/lib/images/store.ts` — sync payload fields, claim resolution/cache key, cache-key
  reuse lookup, INR evidence RPC.
- `src/lib/images/service.ts` — authorization enforcement, resolution, cache reuse, INR.
- `src/lib/images/prompt.ts` — decision-shaped planner addendum (no chain-of-thought).
- `src/lib/ai/agent.ts` — parses the decision into the manifest; keeps claimed ids for audit.
- `src/lib/mavly/run-agent.ts` — authorize → consume → stage; resume reconstruction.
- `tests/image-generation.test.ts`, `tests/image-planning.test.ts`, `tests/model-registry.test.ts`.
- `AGENTS.md`, `MAVLY_CLEAN_BASELINE.md`, `docs/architecture/{two-model-ai-architecture,phase-12-image-planning}.md`,
  one admin mock payload string.

## 9. Test status

| Suite | Status |
| --- | --- |
| `tests/image-authorization.test.ts` (new, 11 tests) | **TESTS ADDED — NOT RUN** |
| `tests/image-generation.test.ts` (updated) | **TESTS ADDED — NOT RUN** |
| `tests/image-planning.test.ts` (updated) | **TESTS ADDED — NOT RUN** |
| `tests/model-registry.test.ts` (updated) | **TESTS ADDED — NOT RUN** |
| `npx tsc --noEmit`, `npm run lint`, `npm test`, `npm run build` | **NOT RUN — prohibited for agents by `AGENTS.md`** |

The new tests are pure: no provider call, no database, no clock, no environment mutation
except the explicitly-passed FX fixture.

## 10. Remaining risks

1. **Migration 92 is not applied.** Until it is, the image stage fails closed with
   `authorization_unavailable`. This is intentional and is the only safe default.
2. **The SQL text is unexecuted.** The widened constraint loop, the `create or replace`
   function bodies and the new RPCs have not been run against Postgres.
3. **No live provider call.** The FLUX 3 request shape is derived from the published endpoint
   record; a real 200 body has not been observed in this repository.
4. **Entitlement unknown.** Model access for the account has not been proven; a 402/403 is
   surfaced as a recorded failure.
5. **`authorize_image_plan` trusts the caller's content.** It is owner/service-role-only and
   re-validates scope and shape, but an owner can still authorize their own plan (the same
   self-only residual already documented for migration 33). It cannot touch another project.
6. **The stage's price estimate is a floor**, so the count ceiling can admit more assets than
   the spend ceiling would at a higher real price. Real spend is the recorded provider cost.
7. **No UI** surfaces the authorization or the INR figure.

## 11. Production validation checklist

1. Apply migrations 90/91 (prior work), then apply **92** to staging.
2. Confirm `project_image_authorizations` exists, RLS is SELECT-only, and
   `project_image_schema_version()` returns 92.
3. Confirm the asset `aspect_ratio` constraint accepts `21:9` and `5:4` and the `resolution`
   check accepts `4K`.
4. With `MAVLY_IMAGE_PLANNING_ENABLED=1`, run one generation and verify:
   `authorize_image_plan` → `consumed`, `claim_image_asset` returns the resolution, the asset
   is `ready` with a Storage URL, and the coding prompt contains that URL.
5. Run a second generation with the same prompt/style and verify cache-key reuse (no provider
   call, `actual_cost_usd = 0`).
6. Verify `imagesRequired: false` produces no provider call and no asset rows.
7. Verify a second consume returns `null`, and a revoked/expired authorization produces no
   call.
8. Set the FX variables and verify `actual_cost_inr_paise` is filled once and never overwritten.
9. Unset the FX rate and verify the INR figure is unknown while the USD cost is still recorded.
10. Confirm a failed asset does not fail the run and that placeholders appear.
11. Confirm cancellation mid-stage records `cancelled` and leaves rows claimable.
12. Re-check `git diff` for the concurrent mission's files before merging.
