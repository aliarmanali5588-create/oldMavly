# Independent Generation Engine — Architecture

Status: **implemented boundary, opt-in, not enabled in production.** This document
describes the separation that exists in the repository today and, just as
importantly, what is *not* yet wired or verified.

## 1. Why a separate engine

Generation used to be one concern inside the Next.js app and the Railway
generation worker (`src/lib/mavly/run-agent.ts`). It is bounded by the worker
tick (240 s), a 60 s poll, sequential code batches and a 12-attempt ceiling. The
independent engine gives that work its own process, contract and limits so the
platform (auth, projects, credits, billing, admin) is not coupled to the agent
runtime or to one sandbox SDK.

## 2. Boundaries

```
Browser / workspace
        │  (unchanged)
        ▼
Mavly platform (Next.js)                    src/lib/generation-engine/*
  · auth, RBAC, projects, credits, admin
  · contract.ts   versioned request/result
  · config.ts     all-or-nothing prerequisites + cohort
  · eligibility.ts pure, fail-closed gate
  · dispatch.ts   pure route decision (default: platform)
  · client.ts     authenticated HTTP, no blind retry
  · telemetry.ts  generation.stage_timing with engine.* stages
        │  Bearer + contract version
        ▼
Independent generation engine (separate service)
  · OpenHands SDK agent (openhands-sdk / openhands-tools, pinned)
  · workspace adapter → isolated sandbox
  · install → build → runtime → health verification
  · bounded repair, cancellation, structured result
        │
        ▼
Execution infrastructure (provider adapter)
  · E2B (current preview provider)
  · Railway Sandboxes (evaluated; config-gated, not registered)
  · Vercel Sandbox (current verification/build provider)
```

The platform and the engine share **only** `contract.ts`. Replacing OpenHands
or a sandbox provider must not change the contract.

## 3. Contract

`ENGINE_CONTRACT_VERSION = "2026-12-06.v1"`.

A result is accepted only when `engineOutcomeIsSuccess` says so:

1. `status === "completed"` and no `failure`;
2. at least one materialized file;
3. install, build, runtime **and** health all `passed`;
4. provider cleanup was scheduled or completed.

A build that passes without a running server and a health response is a
failure. A missing cleanup schedule is an operational defect, not a warning.

## 4. Routing

`decideEngineDispatch` is pure and defaults to the existing platform pipeline.
It selects the engine only when **all** of these hold:

- the feature flag is on and every prerequisite is configured;
- the project is in the explicit cohort (an empty cohort means *none*);
- the project type is `website`;
- the framework is `next-app-router` or `react-vite`;
- the prompt is non-empty and within the configured bound.

A refusal is never retried against the engine. The engine cannot be reached by
a browser-supplied project id, model, command, path or budget.

## 5. What is actually wired

| Concern | State |
|---|---|
| Contract, config, eligibility, dispatch, client, telemetry | **Implemented** as an isolated boundary; the production run path does not import it |
| `/v1/engine/runs` create/status/cancel API | **Implemented** on the Bench service with bearer and version checks; run creation currently fails closed with `503 EGRESS_POLICY_UNAVAILABLE` |
| OpenHands executor | **Experimental** (`openhands-bench/`); sandbox egress is requested disabled and installs are offline-only, but generation/build routes remain blocked pending live policy/cache verification |
| Dispatch from the durable Mavly worker | **Not wired** — the current aggregate engine usage cannot satisfy Mavly's per-provider-attempt accounting, and there is no verified durable hand-off/persistence path |
| Egress policy | **Implemented fail-closed in code** — E2B creation requests deny-all internet access and npm install is offline-only; provider enforcement and required-package cache coverage remain unverified |
| Tests | Focused TypeScript and Python API tests are present; **not run** under the repository's verification policy |
| Live OpenHands / E2B / Railway / build execution | **Not verified**; controlled staging acceptance remains outstanding |

## 6. Security posture

- The engine token is server-only, never serialized, logged or returned.
- `engineConfigView()` exists for diagnostics and omits the token.
- The client has **no automatic submit retry**: a timed-out POST may already
  have started a paid run. The idempotency key protects a deliberate retry.
- Engine error text is truncated and redacted before it can reach a log.
- The engine must never receive platform secrets; generated code never runs on
  a Mavly host.
- The Bench worker requests an E2B sandbox with all internet access disabled;
  package installation uses offline mode, so a cache miss fails rather than
  reaching an external host. Because provider enforcement and installed-template
  dependency coverage have not been verified live, both Bench generation
  endpoints remain blocked by a code-owned, false-by-default gate. Do not
  remove it by changing a runtime variable or treating an operator acknowledgement
  as a security control.
- Railway Sandbox modes (`ISOLATED`, `PRIVATE`) are not equivalent to the
  required host allowlist or deny-all egress. A real network boundary must be
  implemented and reviewed before any untrusted generated code is run.

## 7. Performance mapping (what the design allows, not a measurement)

The Phase 1 audit found the latency is not sandbox-bound. This architecture
addresses the confirmed bottlenecks as follows, but **none of it is measured in
this repository**:

| Bottleneck | Lever | Status |
|---|---|---|
| One job per tick + 60 s poll | Engine runs one request to completion in its own process; no platform poll boundary | Designed |
| 240 s budget forces resumes | Engine own wall clock (≤300 s) with a single execution window | Designed |
| Sequential code batches | OpenHands agent loop replaces Mavly's batch loop | Experimental |
| One verification stage per tick | Provider `exec` with a native timeout can run install→build→runtime→health in one window | Designed (Railway adapter); current Vercel path unchanged |
| 2/user, 8-global caps | Engine has its own concurrency cap; platform admission unchanged | Unchanged by design |

The 5-minute target is **not demonstrated**. Telemetry exists as a schema
(`engine.*` stages) but no run has produced samples.

## 8. Rollout and rollback

- Default: off. With the env block unset, generation is byte-for-byte the
  existing path. Even with the variables set, no production dispatch is wired.
- When approved, begin with one internal project id and expand only after
  controlled staging evidence.
- Do not enable until egress is enforced, provider-attempt usage and durable
  Mavly persistence/credit handling are integrated, and a controlled staging
  run meets every acceptance criterion.
- Rollback is immediate after a future approved rollout: unset
  `MAVLY_GENERATION_ENGINE_ENABLED` or remove the project from the cohort. No
  database migration is currently required for the isolated contract.

See `docs/runbooks/generation-engine.md` for the operator procedure.
