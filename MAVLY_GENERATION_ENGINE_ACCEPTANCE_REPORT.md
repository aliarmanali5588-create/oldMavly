# Mavly Generation Engine — Automatic Routing Acceptance Report

Date: 2026-12-07
Scope: wire the independent OpenHands generation engine into Mavly's real
generation path, replace the manual project allowlist with automatic routing,
and report exactly what is verified and what is not.

Status in one line: **routing is implemented and unit-verified; the engine is
still disabled by default, the Bench service still refuses to create runs
(`503 EGRESS_POLICY_UNAVAILABLE`), and no live end-to-end generation has been
observed.**

---

## 1. Files changed

| File | Change |
|---|---|
| `src/lib/generation-engine/config.ts` | Automatic routing policy. `MAVLY_GENERATION_ENGINE_PROJECTS` is now an OPTIONAL canary restriction (empty/unset = every eligible project); added `MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS`; `MAVLY_GENERATION_ENGINE_ENABLED` stays the kill switch; removed the "missing cohort" readiness blocker; added `engineProjectPolicy` and `policy` to diagnostics. |
| `src/lib/generation-engine/eligibility.ts` | Pure, fail-closed gate extended with `opted_out`, `not_a_new_project`, `has_attachments`, `has_design_reference`; framework check unchanged in spirit. |
| `src/lib/generation-engine/contract.ts` | Added the new ineligible reasons to the closed enum. |
| `src/lib/generation-engine/dispatch.ts` | Comment updated only; decision semantics unchanged. |
| `src/lib/generation-engine/framework.ts` | **New.** Pure saved-source → `next-app-router` / `react-vite` resolver. Expo, static HTML and ambiguous source return `null`. |
| `src/lib/generation-engine/checkpoint.ts` | **New.** Durable engine run handle stored in `project_runs.generation_manifest` under an `engine` key; submit-once idempotency key. |
| `src/lib/generation-engine/runner.ts` | **New.** Submit-once / poll / cancel orchestration. Ambiguous submit is `uncertain` (terminal, never auto-retried); a durable handle is polled and never re-submitted. |
| `src/lib/generation-engine/index.ts` | Barrel exports for the new modules. |
| `src/lib/generation/state-machine.ts` | Added `engine_failed` and `engine_uncertain` error classes; both non-retryable. |
| `src/lib/ai/agent.ts` | Added `GENERATION_ENGINE_FAILED` and `GENERATION_ENGINE_UNCERTAIN` failure codes. |
| `src/lib/mavly/run-agent.ts` | **Production wiring.** After the baseline, an eligible run calls `executeOnGenerationEngine`. The engine result is written through the existing RLS-scoped `writeFiles`, then the existing `complete()` runs Mavly's security review, static verification, work log, result snapshot, terminal write, credits and usage. Failure handling maps pending/uncertain/rejected/failed/cancelled to truthful terminal states. Added `usageOverride`/`costOverride` to `fail()` so engine spend is recorded. |
| `tests/generation-engine.test.ts` | Replaced the "engine is not imported" assertion with a wiring assertion; added config-policy, opt-out, new-project, attachments/Figma, framework, checkpoint and runner tests. |
| `.env.example` | Documented automatic routing, optional canary and opt-out. |
| `docs/ENVIRONMENT_VARIABLES.md` | Updated the variable table and routing description. |
| `docs/architecture/generation-engine.md` | Rewrote routing, wiring and rollout sections. |
| `docs/runbooks/generation-engine.md` | Updated configuration, blockers and rollback. |

No database migration was added. No auth, payment, pricing or RLS code was
changed.

---

## 2. Routing implementation

Decision order (all pure, no I/O in `config.ts` / `eligibility.ts` /
`dispatch.ts` / `framework.ts`):

1. `MAVLY_GENERATION_ENGINE_ENABLED` off ⇒ platform, always (kill switch).
2. Missing/invalid URL, token or limit ⇒ `engine_unconfigured` ⇒ platform.
3. `MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS` contains the project ⇒ `opted_out`
   ⇒ platform (wins over everything).
4. `MAVLY_GENERATION_ENGINE_PROJECTS` empty ⇒ automatic; non-empty ⇒ exact
   canary allowlist. No wildcard token exists.
5. Non-website (Android) ⇒ platform.
6. `mode !== "create"` (existing source) ⇒ platform. The engine request carries
   no files, so an update must not be regenerated from scratch.
7. Unsupported/ambiguous framework ⇒ platform. The run path further requires
   `next-app-router`, the only profile Mavly's finalization can verify end to end.
8. Attachments or a resolved Figma design reference ⇒ platform (the engine
   request cannot carry them; routing would silently drop the user's input).
9. Empty/oversized prompt ⇒ platform.

There is exactly one `decideEngineDispatch(...)` call and one
`runEngineRun(...)` call in `run-agent.ts`; an engine refusal never falls back
into the platform pipeline for the same run.

---

## 3. Dispatch status

- **Wired into `execute()`** in `src/lib/mavly/run-agent.ts`, after the baseline
  and before any generation work. Both the inline path and the Railway worker
  reach it because both call `runAgent`/`execute`.
- The engine's returned files are persisted by the same `writeFiles` used by the
  platform path (RLS-scoped client), so ownership and RLS are unchanged.
- `complete()` remains the only success gate: engine "completed" is re-checked
  by `engineOutcomeIsSuccess`, then Mavly's own security review and static
  verification run. A successful engine run is still not a deployment.
- Submit-once: the engine run id is written to `project_runs.generation_manifest`
  before the first poll. Inline recovery and worker retries poll that handle.
- Failure mapping:
  - `pending` (window closed while the engine still runs) ⇒ resumable retry.
  - `uncertain` with no durable handle ⇒ terminal `engine_uncertain`; no second
    POST is sent.
  - terminal engine failure ⇒ `engine_failed`; no platform fallback.
  - cancellation ⇒ released credit hold, usage recorded, not charged.
- Engine usage is aggregate only. Per-request provider-attempt rows are NOT
  fabricated; run-level cost is stored only when the engine reports it as known.

---

## 4. Railway / OpenHands status

- The Bench service (`openhands-bench/`) implements
  `POST /v1/engine/runs`, `GET /v1/engine/runs/{run_id}`,
  `POST /v1/engine/runs/{run_id}/cancel` with bearer and contract-version checks.
- Its create route still fails closed with `503 EGRESS_POLICY_UNAVAILABLE`. The
  E2B sandbox is requested with deny-all internet and npm install is offline-only;
  provider enforcement and cached dependency coverage are unverified. This gate
  is code-owned and must not be bypassed with a runtime variable.
- Results are in-memory on the Bench service. Durable idempotency, file capture
  and cleanup are not proven.
- No Railway, OpenHands, E2B, build, runtime, health or cleanup execution was
  observed for this change.
- Railway Sandbox egress remains non-equivalent to Mavly's 3-host verification
  policy (`securityEquivalent: false`; requires `MAVLY_RAILWAY_SANDBOX_EGRESS_ACK=1`).

---

## 5. Security

- `MAVLY_GENERATION_ENGINE_TOKEN` stays server-only; `engineConfigView()` omits
  it; it is never logged, returned or given a `NEXT_PUBLIC_` prefix.
- The engine request is server-built. No browser-supplied project id, model,
  command, path, port or budget reaches the engine.
- Generated code is still data: it is written to `project_files` by the
  RLS-scoped client and never executed on a Mavly host.
- Engine error text is bounded and redacted by the client/contract.
- Attachments and Figma references are excluded so the engine never silently
  loses a reference the user supplied.
- Only eligible new Next.js App Router websites are routed; Android, updates,
  Expo, 3D, attachments and Figma runs keep the current pipeline.
- No RLS, auth, payment or credit policy was changed.

---

## 6. Environment variables

### Mavly Railway application / worker

| Variable | Purpose | Required | Secret |
|---|---|---|---|
| `MAVLY_GENERATION_ENGINE_ENABLED` | Master kill switch | no (off) | no |
| `MAVLY_GENERATION_ENGINE_PROJECTS` | Optional canary restriction; empty = automatic | no | no |
| `MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS` | Explicit per-project opt-out; always wins | no | no |
| `MAVLY_GENERATION_ENGINE_URL` | Bench HTTPS origin, no path/query | when enabled | no |
| `MAVLY_GENERATION_ENGINE_TOKEN` | Internal bearer, ≥32 chars | when enabled | **yes** |
| `MAVLY_GENERATION_ENGINE_TIMEOUT_SECONDS` | Per-call timeout (5–30) | no (15) | no |
| `MAVLY_GENERATION_ENGINE_POLL_MS` | Status poll (1000–15000) | no (2000) | no |
| `MAVLY_GENERATION_ENGINE_MAX_WAIT_SECONDS` | Platform wait per run (30–280) | no (240) | no |
| `MAVLY_GENERATION_ENGINE_MAX_PROMPT_CHARS` | Prompt bound (200–8000) | no (6000) | no |

### OpenHands Bench Railway service

| Variable | Purpose | Secret |
|---|---|---|
| `MAVLY_OPENHANDS_BENCH_TOKEN` | Same value as `MAVLY_GENERATION_ENGINE_TOKEN` | **yes** |
| `OPENROUTER_API_KEY` | Engine's own OpenRouter key | **yes** |
| `E2B_API_KEY` | Engine's own E2B key | **yes** |
| `MAVLY_OPENHANDS_BENCH_E2B_TEMPLATE` | Operator-created template id | no |
| `MAVLY_OPENHANDS_BENCH_MAX_CONCURRENT` | Concurrency cap | no |
| `MAVLY_OPENHANDS_BENCH_WALL_CLOCK_SECONDS` | Engine wall clock | no |
| `MAVLY_OPENHANDS_BENCH_MAX_COST_USD` | Engine cost cap | no |

No secret value is included in this report. Do not share the OpenRouter/E2B keys
with Mavly.

---

## 7. Tests run (and results)

Run under the user's explicit authorization for this task:

| Command | Result |
|---|---|
| `npx tsc --noEmit --skipLibCheck` | **PASS** (no output) |
| `node --import ./tests/register.mjs --test tests/generation-engine.test.ts` | **PASS** — 36 tests, 36 passed, 0 failed |
| `node --import ./tests/register.mjs --test tests/generation-state-machine.test.ts tests/generation-completion-evidence.test.ts tests/generation-user-errors.test.ts tests/generation-failure-root-cause.test.ts` | 38 tests, 36 passed, **2 failed** — both are pre-existing brittle source-string assertions (`/manifest\.files\.filter\(\(entry\) => !state\.completedPaths\.has\(entry\.path\)\)/`) that already fail against `HEAD` because `src/lib/ai/agent.ts` formats that call across lines. They are unrelated to this change. |
| `npx eslint <changed files>` | **NOT RUN — blocked.** The repository's ESLint 9 config contains an invalid selector `JSXAttribute[name.name='src'][value.value~/^\/oblo/]`, so ESLint aborts while loading the config for any file. This is pre-existing and not caused by this change; the config was not edited. |

Coverage added: automatic routing, canary restriction, opt-out precedence, kill
switch, new-project-only routing, attachments/Figma exclusion, framework
resolution, submit-once, durable-handle polling, ambiguous-submit terminality
and checkpoint round-tripping.

Not run: `npm test` (full suite), `npm run lint`, `npm run build`.

---

## 8. Live evidence

**None.** No engine run, OpenHands agent, E2B sandbox, build, runtime, health
check, cleanup or Railway deployment was observed for this change. No live
staging credentials were available in this environment
(`MAVLY_GENERATION_ENGINE_URL`, `MAVLY_GENERATION_ENGINE_TOKEN`,
`RAILWAY_API_TOKEN`, `SUPABASE_SERVICE_ROLE_KEY` were absent/empty).

A healthy `/health` response is not generation evidence. No five-minute
performance claim is supported.

---

## 9. Blockers

1. The Bench create route returns `503 EGRESS_POLICY_UNAVAILABLE` until E2B
   deny-all egress and offline dependency-cache coverage are verified live.
2. The Bench stores runs in memory; durable idempotency and result persistence
   are unproven.
3. No live staging credentials or Railway/OpenHands service access in this
   environment.
4. Railway Sandbox egress is not equivalent to Mavly's verification policy.
5. Engine usage is aggregate only, so per-request `ai_usage_attempts` rows are
   not produced for engine runs.
6. Repository ESLint config is broken (pre-existing invalid selector).
7. Two pre-existing source-string tests fail on `HEAD` and were not repaired
   here.

---

## 10. Activation steps (when ready)

1. Deploy the Bench service with a real E2B template and verify: creation,
   deny-all egress, offline install, build, runtime, health, confirmed cleanup,
   and durable run status across a restart.
2. Set the Bench env block and Mavly's engine env block; use the Bench's real
   HTTPS origin and the same ≥32-char token on both sides.
3. Keep `MAVLY_GENERATION_ENGINE_ENABLED=0` until staging acceptance passes.
4. Enable with a single canary:
   `MAVLY_GENERATION_ENGINE_PROJECTS=<internal-project-id>`,
   `MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS=` empty.
5. Run one controlled generation and verify: submit-once (no duplicate POST),
   files persisted, Mavly static verification, snapshot, credits and usage,
   and no orphan sandbox.
6. Clear `MAVLY_GENERATION_ENGINE_PROJECTS` to route every eligible new website
   automatically; use `MAVLY_GENERATION_ENGINE_OPTOUT_PROJECTS` for exceptions.
7. Roll back instantly with `MAVLY_GENERATION_ENGINE_ENABLED=0` or by adding the
   project to the opt-out list.

Do not claim production readiness until steps 1 and 5 have real evidence.
