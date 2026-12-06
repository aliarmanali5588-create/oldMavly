# OpenHands greenfield benchmark (experimental)

Status: **experimental, admin-only, off by default, never connected to
production generation.**

This document describes the actual implementation in `openhands-bench/`,
`infra/e2b-openhands/`, `src/lib/openhands-bench/` and
`src/app/api/adminsh/bench/openhands/route.ts`. It is not a product feature and
does not replace `generateApp`, the durable worker, verification, credits,
payments or hosting.

## 1. Objective

Take one admin-supplied website prompt and produce a complete Vite + React +
TypeScript site inside a disposable E2B sandbox, prove it with a real
`npm run build`, repair a bounded number of build failures, and return files
and metrics. Nothing is persisted.

## 2. Components

```
Admin browser
  │  POST/GET/DELETE /api/adminsh/bench/openhands   (session + admin RPC)
  ▼
Mavly Next.js route  ── server-only bearer ──►  Railway Python sidecar
  (no DB writes)                                  (FastAPI supervisor)
                                                   │ spawns one worker process
                                                   ▼
                                              OpenHands SDK 1.66.0
                                                   │ LLM: OpenRouter
                                                   │ tools: custom executors
                                                   ▼
                                              E2B sandbox (disposable)
                                                   │ npm install / npm run build
                                                   ▼
                                              files + metrics (in memory)
```

| Layer | File | Responsibility |
|---|---|---|
| Admin route | `src/app/api/adminsh/bench/openhands/route.ts` | Session + `requireAdmin()`, payload bounds, per-instance admission, start + bounded poll, status, cancel |
| Server client | `src/lib/openhands-bench/client.ts` | Bearer HTTP, no retries, run-id validation, typed failures |
| Config | `src/lib/openhands-bench/config.ts` | Off-by-default flag, https origin, ≥32-char token, bounded waits |
| HTTP supervisor | `openhands-bench/app/service.py` | Bearer auth, concurrency, child process, hard wall clock, cancel, preflight |
| Worker | `openhands-bench/app/worker.py` | Sandbox → SDK → generate → build → repair → capture → metrics → cleanup |
| SDK boundary | `openhands-bench/app/sdk_runtime.py` | Lazy import, version/surface check, LLM/agent/conversation, usage extraction |
| Workspace adapter | `openhands-bench/app/e2b_workspace.py` | `LocalWorkspace` subtype relaying every operation to E2B |
| Tool executors | `openhands-bench/app/tools.py` | Terminal and file-editor actions executed in E2B |
| Provider boundary | `openhands-bench/app/e2b_sandbox.py` | Official `e2b` 2.67.1 SDK only |
| Metrics | `openhands-bench/app/metrics.py` | Duration/token/cost assembly without inventing values |
| Template | `infra/e2b-openhands/` | Separate pinned image (Python 3.12.8 + Node 24.22.2) |
| Deployment | `openhands-bench/Dockerfile`, `openhands-bench/railway.json` | Railway Python service (Root Directory `openhands-bench`) |

## 3. The adapter decision (important)

OpenHands SDK 1.66.0 does **not** provide an E2B workspace, and its public API
has two constraints that rule out the naive design:

1. `Conversation(...)` returns `LocalConversation` for anything that is not a
   `RemoteWorkspace`, and `LocalConversation.__init__` asserts
   `isinstance(workspace, LocalWorkspace)`.
2. `TerminalTool.create` / `FileEditorTool.create` construct host-local
   executors, and the terminal tool requires a local directory.

The approved constraints were: use documented public SDK interfaces, never use
the legacy CLI or the agent-server's internal HTTP/WebSocket protocol, and never
put the OpenRouter key in the sandbox. The implementation therefore:

- subclasses the public `LocalWorkspace` (`E2BWorkspace`) and overrides
  `execute_command`, `file_upload`, `file_download`, `git_changes` and
  `git_diff` to call E2B;
- constructs the public `TerminalTool` and `FileEditorTool` with custom
  `ToolExecutor` implementations (`E2BTerminalExecutor`,
  `E2BFileEditorExecutor`), preserving the LLM-facing schema;
- sets `working_dir` to an empty local scratch directory (used only for the
  SDK's local skill/memory discovery and its `mkdir`) while all project paths
  are under `/home/user/project` in the sandbox;
- keeps the SDK, LLM client and keys in the sidecar process.

This is public-API usage. It is also the only design found that satisfies all
constraints simultaneously. It is **not verified against a live SDK install**.

## 4. Generation lifecycle

1. Admin POST is authorized by `requireAdmin()` (session + `current_user_admin_status()`).
2. Mavly validates prompt length/control characters and starts a sidecar run.
3. The sidecar validates the internal bearer, applies its concurrency and rate
   limits, and spawns `python -m app.worker` with the prompt on stdin. Secrets
   stay in the inherited environment, never argv.
4. The worker imports the pinned SDK and checks its public surface.
5. It creates a disposable E2B sandbox from the **experimental template only**.
6. It builds the LLM (fixed `deepseek/deepseek-v4.1-flash` through OpenRouter,
   streamed with a 120 s idle limit), the E2B workspace, the custom tools and
   the agent.
7. The agent plans and writes the project through terminal/file-editor actions.
8. The worker independently runs `npm install` and `npm run build`, and requires
   `dist/index.html` to exist.
9. On failure it sends the captured compiler output back to the **same**
   conversation for a bounded repair attempt, then rebuilds.
10. It captures files (excluding `node_modules`, `.git`, `dist`, `.next`),
    scans them for its own credentials, and assembles metrics.
11. It destroys the sandbox and deletes the local scratch directory.
12. The supervisor returns the result; Mavly relays it to the admin.

The admin route waits up to `MAVLY_OPENHANDS_BENCH_WAIT_SECONDS` (default 240)
and then returns `202` with the run id. The UI/operator polls `GET` with the
same id. This avoids pretending a platform function can hold a 15-minute
request.

## 5. Limits and cancellation

| Control | Default | Enforced by |
|---|---|---|
| Concurrent runs | 1 (max 4) | Sidecar semaphore + route in-flight counter |
| Requests per minute | 6 | Sidecar sliding window |
| Starts per admin / 10 min | 5 | Route (per instance) |
| Prompt | 20–6000 chars | Both layers |
| Agent steps | 60 (10–200) | `max_iteration_per_run` per run |
| Repair attempts | 2 (0–3) | Worker loop |
| Model requests | 80 (10–300) | Step-boundary guard |
| Total tokens | 1.5M (50k–5M) | Step-boundary guard |
| Cost | $1.50 ($0.01–$20) | `max_budget_per_run` + step-boundary guard |
| Wall clock | 900 s (120–1800) | Supervisor kills the process group |
| Sandbox lifetime | 1080 s (must exceed wall clock +60) | E2B + supervisor kill-by-id |
| Install/build command | 300 s / 420 s | Per-command E2B timeout |

Cancellation kills the worker process group and calls E2B kill-by-id. A model
request already sent cannot be un-sent; the run is still stopped and the
sandbox is destroyed.

**Budget honesty:** `max_budget_per_run` and the callback are checked at agent
step boundaries. They are not a pre-request hard cap. The hard stops are the
wall clock, sandbox lifetime and OpenRouter key limits. The architecture does
not claim a strict per-request spend ceiling.

## 6. Security model

**Credentials**

- The benchmark's OpenRouter key: sidecar only. Never in the sandbox env,
  argv, prompt, logs, result or generated files. (Mavly's separate
  image/inline OpenRouter key on Vercel is unrelated and is never sent here.)
- E2B key: sidecar only. The browser never sees a sandbox id or URL.
- Internal bearer: ≥32 chars, constant-time comparison, never logged.
- Use a distinct internal token, not an OpenRouter or E2B key; the code does
  not enforce inequality, so this is an operator requirement.

**Sandbox**

- Disposable, fixed experimental template, bounded lifetime.
- The generator is instructed to write only `/home/user/project`. The sandbox
  user owns `/home/user`, so this is a prompt/tool-path rule, not a hard
  filesystem boundary inside the disposable VM.
- Generated code never executes on a Mavly host; the sidecar only relays
  commands to E2B.
- Outbound network is enabled because `npm install` requires the registry. This
  is a documented residual risk; it is not presented as network isolation.
- No service credential, project id, Supabase URL or customer record is placed
  in the sandbox.

**API**

- Admin-only at Mavly, then bearer-only at the sidecar.
- Body size cap, prompt validation, `extra="forbid"` request models.
- No model, command, path, env var, budget or template field is accepted.
- Results are in memory only and expire after one hour / 50 runs.

**Agent**

- Fixed model and provider, no fallback or switching.
- Step, repair, wall-clock, token/cost and sandbox limits.
- Terminal/file-editor executors refuse interactive input/reset and `undo_edit`
  rather than faking success.
- `.env`/key-shaped generated files fail the result; credential matches are
  redacted and fail the run.

**Isolation from production**

The sidecar has no SQL, no migration, no Supabase client and no `project_files`,
`project_runs`, credits, payments, generation queue, verification, hosting or
deployment access. The Mavly route performs only the existing `requireAdmin()`
session/admin-status check; it writes no benchmark row. No production E2B
template is used. The only modified existing files are `.env.example` and
documentation.

## 7. Metrics semantics

| Metric | Meaning |
|---|---|
| `totalDurationMs` | Worker start → result assembly |
| `sandboxCreationMs` | Worker start → E2B create returned |
| `sandboxElapsedSeconds` | Sandbox create → metrics assembly (not the configured lifetime) |
| `agentInitializationMs` | LLM/tools/agent/conversation construction |
| `firstModelResponseMs` | First `ActionEvent` observed (proxy for first model turn) |
| `firstPreviewReadyMs` | First verified `dist/index.html`; **not** a served URL |
| `buildDurationMs` | Last `npm run build` |
| `totalBuildDurationMs` | Sum of all builds, including repairs |
| `agentSteps` | Observed `ActionEvent` count |
| `modelRequests` | SDK metric if exposed; otherwise `null` |
| tokens | SDK accumulated prompt/completion/total; missing stays `null` |
| `costs.openRouter` | SDK/LiteLLM **estimate**, `source: "sdk_estimate"` |
| `costs.e2b` | Operator-rate **estimate**; `null` unless rates are set |
| `repairAttempts` | Completed repair turns |
| `buildSucceeded` | Last build exit 0 **and** `dist/index.html` exists |
| `generatedFileCount` | Captured files (excluding vendor/build trees) |
| `failureReason` | Explains a non-OK result |
| `agentError` | SDK/agent interruption code, if any; a build pass does not hide it |

An actual OpenRouter invoice is not queried. An E2B invoice is not queried.

## 8. Verification status

**STATICALLY VERIFIED (from source/registry inspection, not execution)**

- `openhands-sdk==1.66.0` and `openhands-tools==1.66.0` exist on PyPI.
- The SDK names/signatures used were read from the v1.66.0 source:
  `BaseWorkspace`, `LocalWorkspace`, `CommandResult`, `FileOperationResult`,
  `ToolExecutor`, `ToolDefinition`, `TerminalAction/Observation/Tool`,
  `FileEditorAction/Observation/Tool`, `Conversation`, `LLM.metrics`.
- `e2b==2.67.1` exists; `Sandbox.create`, `commands.run`,
  `CommandExitException`, `files.read/write` and `Sandbox.kill` signatures were
  read from the published wheel.
- The Python base image digest and the Node 24.22.2 tarball checksum were read
  from Docker Hub / nodejs.org.
- No production generation file, database or migration was changed.

**PARTIALLY VERIFIED**

- The adapter design matches the public contracts, but a type-level mismatch
  inside the SDK can only be found by installing and running it.
- Secret-scan and redaction logic are reviewed but not exercised.

**NOT VERIFIED (no credentials or deployment access were available, and the
repository forbids agents from running automated verification)**

Every runtime item: service start, SDK import, OpenRouter connectivity, model
response, tool calling, E2B create, workspace commands, file upload/download,
generation, install, build, repair, timeout/cancel, metrics, non-admin HTTP
rejection, Railway deployment, template build, and any production-database
assertion. See the runbook checklist.

## 9. Known limitations and remaining risks

1. **No live run.** This is the largest limitation; the design is unproven.
2. SDK internals may change on any version bump; the surface check fails closed
   rather than guessing.
3. The budget guard is step-boundary, not pre-request. It also depends on
   LiteLLM's pricing catalog: if the model is unpriced, the reported cost can be
   zero/unknown and the token/request/step guards are the effective bound.
4. Sandbox egress is open for package installation; a prompt-injected agent
   could fetch a URL. No Mavly secret is reachable from the sandbox.
5. The file editor does not implement `undo_edit`; it returns a truthful error.
6. Results and run ids disappear on sidecar restart (persistence prohibited).
7. The admin route's rate limit is per instance; the sidecar's own limits are
   the shared backstop.
8. The sandbox is not a security boundary for untrusted npm packages beyond
   E2B's VM isolation; dependency install runs package lifecycle scripts
   because Vite/esbuild need them. The prompt forbids authoring install
   scripts, but this is not a proof.
9. No preview URL, screenshot, browser test, Lighthouse score or visual review
   is produced.
10. A hard-killed worker can leave its unique local `/tmp` scratch directory
    (SDK persistence and prompt metadata) until the Railway container is
    replaced. It contains no provider key or sandbox credential, and the normal
    path deletes it.

## 10. Rollback

No database or hosted resource is created by Mavly. Rollback is:

1. Unset `MAVLY_OPENHANDS_BENCH_ENABLED` (or remove the three Mavly variables)
   and redeploy the Next.js app. The admin route then returns
   `503 BENCH_NOT_CONFIGURED`.
2. Stop/delete the Railway sidecar service.
3. Optionally delete the experimental E2B template after confirming no run is
   active.
4. No migration, table, credit, payment or project row needs reverting.

See `docs/runbooks/openhands-benchmark.md` for the operational checklist.
