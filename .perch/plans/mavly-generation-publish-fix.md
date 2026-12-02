# Mavly — Generation & Publish: Diagnosis and Fix Plan

**Scope:** static inspection of `/Users/ashadali/Mavly` only. No build, test, lint, server, migration or deployment was run (per `AGENTS.md`). Every claim below cites the file and line it came from.

---

## 0. Bottom line

"Zero websites generated" is not one bug. It is **three independent blockers stacked on top of each other**, and any one of them alone is enough to produce the symptom you are seeing:

1. **The only production executor has never been deployed.** In production, a run is admitted with `dispatch_mode = 'worker'` and the inline executor is explicitly skipped. If no Railway worker is claiming, the run sits in the queue forever. The user sees a spinner, then nothing.
2. **The admission gate is fail-closed on evidence that does not exist**, and it verifies a *different model* than the one the chat path needs.
3. **The pipeline converts its own recoverable failure (truncation) into a terminal, non-retryable dead letter.** So even when a worker runs, a single truncated file kills the whole site with no automatic recovery.

Publish is a fourth, separate problem: **there is no working default publish path at all.** Vercel/shared hosting are hard-retired behind `customerVercelHostingIsRetired() → true`, and Railway customer hosting requires six external services configured plus schema marker 76.

---

## 1. What actually happens when a user presses Enter (verified trace)

```
Dashboard composer
  → POST /api/conversations                      (conversation + first message persisted)
  → /conversation/[id] page
  → POST /api/conversations/[id]/messages
      → understandAndRoute()                     one model call, 20 s / 700 tokens
      → if action is not conversational and no projectId → { generationRequired: true }
  → client: POST /api/vcaas/projects/launch
      → generationWorkerConfig()                 production = NODE_ENV=production && VERCEL_ENV=production
      → if production && !ready        → 503 BACKEND_NOT_CONFIGURED
      → if production                  → engineeringModelVerificationBlock() → 503 MODEL_UNAVAILABLE
      → createOwnedProject + ensureProjectStarterFiles + ensureProjectRuleFiles
      → admitGeneration({ dispatchMode: dispatchModeForProject(...) })
      → if run.dispatch_mode !== "worker" → after(() => runAgent(...))     ← SKIPPED in production
  → run sits in project_runs
  → Railway supervisor → loopback tick → worker.ts claim → runAgent → generateApp
      → PLAN manifest → BATCH files → VALIDATE → CHECKPOINT each batch
      → completion gate → import gate → static verification → complete
```

Evidence:
- `src/lib/generation/worker-config.ts:72-82` — `production` is `NODE_ENV === "production" && VERCEL_ENV === "production"`.
- `src/lib/generation/worker-config.ts:115-120` — `dispatchModeForProject` returns `"worker"` when `config.production || config.railwayRuntime`.
- `src/lib/mavly/api.ts:1304` — `if (run.dispatch_mode !== "worker") { after(() => runAgent(...)) }`. A worker run is deliberately never started inline.
- `src/lib/mavly/api.ts:1017-1027` — the two launch-time 503s.
- `src/lib/mavly/api.ts:1044-1047` — `engineeringModelVerificationBlock()` → `503 MODEL_UNAVAILABLE`.
- `src/lib/mavly/api.ts:470` — that block names migrations 68, 69 and 86.

---

## 2. Root causes, ranked

### R1 — Production has no executor (P0, blocks everything)

`docs/migration/GENERATION_WORKER_FINAL_VERIFICATION.md:3` states: *"Status: code complete; NOT deployed and NOT runtime-verified."* `AGENTS.md` states: *"Migration 86 is not applied and no Railway runtime evidence has been observed, so production generation remains blocked."*

So on a Vercel production deployment today there are exactly two outcomes:

- **Before admission:** `503 MODEL_UNAVAILABLE` — no project, no run, no site.
- **If the gate ever passes:** the run is admitted with `dispatch_mode = 'worker'`, the inline path is skipped, and nothing claims it. The UI polls `agent/status`, the run is reported stale/orphaned, the owner is offered "resume" — and resume re-queues it to the same worker that is not there. **The loop is closed. The user can never get a site.**

The worker itself is real and well built (`workers/supervisor.mjs`, `workers/generation-poller.mjs`, `src/lib/generation/worker.ts`), but it requires `MAVLY_GENERATION_WORKER_EXECUTION=runtime`, `MAVLY_GENERATION_WORKER_CLAIM_SECRET` ≥ 32 chars, all four `RAILWAY_*` identity variables, `CRON_SECRET`, service-role key and the OpenRouter key — plus migrations 71/75 for the claim proof (`workers/supervisor.mjs:68-104`).

**Fix:** make "no executor" impossible to reach silently. Either deploy the worker, or make admission refuse honestly instead of parking a run.

### R2 — The fail-closed gate checks the wrong model (P0)

The chat/intent path and the generation path use **two different models with two separate entitlement checks**:

| Path | Model | Source |
|---|---|---|
| Intent + conversation | `google/gemini-3.8-flash` | `src/lib/intelligence/model-router.ts:239` (`CHAT_ROLE = "planner"`), `src/lib/ai/agent-models.ts:96-100` |
| Generation | `deepseek/deepseek-v4.1-flash` | `src/lib/ai/models.ts` (`ENGINEERING_MODEL_ID`), `agent-models.ts:165` |

`engineeringModelVerificationBlock()` only verifies **DeepSeek**. Meanwhile `understandAndRoute()` and `respondConversationally()` fail closed on **Gemini** (`src/lib/intelligence/model-router.ts:287-301` → `cachedOpenRouterModelAccess`). If the account is entitled to one and not the other, one half of the funnel silently dies — and the error the user sees is a generic 503, not "your planner model is not entitled".

Also note `src/lib/intelligence/action-router.ts:133-153`: when the model cannot be resolved, the fallback is **CHAT, never generate**. A provider blip therefore answers the user conversationally instead of building.

**Fix:** one entitlement preflight covering every model the funnel will actually call, with a per-model named error.

### R3 — Truncation becomes a non-retryable dead letter (P0)

This is the "AUREX" failure, and it is still live:

- `src/lib/mavly/completion-gate.ts:56-79` — a planned path that is missing, empty, or still starter content fails the gate.
- `src/lib/mavly/run-agent.ts:3987-3994` — that failure is reported as `GENERATION_INCOMPLETE`.
- `src/lib/generation/state-machine.ts:458-459` — `GENERATION_INCOMPLETE` → `retryable: false`.

So: the model truncates `app/page.tsx` → the gate sees starter content → the run is classified as *incomplete*, which the durable worker will **never retry**. The genuinely retryable class (`GENERATION_TRUNCATED`, `state-machine.ts:442-455`, retryable *with* recoverable progress) never gets a chance, because the gate fires after `generateApp` returns and overwrites the classification.

`docs/generation-failure-fixes-report.md:21-23` documents exactly this shape. The gate was added to stop a false "done"; it also stopped recovery.

**Fix:** the gate must report *which* planned paths are truncated-with-partial-checkpoint and let those be retried with reduced scope, instead of collapsing every incompleteness into one terminal code.

### R4 — The budget cannot fit a real website (P1)

- `src/lib/ai/agent.ts:751-755` — `MANIFEST_TIMEOUT_MS 60_000`, `BATCH_TIMEOUT_MS 150_000`, `PREVIEW_TIMEOUT_MS 180_000`, `REPAIR_TIMEOUT_MS 90_000`, `GENERATION_BUDGET_MS 240_000`.
- `src/lib/ai/budget.ts:94-113` — one worker tick: 300 s function limit, 20 s finalize reserve, 10 s margin → ~270 s of generation.

A single preview batch may consume 180 s of a 270 s budget. One manifest call (60 s) plus one 150 s batch plus the preview batch already exceeds the whole budget. A real site needs 15–30 files at `MAX_BATCH_FILES 8` (`agent.ts:687`) — i.e. 3–5 provider calls minimum. **The arithmetic does not close.** The run reliably ends mid-way, and then R3 turns that into a terminal failure.

**Fix:** either raise the per-tick generation budget (the worker is a long-lived container, not a serverless function — the 300 s ceiling is self-imposed), or cut the required work per run. Both, realistically.

### R5 — `preview.html` doubles the work for an artifact that is not the site (P1)

`src/lib/ai/agent.ts:1364-1370` — `REQUIRED_CREATE_PATHS` includes `preview.html` in create mode. `agent.ts:2147-2148` and `agent.ts:3375-3378` give it its own dedicated batch with a 180 s timeout and a 24,000-byte estimate (`agent.ts:3084`).

So every first build pays for a **second, hand-written standalone HTML mock of the site** on top of the real Next.js app — with the largest single timeout in the pipeline. That is the single biggest reliability tax in the system, and it exists only to feed the static iframe preview.

**Fix:** derive the preview from the generated app (or render the real app in the existing runtime sandbox) instead of asking the model for a second copy.

### R6 — "One click publish" has no working default path (P0 for the product promise)

`src/lib/deployments/service.ts:105` — `customerVercelHostingIsRetired()` returns `true` unconditionally. Every non-Railway provider is therefore dead. Railway customer hosting then requires, in order:

- `MAVLY_RAILWAY_HOSTING_ENABLED` + `RAILWAY_API_TOKEN` + `RAILWAY_WORKSPACE_ID` (`src/lib/hosting/railway/config.ts:145-171`)
- schema marker ≥ 76 (`src/lib/hosting/customer-hosting/service.ts:349-356`)
- a deployable runtime from `planCustomerRuntime` (`:362-367`)
- no direct `DATABASE_URL` reference (`:374-381`)
- Cloudflare DNS configured (`:458-465`)
- GitHub App configured (`:477-485`)

That is not "one click". Today a user who generates a perfect site still cannot publish it.

### R7 — The intent router can answer instead of build (P2)

`src/lib/intelligence/action-router.ts:55-58` — the deterministic fallback classifies `"i want a website"` as **CLARIFY**, and `:133-153` classifies anything as CHAT when the model is unavailable. A normal first prompt can therefore produce a clarifying question or a chat reply and never reach generation. That is correct product behaviour for genuinely vague prompts, but combined with R2 it becomes a silent funnel killer.

### R8 — Nothing ever executes the generated code (P1, the "beat Lovable" gap)

`src/lib/verification/static.ts:431-444` — the strongest claim the pipeline makes is `structurally_valid`, and it explicitly sets `compiled: false, rendered: false, verified: false`. `src/lib/mavly/run-agent.ts:4003-4011` adds an import-resolution gate. There is no install, no typecheck, no build, no dev server, no browser.

A verification sandbox exists (`src/lib/sandbox/verification.ts`, migrations 17/19) and a runtime sandbox exists (Phase 13, migrations 34/57/58) — **but neither is in the generation completion path.** So Mavly can deliver a site that passes every check and still does not render.

This is precisely where Lovable and Emergent are ahead: they build and screenshot the result before calling it done.

---

## 3. Phase A — make one site generate end-to-end (P0)

**A1. Decide the executor, and never park a run.**
- `src/lib/mavly/api.ts:1119` — before admitting, probe executor liveness: a worker heartbeat row or a `generation_worker_heartbeat` read. If `dispatchMode === "worker"` and no heartbeat within `2 × poll interval`, either fall back to inline with an explicit budget or refuse with `EXECUTOR_UNAVAILABLE` and a sentence an operator can act on.
- Add the same check to `agent/resume` (`api.ts:2975`), so "resume" cannot re-queue into a dead worker.
- Never admit a run that no process will claim. A truthful 503 beats an infinite spinner.

**A2. Deploy the Railway worker, or make inline production-safe.**
- If deploying: follow `docs/migration/GENERATION_WORKER_FINAL_VERIFICATION.md:35-56` exactly. Apply 68 → 69 → 86, then 71 and 75, then seed the claim-secret hash, then set the seven worker variables.
- If not deploying yet: add an explicit, documented `MAVLY_GENERATION_INLINE_FALLBACK=1` that makes `dispatchModeForProject` return `inline` in production, with the honest caveat that a run beyond the function limit is interrupted and resumable. This is a stopgap, not the architecture.

**A3. One entitlement preflight for every model in the funnel.**
- New module `src/lib/ai/funnel-entitlement.ts`: check `gemini-3.8-flash` (planner/chat) **and** `deepseek-v4.1-flash` (coder) in one call, return a per-model status.
- Call it from `launchProjectResponse` (`api.ts:1044`) and from the conversation route, replacing the DeepSeek-only `engineeringModelVerificationBlock()`.
- Each failure gets its own sentence: "the planner model is not entitled on this account" vs "the coder model is not entitled".

**A4. Stop converting truncation into a dead letter.**
- `src/lib/mavly/completion-gate.ts` — extend `CompletionGateResult` with `truncatedPaths` (planned path whose content is starter/empty **and** which has a partial checkpoint, or which the engine reported `GENERATION_TRUNCATED` for).
- `src/lib/mavly/run-agent.ts:3987` — when `truncatedPaths.length > 0`, fail with `GENERATION_TRUNCATED` (retryable with progress), not `GENERATION_INCOMPLETE`.
- `src/lib/generation/state-machine.ts:442-455` — already handles the retryable case; no change needed there, which is the point.

**A5. Make the budget arithmetic close.**
- `src/lib/ai/budget.ts:94` — raise `WORKER_FUNCTION_LIMIT_MS` to the worker's real ceiling (the Railway container is not a serverless function; 600 s is defensible) and re-derive `workerGenerationBudgetMs`.
- `src/lib/ai/agent.ts:755` — raise `GENERATION_BUDGET_MS` to match, and reduce `PREVIEW_TIMEOUT_MS` once A6 lands.
- Add a startup assertion in `src/lib/generation/worker.ts`: `MANIFEST + 2 × BATCH + PREVIEW <= generation budget`, so this class of bug cannot come back silently.

**A6. Stop generating `preview.html` as a required file.**
- `src/lib/ai/agent.ts:1364-1370` — remove `PREVIEW_ENTRY_PATH` from `REQUIRED_CREATE_PATHS` for create mode.
- Derive the preview server-side from the generated app (a static shell + the real `app/page.tsx` render path), or point the preview iframe at the existing runtime sandbox.
- This removes the largest single timeout and one whole provider batch from every first build.

**A7. Make the funnel's intent step non-fatal.**
- `src/lib/intelligence/action-router.ts:133-153` — on `modelUnavailable`, still route to CHAT (correct), but surface the reason to the UI so the user is told "the model is briefly unavailable, retry" instead of receiving a friendly non-answer.
- `src/lib/intelligence/action-router.ts:55-58` — narrow `CLARIFY_PATTERNS` so a prompt that already names a site type and a purpose is not forced into clarification.

---

## 4. Phase B — make publish real (P0 for the promise)

**B1. One working default path.** Pick one and finish it. My recommendation: **Railway customer hosting**, because the code is already complete (`src/lib/hosting/customer-hosting/service.ts`, migrations 56/59/60/62/72/76) and the alternative is a retired provider.

**B2. Make the prerequisites visible before the user clicks Publish.**
- `src/lib/hosting/railway/config.ts` already returns precise codes (`RAILWAY_HOSTING_DISABLED`, `RAILWAY_CONFIGURATION_ERROR`, `RAILWAY_PROJECT_RESTRICTED`). Surface them in the workspace as a preflight banner on project load, not as a 503 after the click.

**B3. Remove the GitHub-account requirement from the critical path** if possible — the deployment source is a Mavly-owned private repo, so the user should not need to connect GitHub to publish their own site. Today `:477-485` and `:523-525` make it mandatory.

**B4. Add a static fallback publish** for the generated `preview.html` (or the derived preview from A6) so a user can get a live URL on day one while the full runtime path is being finished. This is the honest minimum for "one click publish".

---

## 5. Phase C — beat Lovable and Emergent (P1, the real moat)

**C1. Put the verification sandbox in the completion path.** After the import gate (`run-agent.ts:4003`), run install + `tsc --noEmit` + `next build` in the existing E2B sandbox. A build failure becomes bounded repair evidence, not a shipped site. This is the single highest-value change in the whole plan.

**C2. Screenshot the result.** Start the dev server in the runtime sandbox (Phase 13 already does this), capture the first viewport, and attach it to the run. "Here is what I built" beats "static checks passed (7)".

**C3. Feed failures back, bounded.** The repair path exists (`run-agent.ts:3760-3893`, `MAX_TRUNCATION_RECOVERIES 16`, attempt ceiling 12–40). Wire build/runtime failures into it with a hard cycle cap of 2.

**C4. Design system instead of free-form Tailwind.** One server-authored token layer (spacing, type scale, colour, radius) injected into every batch prompt, so 20 files written by 5 independent calls look like one site.

**C5. Stream the first paint.** Emit a skeleton preview as soon as the manifest lands, so the user sees structure in <30 s instead of a 4-minute spinner.

---

## 6. What this plan deliberately does not do

- No new model provider. OpenRouter stays the only one (`AGENTS.md`).
- No migration applied by an agent. 68/69/86/71/75 are operator actions.
- No fabricated metrics, costs or pass/fail claims. Nothing in this plan was executed.
- No change to credit, RLS, ownership or secret handling.

---

## 7. Verification (human-run, per `AGENTS.md`)

The developer runs these; I do not:

```bash
npx tsc --noEmit
npm test
npm run lint
npm run build
```

Then one real end-to-end run: prompt → plan → files → completion gate → preview → publish, with the run row inspected in `project_runs` for `stage`, `dispatch_mode`, `error_class` and `attempt_count`.

**The one check that settles R1 in 30 seconds:** query `project_runs` for the last 20 rows and read `dispatch_mode` and `stage`. If they are `worker` + `queued`/`retry_wait` with `lease_token is null`, the executor is the blocker, confirmed.
---

## 8. Execution log (2026-12-02)

Static inspection only. No type-check, lint, test, build, server, migration or
deployment was run — `AGENTS.md` forbids it for agents, and those are the
developer's before merge.

### Landed

| Item | State | Where |
|---|---|---|
| A1 executor liveness + honest refusal | done | `src/lib/generation/executor-liveness.ts`, `api.ts:1048` (`executorBlock`), called from launch (`:1133`) and resume (`:3187`) |
| A2 documented inline fallback | done | `worker-config.ts` (`MAVLY_GENERATION_INLINE_FALLBACK`), `docs/runbooks/generation-executor.md` |
| A3 whole-funnel entitlement | done | `src/lib/ai/funnel-entitlement.ts`, called from launch (`:1124`), start-agent (`:2963`), resume (`:3177`) |
| A4 truncation is not a dead letter | done | `completion-gate.ts` (`truncatedPaths`/`missingPaths`), `run-agent.ts:4056` |
| A5 budget arithmetic closes | done | `budget.ts` (`WORKER_FUNCTION_LIMIT_MS` 600 s, `checkPipelineFitsBudget`), `agent.ts` (`PREVIEW_TIMEOUT_MS` 180→60 s), `worker.ts` startup report |
| A6 preview is derived | done | `REQUIRED_CREATE_PATHS` drops `preview.html`; `src/lib/preview-derivation.ts`; `run-agent.ts:4106` |
| A7 outage is not a decision | done | `action-router.ts:172`, route `modelUnavailable`, composer `conversation/[id]/page.tsx:242` |
| B2 preflight before the click | **fixed this pass** | see below |
| B3 GitHub off the critical path | done | `MAVLY_DEPLOYMENT_SOURCE_TOKEN` threaded to `ensureDeploymentRepositorySource` |
| B4 share link as day-one publish | done | `src/lib/hosting/share-link.ts`, `api/share/[token]`, `ShareLinkPanel` |
| C1 verification in the completion path | done | `handOffVerification` (`run-agent.ts:4524`) → durable queue |
| C2 screenshot evidence | done | `src/lib/sandbox/screenshot.ts`, migration `100` |
| C3 bounded repair, cap 2 | done | `clampMaxRepairs` hard cap 2, `finalizeRepairable` |
| C4 design tokens in every batch | done | `src/lib/ai/design-system.ts`, `agent.ts:1283` |

### Fixed in this pass

**B2 was two-thirds wired.** The server computed `publishPreflight(...)` and put it
on the `deployments/status` response, but:

1. the wire shape was the pure module's (`owner`, `action`), while
   `DeploymentPreflight` in `vcaas-types.ts` declared (`userActionable`, `summary`);
2. no client read it at all, so the dialog still showed only
   `availability.message` — the single first-blocker 503 the plan set out to
   replace.

Now the route projects the module's result into the declared wire shape, and
`DeployControl` prefers the preflight summary and enumerates the user-actionable
blockers as a list. Operator blockers are never rendered as a user to-do.

Also corrected while there: the preflight was passed
`railwayConfigured: eligibility.eligible === true`, which conflates "the provider
is configured" with "this project is allowed by the canary". A canary-excluded
project therefore reported `RAILWAY_HOSTING_DISABLED` — a false statement that
sends an operator hunting for a switch that is already on. It now reads
`isRailwayConfigured()`; the canary refusal keeps its own accurate code in
`availability`.

**A4 had no fixture.** The audit described a truncated-with-progress /
truncated-without-progress pair; neither existed in `tests/`. Both are now in
`tests/generation-completion-evidence.test.ts`, pinning `truncatedPaths` surviving
a mixed incomplete set and `hasRecoverableTruncationProgress` on both sides.

### Still open

- **Step 1 / R1 is unverified.** `.env.local` has `NEXT_PUBLIC_SUPABASE_URL` and
  `OPENROUTER_API_KEY` set, `SUPABASE_SERVICE_ROLE_KEY` empty, and nothing is
  listening on 54321/54322. PostgREST needs that key, so the `project_runs` query
  is still an operator action:
  `select dispatch_mode, stage, lease_token, next_attempt_at, error_code from project_runs order by created_at desc limit 20;`
- **A5 fits with zero margin.** `60 + 3×150 + 60 = 570 s` against a 570 s budget.
  Any per-phase increase re-breaks it; the worker startup report will say so.
- **No tests exist** for `funnel-entitlement`, `executor-liveness`,
  `publish-preflight`, `preview-derivation`, `share-link`, `screenshot` or
  `design-system`. They are pure and unit-testable; that is the next honest step.
