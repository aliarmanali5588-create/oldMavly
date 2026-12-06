# Mavly Generation Engine Transformation Report

**Date:** 2026-12-06
**Mission:** unified generation-engine transformation (OpenHands + Railway Sandbox + 5-minute target)
**Verification policy:** Per `AGENTS.md`, this environment runs **no** tests, lint, typecheck, build, dev server, browser automation, SQL or migration. Every "passed" claim below is therefore **not applicable** unless explicitly stated as inspected. Nothing was deployed and no provider was called.

> **Status in one line:** the independent-engine boundary, provider-neutral contract, fail-closed routing, Railway sandbox adapter and instrumentation are **implemented and statically consistent**; OpenHands-in-production and Railway-for-builds are **blocked**; measured 5-minute performance is **not verified and not claimed**.

---

## 1. What existed before

- Generation ran inside `src/lib/mavly/run-agent.ts`, driven by the Railway worker
  (`workers/supervisor.mjs` → `/api/internal/generation-worker/tick`, one job per
  60 s tick, 240 s budget, 2/user and 8/global execution caps).
- The website pipeline was LLM + JSON batches; **no sandbox ran during generation**.
- Two optional sandbox subsystems existed: **E2B** for live preview
  (`e2b@2.62.0`) and **Vercel Sandbox** for verification/Android builds
  (`@vercel/sandbox@3.9.0`).
- An **experimental admin-only OpenHands + E2B benchmark** existed and is
  committed (`openhands-bench/`, `src/lib/openhands-bench/`,
  `src/app/api/adminsh/bench/`, `infra/e2b-openhands/`,
  `railway.openhands-bench.json`).
- The Phase 1 audit (`MAVLY_SANDBOX_AUDIT_PHASE_1.md`) established that the
  15-minute figure is dominated by sequential batches, the tick model and the
  240 s budget — **not** by sandbox cost — and that **no timing telemetry had
  been captured**.

## 2. What was implemented in this mission

### 2.1 Independent generation engine boundary (new)

`src/lib/generation-engine/`

| File | Purpose |
|---|---|
| `contract.ts` | Versioned (`2026-12-06.v1`) provider-neutral request/result; strict parse; `engineOutcomeIsSuccess` is the single success rule (files + install + build + runtime + health + cleanup). |
| `config.ts` | All-or-nothing, cohort-scoped, server-only config; diagnostics omit the token; empty cohort means *no* project. |
| `eligibility.ts` | Pure, fail-closed gate (flag, config, cohort, project type, framework, prompt). |
| `dispatch.ts` | Pure route decision; defaults to the existing platform pipeline; a refusal is never retried against the engine. |
| `client.ts` | Authenticated HTTP client; no blind submit retry; bounded polling; sanitises engine error text. |
| `telemetry.ts` | Emits the existing `generation.stage_timing` event with `engine.*` stages; never a prompt/file/token. |
| `index.ts` | Server-only barrel. |

The engine and the platform share only `contract.ts`, so OpenHands or a sandbox
provider can be replaced without changing Mavly.

### 2.2 Railway Sandbox evaluation (new, gated)

- `src/lib/sandbox/railway-config.ts` — explicit capability report. It states
  unconditionally that Railway has **no per-host egress allowlist** and **no
  deny-all-while-alive**, so `securityEquivalent` is always `false`. Enablement
  requires the exact acknowledgement `MAVLY_RAILWAY_SANDBOX_EGRESS_ACK=1`, and
  the token is a dedicated `MAVLY_RAILWAY_SANDBOX_TOKEN` (deliberately not the
  bare `RAILWAY_TOKEN` a host CLI may export, and distinct from the hosting
  `RAILWAY_API_TOKEN`).
- `src/lib/sandbox/railway-sandbox.ts` — adapter over the official `railway`
  SDK, dynamically imported so the package stays optional. It implements
  create/reconnect/upload/exec/readFile/destroy with deadlines and typed,
  non-forwarded errors, plus one bounded smoke test. It is **not registered** as
  a `VerificationProvider`, so it cannot enter the production verification path.
- Published cap (50 Hobby / 100 Pro per environment) is encoded so a caller can
  refuse rather than discover it in production.

### 2.3 Instrumentation

- `src/lib/observability/events.ts` gained two **additive** optional fields on
  `GenerationEventFields` (`exitCode`, `cleanupComplete`) so the engine's build
  and cleanup stages emit through the existing allowlist and sanitiser. No
  existing event, field or consumer changed.

### 2.4 Corrected defect in the experimental sidecar

- `openhands-bench/app/service.py` had an `IndentationError` in `preflight()`
  (a `try:` line indented one level too deep). Fixed with a one-line change; no
  behaviour or API changed. This is the only edit to the experimental work.

### 2.5 Tests and documentation

- `tests/generation-engine.test.ts` — pure `node:test` coverage for the contract,
  config, eligibility, dispatch and Railway capability/acknowledgement rules.
  **Written and run: 17/17 pass** (see `MAVLY_GENERATION_ENGINE_VALIDATION_REPORT.md`).
- `docs/architecture/generation-engine.md`, `docs/runbooks/generation-engine.md`.
- `.env.example` and `docs/ENVIRONMENT_VARIABLES.md` updated with the new,
  server-only variables.

## 3. What was reused vs newly developed

**Reused (no reimplementation):**
- OpenHands SDK boundary, E2B workspace/executors, FastAPI supervisor process
  model and measurement code in `openhands-bench/`.
- The existing `generation.stage_timing` event stream and redaction allowlist.
- The existing `SandboxAdapter` vocabulary (`boundOutput`, `sandboxError`,
  `SandboxExecution`).
- Existing queue, ownership, RLS, credits and persistence — untouched.

**Newly developed:**
- The versioned engine contract and its single success authority.
- Fail-closed config/eligibility/dispatch and the authenticated client.
- Railway capability/config/adapter and the explicit egress acknowledgement.
- The additive telemetry fields.

## 4. Files changed

```
 M .env.example
 M docs/ENVIRONMENT_VARIABLES.md
 M openhands-bench/app/service.py
 M src/lib/observability/events.ts
?? src/lib/generation-engine/{contract,config,eligibility,dispatch,client,telemetry,index}.ts
?? src/lib/sandbox/railway-config.ts
?? src/lib/sandbox/railway-sandbox.ts
?? tests/generation-engine.test.ts
?? docs/architecture/generation-engine.md
?? docs/runbooks/generation-engine.md
```

No migration was written: the implemented boundary stores nothing new, and the
Railway adapter is not registered, so no `provider` constraint needs widening
yet. Widening `project_verifications.provider` (migration 17/19 constrain it to
`vercel`/`e2b`) is a **future** step and is documented as such, not silently
prepared.

## 5. Which integrations are operational

| Integration | State |
|---|---|
| Platform generation (existing pipeline) | **Operational, unchanged** |
| Engine contract/config/dispatch/client | **Implemented**, reachable only when configured and cohort-eligible |
| OpenHands executor | **Experimental**, not production-validated |
| Railway sandbox adapter | **Implemented, gated**, not registered |
| E2B preview | **Operational (existing), not exercised here** |
| Vercel verification/build | **Operational (existing), not exercised here** |
| Database / credits / payments / RLS | **Untouched** |

## 6. Tests

Validation was subsequently run on the human developer's explicit instruction;
see `MAVLY_GENERATION_ENGINE_VALIDATION_REPORT.md` for the raw results.

| Category | Result |
|---|---|
| Unit tests (`tests/generation-engine.test.ts`) | **PASS — 17/17** (run 2026-12-06) |
| Full suite vs. clean `HEAD` baseline | **No regressions** — identical 133 pre-existing failures both sides |
| Typecheck (`tsc --noEmit --skipLibCheck`) | **PASS — exit 0** |
| Lint (changed files) | **PASS — exit 0** |
| Python sidecar syntax (`ast.parse`) | **PASS — 12/12 files** |
| Provider adapter tests (live Railway/E2B) | **NOT RUN** — no credentials |
| OpenHands integration tests | **NOT RUN** — experimental service not started |
| Security/isolation, timeout, cancellation | **NOT RUN** |
| Concurrent generation, end-to-end | **NOT RUN** |
| Build (`next build`) | **NOT RUN** (human-run per `AGENTS.md`) |

The 133 full-suite failures are pre-existing and unrelated; they exist unchanged
at `HEAD` in a clean worktree. **No live provider, sandbox or end-to-end
generation behaviour is claimed as verified.**

## 7. Measured performance

**None.** No run was executed and no telemetry was captured. The repository's
own baseline document contains illustrative, not measured, numbers. The
5-minute target is **not achieved, not disproven, and not measurable from this
work**. The design removes two structural penalties (the per-tick job boundary
and the one-stage-per-tick verification machine) *when* the engine is enabled
and a provider with native command timeouts is used; that is a design claim, not
a measurement.

## 8. Cost

**Not measurable.** The engine is not metered, no provider was called, and Mavly
has no sandbox-cost table. Published list rates are the only inputs; per-run
spend remains unknown. Cost is reported as unknown, never zero.

## 9. Acceptance criteria — honest status

| Criterion | Status |
|---|---|
| Independent generation engine architecture | **Implemented** (boundary + contract + routing) |
| OpenHands integrated into the actual generation path | **Blocked** — not wired; experimental executor unvalidated; no live credentials/runtime |
| Railway Sandbox implemented/verified, or documented blocker | **Partially implemented**; **blocked** for builds by the egress-policy gap |
| Existing Mavly integrations preserved | **Implemented** — no production path changed |
| Generation orchestration optimized | **Designed, not enabled/measured** |
| Confirmed bottlenecks addressed | **Partially** — structural levers designed; sequential batching replaced only inside the unverified engine |
| Detailed performance instrumentation operational | **Implemented (schema)**; no samples |
| Secure isolated execution verified | **Not verified** |
| Failure recovery verified | **Not verified** |
| Build/runtime verification operational | **Existing path unchanged**; engine path unverified |
| Regression tests pass | **No regressions** — full suite matches the `HEAD` baseline; 17 new engine tests pass. 133 pre-existing failures remain (unrelated) |
| Representative end-to-end tests pass | **Not run** |
| Actual performance benchmark | **Unavailable** |
| Cost analysis | **Unavailable — missing data identified** |
| Rollback strategy tested | **Designed; not executed** (rollback is config-only) |
| Complete technical documentation | **Delivered** (this report + architecture + runbook) |

**Final status: PARTIALLY IMPLEMENTED — BLOCKED on OpenHands-in-production and
Railway-for-builds; NOT VERIFIED for any runtime behaviour.**

## 10. Remaining blockers (exact)

1. **No executable environment for live validation.** No OpenRouter key, E2B
   key, Railway token, or Python toolchain with the pinned OpenHands packages
   was available; the repository policy forbids running builds/tests/servers.
   The owner must run the acceptance suite in a controlled environment.
2. **Railway egress gap.** Railway exposes `ISOLATED`/`PRIVATE` only; it cannot
   reproduce the current three-host allowlist or deny-all-while-alive. Using it
   for untrusted builds requires either a host-level egress control or an
   explicit, recorded security decision.
3. **OpenHands is experimental.** The sidecar is a benchmark, not a production
   engine: results are in memory, there is no durable idempotency store, and its
   SDK surface has never been exercised in this audit.
4. **No telemetry samples.** The 5-minute target cannot be evaluated until the
   engine (or the platform) emits real stage timings.
5. **Provider constraint.** Registering Railway as a verification provider needs
   an additive migration to widen the `provider` check; it is intentionally not
   prepared or applied here.

## 11. Recommended next step

Run the existing pure unit tests and typecheck in a controlled environment, then
stand up the engine for **one internal project** with the flag/cohort, capture
`engine.*` stage timings, and only then decide whether to widen the cohort or
pursue a host-level egress control for Railway. Do not enable Railway for
untrusted builds, and do not claim the 5-minute target, until measured.
