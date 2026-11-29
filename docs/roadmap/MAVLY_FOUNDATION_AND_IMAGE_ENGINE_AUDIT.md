# Mavly — Foundation & Image Engine Audit

**Date:** 2026-11-29
**Scope:** the existing generation engine, multi-agent orchestration, image path, storage, billing
and the requested FLUX model replacement.
**Status:** static inspection only. No test, lint, typecheck, build, server, browser or paid
provider call was executed (see `AGENTS.md`, "Non-negotiable verification policy").

---

## 1. What already existed (and was therefore NOT rebuilt)

| Capability | Where it lives | Audit finding |
| --- | --- | --- |
| Website/Android generation | `src/lib/mavly/run-agent.ts` → `src/lib/ai/agent.ts` → `src/lib/ai/provider.ts` → `src/lib/ai/openrouter.ts` | Single engine. `generateApp` is the only generator. |
| Durable queue + worker | `project_runs`, migrations 10/16/63/71, `src/lib/generation/worker.ts`, `workers/*` | Admission, leases, fencing, retry/backoff, dead letters, recovery all present. |
| Cancellation / resume | `cancel_generation_job`, `resume_generation_job`, `handoff_generation_job` (migration 36) | Cooperative cancellation; resume reuses verified checkpoints. |
| Idempotency | `create_generation_job` + project-scoped idempotency index; credits wrapper | Duplicate submission cannot create a second run. |
| Snapshots / restore | `project_snapshots`, `project_snapshot_files`, `src/lib/mavly/{snapshots,restore}.ts` | Pre-run baseline and post-run result; restore captures pre-restore state. |
| Credits (INR) | `src/lib/credits/*`, migrations 31/32/87 | Whole-credit bigint, append-only ledger, ₹0.35 quantum, `normalizeProviderCost`. **Prices generation runs only.** |
| Multi-agent orchestration | `src/lib/intelligence/*`, `src/lib/ai/agent-models.ts`, migration 90 | Planner-led roles with per-role model routing (added in the prior mission). |
| Image planning | `src/lib/images/*`, migration 33 | Planner proposes `siteType` + `images[]`; backend validates and approves; a bounded stage generates, uploads and persists. |
| Image provider adapter | `src/lib/ai/openrouter-images.ts` | Dedicated `/api/v1/images` client, not chat completions. |
| Image storage | `project-images` bucket (public read, unguessable path) | Path is server-derived `<project>/<run>/<asset>.<ext>`. |
| Image cost | `project_image_assets.actual_cost_usd` + `cost_known` | Provider-reported only; timeout stays unknown. No credit charge. |

## 2. The image flow before this change

```
planner JSON  ──► agent.ts::parseManifest
                     └─ validateImagePlan (structure, bounds, ratios)
                          └─ AgentManifest.images
run-agent.ts::prepareImageStage
    ├─ imagePlanningPolicyFor (flag/cohort/spend/count ceilings)
    ├─ validateImagePlan (re-validate)
    └─ runImageStage
          ├─ sync_image_plan        (project_image_plans + assets)
          ├─ findReusableImageAssets(reuse_key)
          ├─ claim_image_asset      (idempotent, attempt-bounded)
          ├─ generateImage          → OpenRouter /api/v1/images
          ├─ uploadImageAsset       → project-images bucket
          ├─ complete_image_asset   (ready only after bytes validated + stored)
          └─ finish_image_plan      (settles completed/partial/failed)
coding batch prompt ← only persisted public URLs
```

**Who decided images were needed:** the planner, implicitly, by returning an `images` array.
**Who created the prompts:** the planner. **Who called the provider:** only
`runImageStage` → `generateImage`. **Where bytes lived:** Supabase Storage, not E2B/tmp.
**How cost was recorded:** per asset, provider-reported USD, with `cost_known`.

## 3. Gaps found

1. **The decision was implicit.** A missing/contradictory answer had no explicit
   `imagesRequired`, so "no images" and "the planner forgot the field" were indistinguishable,
   and nothing durable recorded that the planner had authorized spend.
2. **Authority was not enforceable.** Any code path that could reach `runImageStage` could
   start a paid call. A prompt written by another role was indistinguishable from a planner
   decision. Nothing refused a replayed or re-scoped plan after a resume.
3. **No resolution control.** The retired model exposed no `resolution`, so every asset was
   generated at one implicit size.
4. **Reuse was planner-keyed only.** A reprompted identical visual was regenerated unless the
   planner happened to emit the same `reuse_key`.
5. **Failure states were coarse.** `failed` did not distinguish "worth another attempt" from
   "the provider refused".
6. **INR cost was absent.** Only `actual_cost_usd` was stored; there was no rupee figure, rate
   or rate source for an operator to audit.
7. **Migration 33's aspect-ratio constraint** covered the old six-value enum.

## 4. Old image-model references

`black-forest-labs/flux.2-klein-4b` appeared in: `src/lib/ai/image-models.ts` (the catalog),
`src/lib/image-generation-options.ts` (enum provenance comment), `src/lib/ai/openrouter-images.ts`
(contract comment), `src/lib/ai/registry.ts` (label + comment), `tests/image-generation.test.ts`,
`tests/image-planning.test.ts`, `tests/model-registry.test.ts`, `MAVLY_CLEAN_BASELINE.md`,
`AGENTS.md`, `docs/architecture/{two-model-ai-architecture,phase-12-image-planning,phase-10-token-harbor-provider}.md`
and one admin mock payload. All were reviewed; every one in an execution or assertion path is
updated (see the report's file list).

## 5. Constraints honoured during the audit

- No Totalum/hosted-builder backend was touched.
- No second generation engine, queue, or provider was introduced.
- The concurrent mission's uncommitted files (`run-agent.ts`, `page.tsx`, `ChatPanel.tsx`,
  `ThinkingStream.tsx`, `useRunResume.ts`, `run-progress.ts`, `i18n/en.ts`,
  `intelligence/*`) were preserved; edits to `run-agent.ts` were additive and surgical.
