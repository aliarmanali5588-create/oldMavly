# Two-Model AI Architecture — Audit & Consolidation

**Date:** 2026-11-13
**Status:** Historical audit. The current engineering model is the canonical
`deepseek/deepseek-v4.1-flash`; the Claude evidence in section 5 records what was
verified on the audit date and is not a current model claim.

At the time of this audit Mavly ran exactly two AI models. This document records the audit that
established that, the root causes it found, what changed, and the evidence that
both models are genuinely connected.

---

## 1. The locked architecture

| Category | Model | Slug | Adapter |
| --- | --- | --- | --- |
| Image generation | FLUX 3 Image Klein | `black-forest-labs/flux-3-image-klein` | `src/lib/ai/openrouter-images.ts` |
| Engineering & coding | DeepSeek V4.1 Flash (current) | `deepseek/deepseek-v4.1-flash` | `src/lib/ai/openrouter.ts` |

Both are served through OpenRouter, the only integrated provider. There is no
third model, no additional agent, and no fallback.

---

## 2. Audit findings (root causes)

### 2.1 No single source of truth for the active model list

The model identity lived in three places that could drift: `src/lib/ai/models.ts`
(engineering), `src/lib/ai/image-models.ts` (image), and — critically — the admin
UI, which carried its own hardcoded list. Nothing failed when they disagreed,
which is why the dashboard could show five models while the pipeline ran one.

**Fix:** `src/lib/ai/registry.ts` is now the only module that states what Mavly
runs. Every admin surface and route derives its list from it. The registry is
client-safe (no `process.env`, no server-only import) so a client component can
render it directly.

### 2.2 The admin dashboard rendered fabricated telemetry

`src/app/adminsh/components/mockData.ts` held a four-model catalog — DeepSeek
V4.1 Flash, Claude 3.5 Sonnet, Gemini 1.5 Pro, GPT-4o — with invented request
counts, token volumes and rupee costs, and the dashboard rendered them as live
data. This was simultaneously a fabricated metric and an advertisement for models
outside the architecture.

**Fix:** the mock model catalog is deleted. The demo variant of the AI panel now
names the two real models from the registry and states plainly that no telemetry
exists on that render. A plausible fake was judged worse than an honest empty
state.

### 2.3 Image generation had no admin telemetry at all

`project_runs` carried engineering tokens and provider cost, so the engineering
half of the dashboard was real. Image usage lives in `project_image_assets`
(migration 33) and had **no admin aggregate** — which is *why* the mock data was
there. There was no honest way to fill that space.

**Fix:** migration `67_admin_image_usage.sql` adds one read-only aggregate over
the rows migration 33 already writes. It adds no table, no column and no write
path. It returns images and provider-reported cost and deliberately returns **no
token figures**, so no caller can add them to Claude's totals and present the sum
as one metric.

### 2.4 Marketing copy still advertised a retired model

`/features`, `/integrations` and `/changelog` named DeepSeek V4.1 Flash as the
current generation model.

**Fix at the time:** `/features` and `/integrations` named Claude Opus 5.5. The changelog
keeps the historical DeepSeek release (it did ship) but marks it superseded and
adds a `v2.6.0` entry describing this consolidation.

### 2.5 Model access was a static boolean, not a provider fact

`ENGINEERING_MODEL.verified` was a hardcoded `false`, so generation was
fail-closed on a value that could never become true without a code change. It
also conflated two different questions: *is this key alive* and *may this account
use this exact model*.

**Fix:** `src/lib/ai/provider-model-check.ts` asks OpenRouter's authenticated,
non-generation per-account model listing (`/api/v1/models/user`) for the exact
approved id. The answer is a **status**, not a boolean — `not_configured`,
`unauthorized`, `rate_limited`, `unavailable`, `provider_error`, `unreachable`,
`malformed` and `available` are eight different operator problems with eight
different fixes. Collapsing them into `false` is what makes a fail-closed system
undiagnosable.

### 2.6 Two defects introduced by the verification work (found and fixed here)

Both were caught during review of the uncommitted work, not by a test.

**Defect A — the worker gate stopped generation on every non-Railway runtime.**
`railwayGenerationRuntimeId()` returns `null` on any runtime that is not the
Railway worker. The gate computed
`verificationRecorded = runtimeId !== null && await record(...)` and returned
`unavailable` when it was false — so a local, Vercel or test worker would refuse
to claim any job. The record is a Railway duty because the admin Settings page
reads it to explain *that* runtime's entitlement. Fixed by scoping the record
write and its failure return inside `if (runtimeId !== null)`; the live
`modelAccess` check remains the gate on every runtime.

**Defect B — an uncached 8-second network call on every provider attempt.**
`chatCompletion()` runs once per provider attempt and a single run makes many.
Calling the uncached check there added an 8-second round trip to each attempt and
turned a transient listing failure into a failed generation. Fixed with
`cachedOpenRouterModelAccess()`, which caches per credential fingerprint for 60 s
and shares one in-flight request across concurrent callers. A rotated key
invalidates the cached verdict. This is a cache of the same question, not a model
fallback: a failed check still fails the request.

---

## 3. Routing guarantees

- **All image generation** resolves through `resolveImageModel()` →
  `black-forest-labs/flux-3-image-klein`. `MAVLY_IMAGE_MODEL` is a *selector over
  the catalog*, not a way to inject a slug; an unregistered value resolves to the
  locked default rather than being forwarded.
- **The planner is the only role that can authorize an image** (migration 92). A
  generation run must hold a consumed, run-bound authorization before the image
  stage can claim an asset; no other agent has a path to the provider.
- **All engineering work** resolves through `resolveModel()` →
  `deepseek/deepseek-v4.1-flash`. A stale persisted id, a client-supplied id or a
  retired tier is refused before any network call.
- **No silent fallback.** A failed model returns a recorded error. There is no
  branch that substitutes another model.

---

## 4. Telemetry

| Model | Source | Tokens | Provider cost |
| --- | --- | --- | --- |
| DeepSeek V4.1 Flash (current) | `project_runs` | yes (prompt/completion/total) | when reported |
| FLUX.2 Klein 4B | `project_image_assets` via `admin_image_usage` | **not applicable** | when reported |

Zero and unknown are never merged. A row whose `cost_known` is false is counted
as unknown, not `$0.00`. Where no cost was reported the UI shows `N/A`.

Historical usage rows recorded under a retired model id are **kept and labelled
legacy** — dropping them would under-report usage, presenting them as current
would misstate the architecture.

---

## 5. Historical live verification (2026-11-13)

Both models were called directly against OpenRouter with the deployment's
server-only key. No key material is reproduced here.

**FLUX.2 Klein 4B** — `POST /api/v1/images`
- HTTP 200, one image returned (`b64_json`, `image/jpeg`, 104,124 bytes)
- Provider usage: 4,112 total tokens, `cost: 0.014` USD
- Authentication, prompt transmission, image response handling confirmed

**Claude Opus 5.5** — `POST /api/v1/chat/completions` (non-streaming)
- HTTP 200, `model` echoed as `anthropic/claude-opus-5.5`
- Content `"OK"`, `finish_reason: stop`
- Provider usage: 18 prompt + 4 completion = 22 tokens, `cost: 0.000152` USD
- Authentication, exact-model routing, token reporting confirmed

---

## 6. Migrations

| Migration | Purpose | Required for |
| --- | --- | --- |
| `67_admin_image_usage.sql` | Read-only image aggregate | Image telemetry on the dashboard and AI Usage page |
| `68_engineering_model_verification.sql` | Fixed-model verification record + service-role writer + authenticated reader | Production model-status gating (historical constraint; superseded by 86) |
| `86_canonical_engineering_model_request_usage.sql` | Canonical engineering-model gate and per-request OpenRouter response/generation/provider/usage reporting | Current production model gating and request-level diagnostics |

These are additive and non-destructive. Without 67 the image figures report
`available: false` and the UI says "not installed" rather than showing a zero.
Without 86 (after 68/69) the canonical production admission gate fails closed
with `MIGRATION_REQUIRED`.

---

## 7. Known limits

- **No live end-to-end generation run was executed.** The two provider calls
  above prove authentication, exact-model routing and response handling. They do
  not exercise a full website or Android generation pipeline, the durable worker,
  or a published app.
- **The Railway worker's own credential is unverified from here.** The
  verification record exists so that runtime can report its entitlement; the
  authenticated `/api/internal/generation-worker/provider-check` route is how an
  operator reads it per runtime.
- **Image tokens are not text tokens.** The image API returns prompt/completion
  counts describing image tokens. Mavly does not present them as a text-token
  metric.
