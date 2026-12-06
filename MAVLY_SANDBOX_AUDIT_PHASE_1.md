# MAVLY — Sandbox Audit (Phase 1, read-only)

**Date:** 2026-12-06
**Mode:** Read-only audit. No source, schema, dependency, environment or infrastructure change was made. The only file created is this report.
**Verification policy:** Per `AGENTS.md`, no test, lint, typecheck, build, dev server or browser automation was run. Every claim below is from static source inspection or official provider documentation.

Classification legend: **VERIFIED** (read in this repository / official docs), **PARTIALLY VERIFIED** (documented but not exercised here), **NOT VERIFIED / UNKNOWN**.

---

## A. Executive Summary

### A.1 There is no single "generation sandbox"

The first and most important finding: **Mavly's website generation pipeline does not execute code in any sandbox.** Generation is an LLM + JSON pipeline that writes text files into Supabase. Nothing is installed, built or run while a website is generated. **VERIFIED.**

Mavly operates **two separate, optional, off-by-default sandbox subsystems**, neither of which is on the generation hot path:

| Subsystem | Provider | SDK / version | Purpose | Default |
|---|---|---|---|---|
| Live runtime preview | **E2B** | `e2b@2.62.0` | Run a generated React/Vite, Next.js or Expo dev server for a live preview | Off (`MAVLY_RUNTIME_SANDBOX_ENABLED`) |
| Build / runtime verification + Android debug build | **Vercel Sandbox** | `@vercel/sandbox@3.9.0` (declared `^3.5.0`) | `npm ci` → `next build` → `next start` → health probe; Gradle debug APK | Off (`MAVLY_VERIFICATION_SANDBOX_ENABLED`, `MAVLY_ANDROID_BUILD_ENABLED`) |

`src/lib/sandbox/e2b.ts` is a deliberate `not_implemented` stub proving that verification is *not* E2B. **VERIFIED.**

### A.2 Migration feasibility

**Railway Sandboxes exist and are a real product** (`railway` npm SDK, Node 22+): create/connect/list/destroy, `exec` with `timeoutSec` and durable sessions, files API, checkpoints, forks, templates, network isolation, public domains, per-environment caps. They are a plausible technical replacement for **both** E2B (preview) and Vercel Sandbox (verification/build). **VERIFIED** (official docs).

### A.3 The 15-minute problem is not a sandbox problem

The 15-minute figure is dominated by **model call serialization and tick cadence**, not sandbox cost:

- sequential code batches (~40–60 s each), a planner call, a preview call;
- a 240 s per-tick generation budget, after which the run returns to `retry_wait` and waits for the next 60 s poll;
- verification (when enabled) advances **one stage per worker tick**, so install, build, runtime and health each cost a tick boundary.

A sandbox migration alone cannot reach a 5-minute target. Only collapsing the pipeline into one execution window (fewer ticks) or removing the per-stage tick boundary can. The Railway `exec` API would remove the per-stage boundary for verification — that is a real win, but it is *post-generation*. **VERIFIED (architecture) / NOT VERIFIED (measured impact).**

### A.4 Overall assessment

The sandbox layer is well-designed, fail-closed and honest, with typed adapters, durable state, cleanup outboxes and no local fallback. Migrating it is a bounded engineering task with a clear seam (`src/lib/runtime-sandbox/provider.ts`, `src/lib/sandbox/provider.ts`). It is **not** the lever for generation latency.

---

## B. Current Architecture

```mermaid
flowchart TB
  subgraph Client
    U[Browser / workspace]
  end

  subgraph Next["Next.js app (Vercel)"]
    API["/api/vcaas/* auth + ownership"]
    RT["/api/runtime/[projectId]"]
    AI["src/lib/ai/agent.ts generateApp"]
    RA["src/lib/mavly/run-agent.ts"]
  end

  subgraph Supa["Supabase"]
    DB[(projects, project_files, project_runs,\nproject_run_batches, project_verifications,\nproject_runtime_sandboxes)]
  end

  subgraph Worker["Railway generation worker (runtime mode)"]
    SUP["workers/supervisor.mjs\nloopback 127.0.0.1"]
    TICK["/api/internal/generation-worker/tick\n60 s poll, max 4 in flight"]
    WT["src/lib/generation/worker.ts\n1 job per tick, 240 s budget"]
    VT["runVerificationTick\n1 stage per tick"]
    AR["android build tick"]
  end

  subgraph Sandboxes["Sandbox providers (BOTH OPTIONAL)"]
    E2B["E2B microVM\nlive dev-server preview"]
    VC["Vercel Sandbox microVM\nnpm ci → next build → next start → health"]
  end

  U --> API --> RA
  U --> RT -->|ensureRuntimeSandbox| E2B
  RA --> AI
  RA --> DB
  AI -->|OpenRouter| OR[OpenRouter\ndeepseek-v4.1-flash]
  SUP --> TICK --> WT --> RA
  WT --> VT
  WT --> AR
  VT -->|sandboxAdapterFor| VC
  AR -->|sandboxAdapterFor| VC
  WT -->|recoverPreviewSandboxesSafely| E2B
```

Key architectural facts (**VERIFIED**):

- Generation itself never touches E2B or Vercel Sandbox. The only E2B reference from the generation path is *read-only evidence* (`latestRuntimeSandbox`) plus the worker's preview-recovery reconcile.
- The E2B preview is started by the **workspace** on open (`POST /api/runtime/{id} {action:"ensure"}`) and by the worker's reconciler, not by generation.
- Verification is enqueued only by a **worker-dispatched** run (inline runs never enqueue).

---

## C. Sandbox Provider Details

### C.1 E2B — live runtime preview

| Item | Value | Evidence |
|---|---|---|
| Package | `e2b` `^2.62.0`, lock `2.62.0` | `package.json:47`, `package-lock.json` |
| Server-only key | `E2B_API_KEY` | `src/lib/runtime-sandbox/config.ts:75` |
| Template | `MAVLY_RUNTIME_SANDBOX_TEMPLATE` (**required, no default**) | `config.ts:77` |
| API domain | default `e2b.app`; preview hosts must match `*.e2b.app` | `e2b-provider.ts`, `policy.ts` `E2B_PREVIEW_DOMAIN` |
| Sandbox sizing | **not set by Mavly** — the template defines CPU/RAM | `infra/e2b/template.mjs` (no `cpuCount`/`memoryMB`) |
| Create budget | default 120 s, max 300 s | `e2b-provider.ts` `DEFAULT_CREATE_TIMEOUT_MS` |
| Control-plane deadline | default 20 s, max 60 s | `e2b-provider.ts` `DEFAULT_OPERATION_TIMEOUT_MS` |
| Lifetime | default 1800 s, max 3600 s | `config.ts` `MAX_SANDBOX_LIFETIME_SECONDS` |
| Install timeout | default 120 s, max 420 s | `config.ts` `MAX_INSTALL_TIMEOUT_SECONDS` |
| Startup timeout | default 60 s, max 180 s | `config.ts` `MAX_STARTUP_TIMEOUT_SECONDS` |
| Concurrency | Mavly: 2/user, 20 global default (max 200) — provisional, "confirm against the account's E2B concurrency ceiling" | `config.ts` `MAX_ACTIVE_PER_USER`, `MAX_ACTIVE_GLOBAL` |
| Egress | allowed during install, then `updateNetwork({ denyOut: ["0.0.0.0/0"] })` | `service.ts` |
| Preview exposure | **public** on the provider host; Mavly does not proxy it | `service.ts`, Phase 13 doc |

Lifecycle (**VERIFIED**, `src/lib/runtime-sandbox/service.ts`, 2841 lines):

1. `ensureRuntimeSandbox` → owner check → durable row read (`project_runtime_sandboxes`).
2. Reuse a `ready` row when `source_hash` matches; extend provider + row lifetime.
3. Otherwise `begin_runtime_sandbox` RPC (owner-checked SECURITY DEFINER, migration 34) → create sandbox (idempotency key + metadata) → `ready` only after a real HTTPS readiness request.
4. Materialize `project_files` with path/secret/size filtering; `npm ci|install --ignore-scripts`; deny egress; start the **installed framework binary** with fixed args (never a package script).
5. Live sync writes only changed files into a `ready` sandbox (`sync_runtime_sandbox`, migration 57).
6. Stop / expiry / cascade → cleanup **outbox** (migration 58), fenced, retried with capped backoff; provider termination confirmed before `stopped`.

Failure handling: provider errors are classified without forwarding provider text (`classify()` in `e2b-provider.ts`); a timed-out create is reconciled by metadata lookup rather than assumed failed; ambiguous matches are refused.

### C.2 Vercel Sandbox — verification and Android builds

| Item | Value | Evidence |
|---|---|---|
| Package | `@vercel/sandbox` `^3.5.0`, lock `3.9.0` | `package.json:43` |
| Auth | `VERCEL_OIDC_TOKEN` **or** `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID` | `src/lib/sandbox/config.ts:33-36` |
| Image | managed `vercel/sandbox/node:22` (or engines-matched image) | `src/lib/runtime/profile.ts:74` |
| vCPUs | `VERIFICATION_VCPUS = 1`, clamped to 1..4 | `vercel-sandbox.ts:52,135` |
| Memory | provider default: 2 GB per vCPU | adapter comment; Vercel docs |
| Session lifetime | `22 min` (`VERIFICATION_SESSION_TIMEOUT_MS`) | `state.ts:306` |
| Install / build / runtime / health limits | 5 / 8 / 4 / 1 min | `state.ts:307-310` |
| Per-command timeout | **none in the SDK** → detached commands + on-disk marker files + poll | `vercel-sandbox.ts` header |
| Network | allowlist: `registry.npmjs.org`, `fonts.googleapis.com`, `fonts.gstatic.com`; Android build = deny-all | `policy.ts` `VERIFICATION_ALLOWED_HOSTS` |
| Concurrency | 1/project, 2/user, 8 global | `state.ts:391-393` |
| Tick budget | 200 s; claim skipped below a floor | `verification.ts:127` |

Verification lifecycle (**VERIFIED**, `src/lib/sandbox/verification.ts`):

```
tick N     : create sandbox → upload snapshot → start detached install → release
tick N+1   : read install.exit → start detached build
tick N+2   : read build.exit → start detached `next start` on 127.0.0.1
tick N+3   : poll sandbox-local health → only then `passed`
```

`passed` requires build exit 0 **and** a loopback runtime **and** a 2xx/3xx health response. A passing build alone is never `passed`. **VERIFIED.**

---

## D. Relevant Source Files

| File Path | Function / Component | Responsibility | Findings |
|---|---|---|---|
| `src/lib/runtime-sandbox/e2b-provider.ts` | `createE2bRuntimeProvider` | Only file touching the E2B SDK | 470 lines; typed results, no thrown provider text; create/adopt-on-timeout |
| `src/lib/runtime-sandbox/provider.ts` | factory | Lazy provider construction | Returns `null` unless fully configured; no fallback |
| `src/lib/runtime-sandbox/config.ts` | `runtimeSandboxConfig` | All-or-nothing parse of 20+ env vars | Limits documented inline; explicit "no default template" |
| `src/lib/runtime-sandbox/service.ts` | `ensureRuntimeSandbox` | Full preview lifecycle | Reuse/sync/provision; public preview URL re-validated on every read |
| `src/lib/runtime-sandbox/store.ts` | RPC wrappers | Migrations 34/57/58 | Caller-scoped client only (no service role) |
| `src/lib/runtime-sandbox/reconciler.ts` | `reconcilePreviewSandboxes` | On-demand recovery from the worker tick | Bounded `limit` |
| `src/lib/runtime-sandbox/policy.ts` | framework detection, fixed commands | React/Vite, Next.js, Expo | `--ignore-scripts`, direct binary, no package scripts |
| `src/lib/runtime-sandbox/start-budget.ts` | pure budget math | Stale-start threshold | Derived from four phases; the original bug is made inexpressible |
| `src/lib/sandbox/e2b.ts` | `createE2bSandboxAdapter` | Deliberate stub | Returns `not_implemented`; proves verification is not E2B |
| `src/lib/sandbox/vercel-sandbox.ts` | `createVercelSandboxAdapter` | Real verification provider | 1 vCPU, 22 min, detached commands |
| `src/lib/sandbox/adapter.ts` | provider-neutral contract | create/upload/startDetached/exec/readFile/destroy | Every op timeout-bounded; typed errors |
| `src/lib/sandbox/verification.ts` | `runVerificationTick` | One stage per tick | 200 s tick budget; claim floor |
| `src/lib/sandbox/policy.ts` | snapshot validation, scripts, egress | Pure policy | 80 files / 256 KB / 1.5 MB; 3-host allowlist |
| `src/lib/sandbox/state.ts` | constants + state model | Timeouts, retries, caps | 22 min session, 26 min deadline, 2 attempts, ≤2 repairs |
| `src/lib/sandbox/config.ts` | `parseVerificationConfig` | Opt-in + cohort + credentials | `e2b` yields `provider_not_implemented` |
| `src/lib/sandbox/enqueue.ts` | `verificationHandoffDecision` | Worker-only hand-off | Inline runs never enqueue |
| `src/lib/runtime/next-app-router.ts` | `install/build/runtime` | The only buildable profile | `npm ci --no-audit --no-fund`, `./node_modules/.bin/next build` |
| `src/lib/runtime/profile.ts` | `DEFAULT_NODE_IMAGE` | Node image selection | `vercel/sandbox/node:22` — provider-specific string |
| `src/lib/generation/worker.ts` | `runGenerationWorkerOnce` | 1 job/tick; also runs verification + android + preview reconcile | `:721` verification tick |
| `workers/generation-poller.mjs` | loopback tick client | `POLL_INTERVAL_MS = 60_000`, `MAX_IN_FLIGHT_TICKS = 4` | Throughput ceiling |
| `src/lib/ai/agent.ts` | `generateApp` | Sequential batches, attempt ceiling | `GENERATION_BUDGET_MS = 240_000`; `MAX_FILES = 80` |
| `infra/e2b/template.mjs` | E2B template | Node 24, git, bun, pnpm, warm npm cache | No CPU/RAM sizing → template default |
| `supabase/migrations/34,57,58` | runtime sandbox schema | Row + transitions + cleanup outbox | Provider id stored as text |
| `supabase/migrations/17,19,26` | verification schema | Leases, `passed` rule, android builds | — |

---

## E. Generation Pipeline Analysis

End-to-end (**VERIFIED**):

1. **Launch** — `POST /api/vcaas … launch` → ownership → `create_generation_job` (admission: 10 queued/user, 2,000 global). Production dispatch is `worker` platform-wide.
2. **Queue** — the supervisor polls `GET /api/internal/generation-worker/tick` every 60 s, up to 4 concurrent, each `maxDuration = 300 s`.
3. **Claim** — `claim_generation_job` under a 420 s lease, Railway-proofed claim secret; owner re-verified with the service-role client.
4. **Execute** — `runAgent` → baseline snapshot → planner manifest → optional image/managed-backend stages → **sequential** code batches, each checkpointed to `project_run_batches` → preview.html → optional adaptive review.
5. **Static verification** — pure structural checks in-process (`src/lib/verification/static.ts`). Not a build.
6. **Complete** — run marked done, snapshot stored, credits settled (if enabled).
7. **Hand-off** — worker-dispatched runs enqueue a verification row bound to the run's snapshot hash.
8. **Verification** — later ticks: create Vercel sandbox → install → build → runtime → health → `passed`.
9. **Preview** — when the workspace opens, `ensure` starts an E2B dev server.

Synchronous vs asynchronous: steps 1–2 are async queueing; 3–6 are a bounded synchronous 240 s slice; 7–9 are separate asynchronous subsystems.

---

## F. Performance Analysis

### F.1 Measured timings

**UNKNOWN.** The repository contains a **telemetry specification** (`docs/architecture/generation-performance-baseline.md`) but no captured run data. The sample durations in that document (`planning 41000 ms`, `batch 39000 ms`, `queue_wait 120000 ms`) are explicitly illustrative. `docs/architecture/generation-stabilization-report.md:136` states the 2–3 minute target is **not demonstrated**.

No log export, Supabase query result or provider metric was available to this audit. Any minute-level figure below is derived from configured constants, not measurement.

### F.2 Confirmed bottlenecks (from code + configuration)

| # | Bottleneck | Classification | Evidence |
|---|---|---|---|
| 1 | Sequential code batches | **Confirmed** | `generation-stabilization-report.md` defect #1 marked OPEN (deliberate); shared mutable state across `await` |
| 2 | One job per tick + 60 s poll | **Confirmed** | `worker.ts` header; `POLL_INTERVAL_MS = 60_000` |
| 3 | 240 s budget forces multi-tick resumes | **Confirmed** | `GENERATION_BUDGET_MS = 240_000`; tick route `maxDuration = 300` |
| 4 | Verification = one stage per tick | **Confirmed** | `runVerificationTick`; each stage needs its own 60 s-spaced tick |
| 5 | Execution cap 2/user, 8 global | **Confirmed** | migration 63 |
| 6 | 12-attempt ceiling + truncation re-requests | **Confirmed (policy)** | `MAX_PROVIDER_ATTEMPTS_PER_RUN` |
| 7 | Planner call is serial before any batch | **Confirmed** | `planManifest` before the loop |

### F.3 Potential bottlenecks (needs measurement)

- Provider latency variance / queueing at OpenRouter.
- `npm ci` cold cache in the verification sandbox (no `package-lock` guarantee from the model).
- E2B/Vercel sandbox create latency (bounded but unmeasured).
- Snapshot read/write size (project files up to 1.5 MB).
- Endpoint overhead of the loopback tick under concurrency.

### F.4 Insufficient evidence

- Actual p50/p95 of any stage.
- Actual sandbox creation and install durations.
- Whether runs typically need 2, 3 or 4 ticks.
- Whether verification is even enabled in production (all flags default off).

### F.5 Instrumentation gap

The event schema exists (`generation.stage_timing`, `generation.invocation`, `verification.*`) but the baseline document states the invocation boundary and batch attribution were **missing** and only *proposed*. Without those, the 15-minute claim cannot be decomposed. **This is the first thing to fix before any optimization or migration.**

---

## G. Cost Analysis

### G.1 Verified: Mavly does not meter sandbox cost

**VERIFIED:** no sandbox cost field or aggregation exists in either subsystem. `src/lib/sandbox/repair.ts` records **LLM** repair cost only. `project_runtime_sandboxes` / `project_verifications` store lifecycle state, not provider spend. There is therefore **no measured cost per generation**, and none can be produced from this repository.

### G.2 Provider published rates (theoretical arithmetic only)

| Provider | CPU | Memory | Disk | Egress | Notes |
|---|---|---|---|---|---|
| E2B | $0.000014 / vCPU-s | $0.0000045 / GiB-s | free | — | Template defines size; Mavly's template sets none → provider default (2 vCPU / 1 GiB) |
| Vercel Sandbox | $0.128 / active-CPU-hour | $0.0212 / GB-hour (provisioned) | 64 GB free | billable | 1 vCPU configured |
| Railway Sandboxes | ~$0.00001929 / vCPU-s (actual use) | ~$0.00001929 / GB-s | — | $0.05/GB | $50/vCPU-month, $50/GB-month |

Illustrative only (**NOT a measurement**, 20-minute sandbox):

| Provider | Assumption | Compute |
|---|---|---|
| E2B | 2 vCPU + 1 GiB, fully provisioned | 1200 × (2×0.000014 + 0.0000045) ≈ **$0.039** |
| Vercel | 1 vCPU, 2 GB, 40% CPU | 0.133×0.128 + 0.667×0.0212 ≈ **$0.031** |
| Railway | 1 vCPU at 30%, 1 GB | 0.007 + 0.023 ≈ **$0.030** |

**Conclusion:** at this scale the three providers are within the same order of magnitude for a single build/preview. Cost is **not** a differentiator. A real migration business case must come from capability, not price.

### G.3 Failed-generation cost

**UNKNOWN.** Retries create new sandboxes (sessions are not reused across attempts by design), so a failed build pays for a second full sandbox. The count of such retries is not recorded anywhere queryable in this audit.

---

## H. Security Assessment

### H.1 Confirmed strengths (VERIFIED)

- **No local fallback.** Both adapters fail closed with typed errors; generated code never runs on a Mavly host.
- **No secret in a sandbox.** `E2B_API_KEY` and Vercel credentials live only in the server process; verification `env` is non-secret (`NEXT_TELEMETRY_DISABLED`, `CI`); runtime preview injects nothing.
- **Two different install policies, both deliberate:**
  - runtime preview: `npm ci --ignore-scripts` (`runtime-sandbox/policy.ts:481`);
  - verification: `npm ci --no-audit --no-fund` — lifecycle scripts **do** run, constrained by a 3-host egress allowlist (`policy.ts` comment: "Dependency lifecycle scripts run inside the microVM, so the allowlist is what keeps their effects local"). **This is a real, intentional difference.**
- **Build commands are validated, not trusted.** Only `./node_modules/.bin/next build` / `next start -H 127.0.0.1` shapes are accepted; the generated `start` script is validated but never executed.
- **Output redaction** before diagnostics (ANSI, control chars, JWT, bearer, GH/OpenAI/AWS keys, npm auth, URL credentials).
- **Ownership** enforced by SECURITY DEFINER RPCs and RLS; the browser never supplies a command, path, port or provider id.
- **Cleanup is durable.** Migration 58's outbox plus a `BEFORE DELETE` trigger preserve provider ids across project cascade; stop is pending until the provider confirms termination.

### H.2 Confirmed weaknesses / risks

| Risk | Severity | Class |
|---|---|---|
| E2B preview host is **public by URL** (documented; Mavly does not proxy). A leaked URL exposes a live generated app. | Medium | VERIFIED |
| Verification runs generated dependencies' lifecycle scripts (no `--ignore-scripts`), relying on the allowlist. A script can still consume CPU/RAM/disk and write inside the VM. | Medium | VERIFIED |
| Android build uses Vercel Container Registry images and a private bucket — additional provider surface. | Low | VERIFIED |
| No per-project cost attribution means an abuse loop (repeated `ensure`) is bounded only by Mavly's 2/user, 20 global counters, whose comment admits the E2B account ceiling is unconfirmed. | Medium | VERIFIED (comment) |
| Two providers = two credentials, two billing relationships, two failure modes. | Medium | VERIFIED |
| E2B preview and Vercel verification both allow `registry.npmjs.org`; a compromised package affects only the microVM. | Low | PARTIALLY VERIFIED |

### H.3 Concurrency / resource-exhaustion

Mavly's own caps (2/user, 20 global preview; 1/2/8 verification) are the primary guard. **UNKNOWN:** whether the E2B account plan supports 20 concurrent sandboxes; whether Vercel's vCPU allocation rate (20–40/min on Hobby) throttles bursts.

---

## I. Railway Migration Feasibility

### I.1 Capability comparison

| Capability | E2B (current preview) | Vercel Sandbox (current verification) | Railway Sandboxes |
|---|---|---|---|
| Package | `e2b` | `@vercel/sandbox` | `railway` (TS, Node 22+) |
| Create | `Sandbox.create({template,…})` | `Sandbox.create({image, timeout, resources})` | `Sandbox.create({resources, idleTimeoutMinutes, networkIsolation, domains, env})` |
| Exec | `commands.run` + `background` | `runCommand({detached})`, **no per-command timeout** | `exec(cmd,{timeoutSec, onStdout, cwd, env})`, durable sessions + reattach, `execHttp` |
| Files | `files.write/read/remove` | `writeFiles`, `readFile` | `files.read/write/list/stat/exists/mkdir/rename/remove` |
| Persistent base | template (build-time) | image | template, **checkpoint**, **fork** |
| Network | `updateNetwork({denyOut})` | `networkPolicy: "deny-all" | {allow}` | `ISOLATED` (default, egress only) or `PRIVATE` (joins private net) — **no host allowlist** |
| Preview URL | `getHost(port)` → `*.e2b.app` | none (loopback on purpose) | `domains:[{port,prefix}]` → Railway HTTPS |
| Sizing | template-defined | `resources:{vcpus}` | `resources:{cpu, memoryGB}`, fractional CPU |
| Concurrency cap | plan: 10 / 100 / 600 / 1100 | plan: 10 / 10,000 | **per environment: 10 / 50 / 100** |
| Lifetime | ≤1 h (Hobby) / 24 h | 45 min / 24 h | idle timeout 1–120 min or **0 = infinite** |
| Auth | `E2B_API_KEY` | OIDC or token triple | `RAILWAY_TOKEN` (project token) or `RAILWAY_API_TOKEN` + env id |

### I.2 Feasibility verdict by subsystem

**Verification / Android build → Railway: high feasibility.**
- Railway `exec` has native `timeoutSec` and a real exit code, which is exactly what the current design works around with detached commands + `.mavly/*.exit` marker files + one-stage-per-tick polling.
- A single tick could run install → build → runtime → health sequentially, removing 3–4 tick boundaries. **This is the only architecture-level latency win available in this migration.**
- Gaps: no egress **host allowlist** (only isolated/private), so the current 3-host policy would weaken to "internet allowed" or "deny all" (deny-all breaks `npm ci`). **This is the main security regression risk.**

**Live preview → Railway: medium feasibility.**
- Straightforward API mapping, and `domains` gives a first-class public URL instead of `*.e2b.app`.
- Gaps: the per-environment sandbox cap (50 Hobby / 100 Pro) is a hard ceiling for a preview-per-open-user product; Railway preview domains are `*.up.railway.app`-style and would need re-validation in `policy.ts`.
- Note: Railway's own docs pitch sandboxes for agents, not long-lived dev-server previews.

### I.3 Things Railway Sandboxes do **not** provide

- A host allowlist for egress.
- Per-command output streaming into a detached file marker pattern is unnecessary, but **no equivalent of `files.write` of a 1.5 MB snapshot in one call is documented at the same granularity** — the files API is per-file (`write(path, content)`), so 80 files = 80 calls vs Vercel's single `writeFiles([...])`. **PARTIALLY VERIFIED** (could be wrapped, cost unmeasured).
- Availability/quotas beyond the published plan table.

---

## J. Migration Impact Assessment

### J.1 Files that would change — verification path (highest value)

| File | Change | Type |
|---|---|---|
| `src/lib/sandbox/railway-sandbox.ts` (new) | Adapter implementing `SandboxAdapter` over `railway` | Required |
| `src/lib/sandbox/provider.ts` | Add `railway` branch | Required |
| `src/lib/sandbox/config.ts` | Parse `RAILWAY_TOKEN` / `RAILWAY_ENVIRONMENT_ID`; provider enum | Required |
| `src/lib/sandbox/state.ts` | `VerificationProvider` union + `railway` | Required |
| `src/lib/sandbox/verification.ts` | Optionally collapse stages into one tick | Architecture |
| `src/lib/runtime/profile.ts` | Replace `vercel/sandbox/node:22` with a Railway-compatible base | Required |
| `src/lib/runtime/next-app-router.ts` | Image resolution | Required |
| `src/lib/android/build-config.ts` | Image/registry assumptions (`@sha256`, VCR) | Required |
| `src/lib/sandbox/e2b.ts` | Remove or repurpose stub | Optional |
| `supabase/migrations/*` | Provider value constraint (if any) on `project_verifications` / builds | Verify first |

### J.2 Files that would change — preview path

| File | Change | Type |
|---|---|---|
| `src/lib/runtime-sandbox/railway-provider.ts` (new) | Implement `RuntimeSandboxProvider` | Required |
| `src/lib/runtime-sandbox/provider.ts` | Provider selection | Required |
| `src/lib/runtime-sandbox/config.ts` | New env names; remove `E2B_API_KEY` requirement | Required |
| `src/lib/runtime-sandbox/policy.ts` | `E2B_PREVIEW_DOMAIN` → Railway domain validation | Required |
| `src/app/api/adminsh/e2b/connection-check/route.ts` | Provider-specific smoke test | Required |
| `infra/e2b/*` | Replace with Railway template builder | Optional |
| `package.json` | Add `railway`, remove `e2b` (after cutover) | Required |

### J.3 Services / configuration

- New credential `RAILWAY_TOKEN` (project-scoped sandbox token) must be **distinct** from the existing `RAILWAY_API_TOKEN` used for customer hosting — different privilege scope, different blast radius.
- The generation worker and the Next.js app would both need it if both subsystems migrate.
- No migration is required if provider ids are stored as free text (needs confirmation).

### J.4 Breaking changes and rollback

- Preview URL host changes → iframe/content-security assumptions and `policy.ts` validation.
- Egress policy granularity is lost → security review required before production enablement.
- Concurrency cap per environment (50/100) may be *lower* than today's configured 200 global preview ceiling.
- Rollback is clean **only if both adapters coexist behind the config flag** during the transition — which the current factory pattern already supports.

---

## K. Recommended Migration Plan (not executed)

**Phase 0 — Instrument before touching anything.**
Land the missing telemetry (invocation boundary, per-stage and per-batch attribution, sandbox create/install/build durations, verification per-stage). Without this, no migration can be judged. No sandbox change.

**Phase 1 — Railway verification adapter in shadow mode.**
Add `railway-sandbox.ts` behind a new provider enum value. Run it on an internal test project only; never in the generation cohort. Prove: exec exit codes, file upload, egress policy, cleanup.

**Phase 2 — Collapse the stage machine (only on Railway).**
Because `exec` has `timeoutSec`, run install → build → runtime → health in a single tick. Keep the existing multi-tick path for Vercel until cutover. Measure the delta honestly.

**Phase 3 — Preview adapter, canary.**
Migrate the E2B preview for one internal project, then an explicit operator cohort. Validate HMR sync, device frames, cleanup outbox.

**Phase 4 — Decision on generation latency.**
If the 5-minute target is the goal, the work is *not* the sandbox: it is batching/concurrency and the tick model. Sandbox migration should be justified on operability/consolidation, or on enabling an in-generation build loop (a different architecture).

---

## L. Final Verdict

1. **Which sandbox is Mavly currently using?**
   Two, both optional: **E2B** for the live runtime preview and **Vercel Sandbox** for build/runtime verification and Android debug builds. **Neither is used during website generation**, which executes no code.

2. **Is the existing sandbox implementation reliable?**
   The *design* is strong: typed adapters, fail-closed config, durable leased state, cleanup outbox, no local fallback, blessed command shapes. Its *operational reliability is unverified* — no E2B sandbox, Vercel build, migration 34/57/58/17/19/26 or live tick has been exercised, per the repository's own docs. **PARTIALLY VERIFIED.**

3. **What is causing the current generation latency?**
   Predominantly: sequential code batches, a serial planner, a 240 s budget with 60 s-spaced tick resumes, 2/8 execution caps, and (when enabled) one verification stage per tick. Sandbox cost and startup are not on this path. No stage was measured; the 15-minute figure is **not decomposable from repository evidence**.

4. **Is Railway Sandbox technically suitable?**
   Yes for verification/build; conditionally for preview. It maps well onto the existing adapter contract and its `exec(timeoutSec)` would simplify the stage machine. Two gaps: no egress **host allowlist**, and a per-environment concurrency cap of 50/100.

5. **What needs to change for migration?**
   A new adapter per subsystem, provider selection in both factories, config/env parsing, preview-host validation, Node image handling, and a decision on the egress policy. One new credential, kept separate from the hosting token. No database migration is expected if provider ids are free text — **confirm before starting**.

6. **What should be benchmarked before migration?**
   Stage decomposition of a real run; sandbox create latency; `npm ci` and `next build` durations; per-stage verification tick overhead; per-run provider spend (currently unmetered); concurrent preview load against the plan cap.

7. **What is the safest migration strategy?**
   Instrument first; add the Railway adapter **beside** the existing one behind the provider flag; shadow-test on an internal project; migrate **verification first** (where the real architectural win exists); migrate preview last, with a canary cohort; never remove the E2B/Vercel adapter until the new path has produced accepted runs.

---

## Evidence index

- `package.json:43,47`; `package-lock.json` (`e2b 2.62.0`, `@vercel/sandbox 3.9.0`)
- `src/lib/runtime-sandbox/{config,provider,e2b-provider,service,store,policy,start-budget,reconciler}.ts`
- `src/lib/sandbox/{adapter,config,provider,e2b,vercel-sandbox,verification,policy,state,enqueue}.ts`
- `src/lib/runtime/{profile,next-app-router,deployment-plan}.ts`
- `src/lib/generation/worker.ts:721`; `workers/generation-poller.mjs:24-29`
- `src/lib/ai/agent.ts:703-705,783`; `src/lib/ai/budget.ts`
- `infra/e2b/template.mjs`; `infra/android-build/Dockerfile`
- `.env.example:123-171`
- `docs/architecture/{phase-3-verification-sandbox,phase-4-runtime-verification,phase-13-live-runtime-preview,generation-performance-baseline,generation-stabilization-report}.md`
- Official docs: `e2b.dev/pricing`, `vercel.com/docs/sandbox/pricing`, `docs.railway.com/sandboxes`

## Note on the working tree

The tree contains **uncommitted OpenHands benchmark work** (`openhands-bench/`, `src/lib/openhands-bench/`, `src/app/api/adminsh/bench/`, `infra/e2b-openhands/`, docs) and an already-modified `.env.example`. That work is outside this audit's scope and was neither used nor modified. It is relevant only insofar as it already establishes a Python sidecar + E2B pattern that a Railway migration would need to keep consistent.
