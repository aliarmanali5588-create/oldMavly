# Independent Generation Engine — Architecture

Status: **implemented boundary and production dispatch, disabled by default,
not enabled in production.** The platform now wires the engine into the real
generation path (`src/lib/mavly/run-agent.ts`), gated by the master kill switch
and a fail-closed eligibility rule. No live staging acceptance has been
performed: this document separates what is wired from what is verified.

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
  · config.ts     all-or-nothing prerequisites + routing policy (automatic/canary/opt-out)
  · eligibility.ts pure, fail-closed gate
  · dispatch.ts   pure route decision (default: platform)
  · framework.ts  saved source → engine framework (never the prompt)
  · checkpoint.ts durable engine run handle (submit once, then poll)
  · runner.ts     submit-once / poll / cancel orchestration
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
- the project's routing policy allows it: not in
  `MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS`, and — when
  `MAVLY_GENERATION_ENGINE_PROJECTS` is non-empty — inside that canary list. An
  **empty** canary list means *every eligible project*; there is no wildcard token;
- the project type is `website`;
- the run is a **new project** (`create`), because the engine request carries no
  existing source and routing an update would overwrite the user's code;
- the saved source resolves to a framework Mavly can verify (`next-app-router`
  today; `framework.ts` also recognizes `react-vite`, which the platform
  finalization does not yet verify end to end);
- the prompt is non-empty and within the configured bound.

Android, updates, Expo and 3D runs stay on the platform pipeline. A refusal is
never retried against the engine. The engine cannot be reached by a
browser-supplied project id, model, command, path or budget.

## 5. What is actually wired

| Concern | State |
|---|---|
| Contract, config, eligibility, dispatch, client, telemetry | **Implemented** |
| Production dispatch from `run-agent.ts` | **Wired**: after the baseline, an eligible create run calls `executeOnGenerationEngine`; the engine result is written through the same RLS-scoped `writeFiles`, then `complete()` applies Mavly's security review, static verification, work log, result snapshot, terminal write, credits and usage |
| Submit-once semantics | **Implemented**: the engine run id is persisted in `project_runs.generation_manifest` before the first poll; every later attempt polls that handle and never re-submits. An ambiguous submit is terminal (`engine_uncertain`) |
| Framework resolution | **Implemented**: `framework.ts` maps saved source to `next-app-router` / `react-vite`; Expo, static and ambiguous source are ineligible |
| `/v1/engine/runs` create/status/cancel API | **Implemented** on the Bench service with bearer and version checks; run creation currently fails closed with `503 EGRESS_POLICY_UNAVAILABLE` |
| OpenHands executor | **Experimental** (`openhands-bench/`); sandbox egress is requested disabled and installs are offline-only, but generation/build routes remain blocked pending live policy/cache verification |
| Egress policy | **Implemented fail-closed in code** — E2B creation requests deny-all internet access and npm install is offline-only; provider enforcement and required-package cache coverage remain unverified |
| Tests | Focused TypeScript tests were run for this change; live acceptance was not |
| Live OpenHands / E2B / Railway / build execution | **Not verified**; controlled staging acceptance remains outstanding |

## 5a. Failure handling on the engine path

- `pending` — the engine is still working when the platform's window closes — is
  resumable: the durable handle is polled by the next attempt.
- `uncertain` before a handle exists is terminal (`GENERATION_ENGINE_UNCERTAIN`):
  a POST may have started a paid run, so no automatic retry is made.
- A terminal engine failure is written as `GENERATION_ENGINE_FAILED` and is never
  retried by running the platform pipeline for the same run.
- A cancelled run releases its credit hold and records usage; it is never
  charged.
- `complete()` still performs Mavly's own security review and static
  verification. An engine "completed" status is never accepted on its own.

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
  existing path. The production dispatch is wired, so enabling is a single
  operator switch plus its prerequisites.
- Recommended rollout: set `MAVLY_GENERATION_ENGINE_PROJECTS` to one internal
  project id, verify a controlled staging run, then **clear** it to route every
  eligible project automatically. Use `MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS`
  for any project that must stay on the platform pipeline.
- Do not enable until egress is enforced, provider-attempt usage and durable
  Mavly persistence/credit handling are verified, and a controlled staging run
  meets every acceptance criterion.
- Rollback is immediate: unset `MAVLY_GENERATION_ENGINE_ENABLED` (global kill
  switch) or add the project to the opt-out list. No database migration is
  required for the isolated contract.

See `docs/runbooks/generation-engine.md` for the operator procedure.
