# Phase 13 — Live runtime preview sandbox (E2B)

Status: **implemented, off by default, and not executed against a live E2B
account in this repository.** The code, migration and unit tests exist; no real
sandbox, install, dev server or preview was created while writing it. See
“Unverified” at the end before treating any of it as production-ready.

This phase adds one capability: **for a generated web project, run its real
development server in an isolated E2B sandbox and show it in the workspace**,
with bounded install/start/readiness steps, authenticated diagnostics and real
runtime evidence for QA, Security and Repair. Three framework adapters are
supported: **React + Vite**, **Next.js** and **Expo + React Native Web**.

It does not replace the generation engine, the static preview, the verification
sandbox, hosting, images, credits or the seven-agent role mapping.

## 1. What is authoritative

| Concern | Authority |
|---|---|
| Project source | `project_files`, written only by `generateApp` |
| Generation job, lease, checkpoints | `project_runs` / `project_run_batches` |
| Browser preview | `/api/preview/{id}` (static) — unchanged |
| Verification (`passed`) | `project_verifications` (Phase 3/4) — unchanged |
| Live preview lifecycle | `project_runtime_sandboxes` (migration 34), live sync (migration 57), cleanup outbox (migration 58) |
| Provider key | server-only `E2B_API_KEY` |
| E2B sandbox filesystem | disposable copy, never authoritative |

The sandbox is a **runtime**, not a source of truth. Nothing the sandbox writes
(installed packages, caches, build output, edits) reaches `project_files`. If the
sandbox expires, it is rebuilt from the current persisted files.

## 2. Configuration and rollout

Off unless the deployment prerequisites are present:

```
MAVLY_RUNTIME_SANDBOX_ENABLED=1
E2B_API_KEY=<server-only key>
MAVLY_RUNTIME_SANDBOX_TEMPLATE=<actual E2B template name or ID>
NEXT_PUBLIC_SUPABASE_URL=<project url>
# OPTIONAL temporary restriction; empty or `*` = every eligible project
# MAVLY_RUNTIME_SANDBOX_PROJECTS=<explicit project ids>
```

There is no per-project allowlist by default. Every project the caller owns is
eligible when the persisted files are a supported React + Vite, Next.js or
Expo web app; ownership, RLS, the framework detector and the per-user/lifetime
limits are the controls.

The template is required. Other runtime limits are optional and bounded:

| Variable | Default | Range |
|---|---|---|
| `MAVLY_RUNTIME_SANDBOX_TEMPLATE` | required | Exact E2B template name or ID; no default or provider fallback |
| `MAVLY_RUNTIME_SANDBOX_PORT` | `5173` | 1024–65535 |
| `MAVLY_RUNTIME_SANDBOX_MAX_LIFETIME_SECONDS` | `1800` | 120–3600 |
| `MAVLY_RUNTIME_SANDBOX_IDLE_SECONDS` | `600` | 60–lifetime |
| `MAVLY_RUNTIME_SANDBOX_CREATE_TIMEOUT_SECONDS` | `120` | 30–300 |
| `MAVLY_RUNTIME_SANDBOX_INSTALL_TIMEOUT_SECONDS` | `120` | 30–420 |
| `MAVLY_RUNTIME_SANDBOX_STARTUP_TIMEOUT_SECONDS` | `60` | 20–180 |
| `MAVLY_RUNTIME_SANDBOX_PROVIDER_TIMEOUT_SECONDS` | `20` | 1–60 |
| `MAVLY_RUNTIME_SANDBOX_SWEEP_BUDGET_SECONDS` | `20` | 1–60 |
| `MAVLY_RUNTIME_SANDBOX_MAX_FILES` | `400` | 10–1000 |
| `MAVLY_RUNTIME_SANDBOX_MAX_FILE_BYTES` | `262144` | 1024–2 MiB |
| `MAVLY_RUNTIME_SANDBOX_MAX_TOTAL_BYTES` | `4194304` | 16 KiB–16 MiB |
| `MAVLY_RUNTIME_SANDBOX_MAX_ACTIVE_PER_USER` | `2` | 1–5 |
| `MAVLY_RUNTIME_SANDBOX_MAX_ACTIVE_GLOBAL` | `20` | 1–200 (operator assumption: confirm the E2B account ceiling) |
| `MAVLY_RUNTIME_SANDBOX_CREATIONS_PER_WINDOW` | `10` | 1–100 |
| `MAVLY_RUNTIME_SANDBOX_CREATION_WINDOW_SECONDS` | `3600` | 60–86400 |
| `MAVLY_RUNTIME_SANDBOX_QA_EVIDENCE` | off | shares runtime evidence with QA/Security |
| `MAVLY_RUNTIME_SANDBOX_QA_BUILD` | off | enables the one approved `vite build` action |

`MAVLY_RUNTIME_SANDBOX_IDLE_SECONDS` is an activity-extension window, not an
inactivity timeout: a read does not shorten a sandbox and no extension can exceed
`created_at + MAX_LIFETIME_SECONDS`.

A malformed limit is **rejected** (fallback used, `invalid_limit` reported), not
silently clamped to a different value. A lifetime that cannot contain the create,
install and startup budgets plus provider latency and a safety margin is rejected
with `invalid_lifetime_budget`. A half-configured deployment fails closed
with `RUNTIME_SANDBOX_NOT_CONFIGURED` and the workspace keeps the static preview.

Production runs are dispatched to the platform-wide durable worker, which is the
execution context for QA/Security evidence. Local and preview runs remain inline;
the runtime route itself does not depend on a worker project allowlist.

Migration **34** creates the table, lifecycle RPCs, RLS and schema marker.
Migration **57** expands the stored framework check to
`react_vite | nextjs | expo_web` and adds the owner-checked
`sync_runtime_sandbox` RPC. Migration **58** adds a cascade-safe, service-role
cleanup outbox with fenced leases/retries, queues expiry and stop work, preserves
provider IDs in a `BEFORE DELETE` trigger, and prevents authenticated direct
updates from marking a session stopped. All are additive; apply 57 after 34 and
58 after 57 before deploying the cleanup-aware application code. Migration 58
backfills historical terminal rows for idempotent E2B cleanup reconciliation.

Migration **64** is required by this application version and adds the reliability
hardening that must be enforceable in the database:

- `begin_runtime_sandbox_v2` enforces the per-user active quota, a per-user
  creation-rate window and a platform-wide active ceiling in one transaction under
  a fixed advisory-lock order (`project → user → global`) using 64-bit
  `hashtextextended` keys. The original 7-argument `begin_runtime_sandbox` remains
  as a backward-compatible wrapper for an older caller during rollout.
- `update_runtime_sandbox` becomes **service-role only**. A browser can request
  start/stop/sync through owner-checked RPCs but can no longer move a lifecycle
  row itself. The stored preview URL must be an exact `https://<label>.e2b.app`
  host whose label belongs to the started port.
- `expire_runtime_sandboxes` no longer expires `stopping` rows; only confirmed
  provider cleanup finalizes a stop. The status read path follows the same rule:
  it never probes provider liveness or writes a terminal state for a `stopping`
  row, and only re-enqueues the idempotent cleanup job.
- `fail_stale_runtime_sandboxes` recovers a start that stopped recording progress
  using a server-derived threshold, and `runtime_sandbox_cleanup_backlog` exposes
  the outbox state for operator alerting.

Migration 64 is additive, drops no column and deletes no row. Without it the
preview reports `MIGRATION_REQUIRED` / `migration_required`.

## 3. SDK and adapter

`package.json` pins `e2b@^2.62.0`; `package-lock.json` resolves `e2b@2.62.0`.
The SDK is loaded lazily by `src/lib/runtime-sandbox/provider.ts`, so tests and
deployments with the flag off never import it.

`src/lib/runtime-sandbox/e2b-provider.ts` is the only file that touches the SDK.
It implements the typed `RuntimeSandboxProvider` surface:

| Mavly operation | E2B SDK call (`2.62.0`) |
|---|---|
| create | `Sandbox.create({ template, timeoutMs, metadata, apiKey })` |
| connect | `Sandbox.connect(id, { apiKey, timeoutMs? })` |
| liveness | `sandbox.isRunning()` |
| write files | `sandbox.files.makeDir` + `files.write([{ path, data }])` |
| remove files | `sandbox.files.remove(path)` |
| run bounded command | `sandbox.commands.run(cmd, { cwd, timeoutMs })` |
| background server | `sandbox.commands.run(cmd + redirect, { background: true, timeoutMs: 0 })` → `pid` |
| process list / kill | `sandbox.commands.list()` / `commands.kill(pid)` |
| read log | `files.exists` + `files.read(path)` (text) |
| preview host | `sandbox.getHost(port)` |
| deny egress | `sandbox.updateNetwork({ denyOut: ["0.0.0.0/0"] })` |
| destroy | `sandbox.kill()` |

Every call is wrapped by `guard()`: a provider exception becomes one of
`not_found`, `timeout`, `rate_limited`, `invalid_input`, `not_configured` or
`provider_error` with a **fixed message**. Provider bodies, request URLs and the
API key never reach a route, the database or a log.

`Sandbox.connect` reuses a persisted sandbox by id. Mavly never keeps an SDK
object in memory across requests; every operation reconnects with the server key.

The authenticated admin-only `POST /api/adminsh/e2b/connection-check` route
uses the same adapter to create one short-lived sandbox, run
`echo MAVLY_E2B_CONNECTED`, verify the exact output, and terminate the sandbox
in a `finally` block. It reports only sanitized status and never returns the key.
The route explicitly uses the Node.js runtime. The resolved SDK package declares
Node.js `>=22.19.0`; deploy this route on a compatible Node.js runtime. It does
not require turning on the customer live-preview flag or changing provider
selection.

## 4. Lifecycle

```
provisioning → syncing → installing → starting → ready
                                      ↘ failed
any active state → stopping → stopped
any active state → expired
```

`ready` requires **all** of: a validated dev-server PID, a provider-reported port,
a server-validated E2B preview host, and a server-side request to that host
returning 2xx/3xx. A submitted command is never readiness.

The transition table exists twice and both reject the same jumps:

* `canTransitionRuntimeState` in `types.ts` (service);
* `runtime_sandbox_transition_allowed` in migration 34 (database).

`ready` is reachable only from `starting`; a terminal state is final and a late
provider response cannot resurrect it (`RUNTIME_SANDBOX_TERMINAL`).

One active row per project is enforced by a partial unique index plus a
transaction-scoped advisory lock in `begin_runtime_sandbox`. Two concurrent
lifecycle requests resolve to one row (the second is `RUNTIME_SANDBOX_BUSY`),
never two installs or two dev servers. A fresh start older than the derived
budget is abandoned explicitly (row `failed`, `STALE_START`) rather than
duplicated.

Reconnect is a GET: the owner-visible row holds the validated preview URL, port
and checks. Expiry is reconciled on read (`expires_at` elapsed → `expired`) and
by the worker's bounded `expire_runtime_sandboxes` sweep, which also destroys the
provider sandbox. Stop is idempotent: kill the recorded PID, destroy the sandbox,
finalize `stopped`; a second stop is `already_stopped`.

### Automatic orchestration (`ensure`)

Mavly owns the runtime; the workspace never starts, restarts, stops or syncs a
sandbox. `POST /api/runtime/{id} { action: "ensure" }`
(`ensureRuntimeSandbox` in `service.ts`) is the one idempotent entry point, and
the server makes every decision:

| Durable state | Observation | Action |
|---|---|---|
| active `ready` | source hash matches | renew provider + row lifetime, `reused` |
| active `ready` | source hash differs | copy changed files, `synced` (HMR applies them) |
| active `ready` | no preview URL, or a failed sync | confirmed stop, then one fresh start |
| `provisioning`/`syncing`/`installing`/`starting` | another request owns it | `waiting` |
| `stopping` | provider termination not confirmed | `waiting` |
| `failed`/`expired`/none | recovery budget available | one automatic start |
| `failed` | budget exhausted | truthful failure; no loop |

The workspace calls `ensure` once per `projectId:refreshKey` — when the
workspace opens and when a generation finishes (`refreshKey` advances). A call is
an intent, never a claim: `ready` is still shown only after the readiness probe.
The request is detached from the browser's abort signal on purpose, so closing a
tab does not cancel provisioning; an abandoned sandbox is still destroyed by the
lifetime sweep and the cleanup outbox.

Resume is deliberately equivalent to a fresh start. A sandbox is disposable and
is materialized from `project_files`, so a provider-expired session is
re-provisioned from the authoritative source instead of pretending a dead
provider object was resumed. Mavly does not pause/resume E2B memory snapshots.

### Bounded automatic recovery (`recovery.ts`)

The recovery policy is pure and reads only the durable row:

* at most **3** automatic attempts per source hash (`MAX_RUNTIME_AUTO_RECOVERY_ATTEMPTS`);
* two failures with the **same fingerprint** (failure code + first error line) on
  unchanged source stop the loop — a third sandbox would produce the same result;
* backoff of 0 s, 5 s, 30 s; scheduling pressure (quota, platform capacity,
  provider rate limit) waits instead of spending the budget;
* a new `source_hash` starts a fresh budget, so a genuine code change is retried;
* attempts, fingerprint and last failure are persisted in `diagnostics.recovery`
  on the terminal row, so the budget survives reloads, tabs and instances.

`GET /api/runtime/{id}` exposes only the sanitized result (`autoRecovery`:
`scheduled` / `waiting` / `exhausted`) and never the provider reference. An
explicit owner retry sends `reset: true`, which restarts the budget; database
quota, rate and active-ceiling limits still apply.

No new migration is required for automation: the budget is stored in the
existing bounded `diagnostics` column and every write uses the existing
migration 34/57/64 RPCs. Applying this code with the old workspace build is safe
(the extra `ensure` action is additive and the manual actions still exist).

## 5. File synchronisation

`paths.ts` is the boundary:

* relative POSIX paths only; absolute paths, `..`, backslashes, NUL bytes and
  unsafe characters are refused;
* `.env*`, `.npmrc`, `.git`, `node_modules`, `.next`, build output, caches,
  lockfile-adjacent binaries, keys, keystores, APK/AAB and native libraries are
  excluded;
* per-file and total byte caps and a file-count cap are enforced;
* every skipped file is reported; a skipped required file for the detected
  framework (`package.json`, plus `index.html` for React + Vite) fails the start
  instead of producing an unexplainable framework error;
* only paths Mavly previously synced are removed on resync, so a file the sandbox
  created is never deleted by accident.

The file list comes from `listFiles(projectId, client)` through the caller's RLS
client. The generated-source hash (`sha256` over sorted path+content) decides
reuse: a ready sandbox with the same hash is reused and its expiry extended; a
changed hash is synced into the running sandbox, and only an unusable ready
session (no preview URL, or a failed sync) is stopped and rebuilt. Sandbox
writeback is **not implemented**: source changes only enter through `generateApp`.

### Live file sync (HMR)

`POST /api/runtime/{id} { action: "sync" }` (and the automated `ensure` path)
copies the current authoritative files into an **already `ready`** sandbox
(`syncRuntimeSandbox` in `service.ts`):

* it never creates a sandbox, installs dependencies or starts a server;
* only changed files are written, and previously synced paths that disappeared
  are removed (never a file the sandbox created);
* the dev server's own watcher applies the change (Vite, Next.js or Metro HMR),
  so a small edit does not pay for a restart;
* it records the new source hash and synced paths through migration 57's
  `sync_runtime_sandbox` RPC, which only updates a `ready` row — it cannot change
  state, port, preview URL or provider reference, and it cannot resurrect a
  terminal session;
* a project whose detected framework changed is refused with “restart instead of
  syncing”, because HMR cannot swap the server itself.

The workspace triggers this automatically through `ensure` once when the source
revision advances (`refreshKey`) after a generation run finishes. There is no
manual Sync, Start or Stop control. Viewport, orientation, zoom and reload are
presentation-only and never touch the sandbox or its source hash.

Mid-run sync is deliberately not performed: copying a half-generated batch can
leave the dev server with missing imports and produce misleading error noise.
The finished run's source state is the first state that is safe to preview.

## 6. Supported projects and commands

Detection uses persisted files, not the planner's claim:

* a Next.js project is recognised from a `next` dependency or a `next.config.*`
  file and needs a real router entry (`app/layout.*`, `app/page.*`,
  `pages/_app.*` or `pages/index.*`); without one it returns
  `missing_entry_module` instead of starting a server with nothing to render;
* an Expo project is recognised from an `expo`/`expo-router` dependency (or an
  app config) and requires **all** of: `react-native-web` declared, an
  `app.json`/`app.config.*`, and an entry (`app/_layout.*` for Expo Router, or a
  root `App.*`/`index.*`). A native-only Expo app returns `expo_web_unsupported`;
  a missing config/entry returns `missing_expo_entry`;
* other declared frameworks (`nuxt`, `@sveltejs/kit`, `astro`,
  `@remix-run/react`, `@angular/core`) return `unsupported_framework` naming the
  framework, not a misleading "missing vite" message;
* React + Vite: `package.json` declares `react` **and** `vite`, a root
  `index.html` declares a local `<script type="module" src=...>`, and that entry
  module exists;
* only npm is supported; a yarn/pnpm/bun lockfile is refused.

Mavly never adds a dependency, rewrites `package.json` or converts a lockfile to
make a project eligible. A project that needs a framework dependency must
already declare it and commit a consistent manifest; otherwise it is reported
honestly and keeps the static preview.

### The four states an absent root `package.json` can mean

A single "this project has no package.json at its root" sentence used to cover all
of them, which turned a transient or by-design state into a defect report. They
are now separate reasons, each with its own copy:

| State | Reason | Remedy |
|---|---|---|
| nothing saved yet (mid-generation, new project) | `no_project_files` | generate or import first |
| a static HTML project (`index.html` / `public/index.html`, no manifest) | `static_site` | use the static preview; no manifest is missing |
| a manifest that exists only under a subdirectory | `nested_package_json` (names the path) | move it to the root yourself; Mavly never moves files |
| a Node-shaped project with no root manifest | `missing_package_json` | add one; Mavly never generates or overwrites a manifest |

Detection reads exactly `project_files.path` and never rewrites a path, so an
absent root manifest really is absent from the saved files — the previous message
was a misdiagnosis of *which* state the project was in, not a wrong-root or
lost-write bug. Status was also a one-shot read: the workspace now re-reads it once
per finished run, so a status captured while the project was still empty can no
longer outlive the generation that filled it.

Unsupported projects return `RUNTIME_SANDBOX_UNSUPPORTED` with the exact reason;
the static preview remains.

Commands are fixed, server-generated, and never browser-supplied:

```
npm ci|install --ignore-scripts --no-audit --no-fund --no-progress

# React + Vite
./node_modules/.bin/vite --host 0.0.0.0 --port <validated> --strictPort

# Next.js
./node_modules/.bin/next dev --hostname 0.0.0.0 --port <validated>

# Expo web (non-interactive; the CLI is invoked directly)
env CI=1 ./node_modules/.bin/expo start --web --host lan --port <validated>

# QA build only, separately enabled
./node_modules/.bin/vite build
./node_modules/.bin/next build
./node_modules/.bin/expo export --platform web --output-dir dist
```

`--ignore-scripts` is the security decision: lifecycle scripts (`preinstall`,
`install`, `postinstall`, `prepare`) from generated code never execute. The
tradeoff: a dependency that genuinely needs a native build step fails honestly
instead of running untrusted code. Package `scripts` are not executed at all;
the framework's local binary is invoked directly.

The adapter shell-quotes each argument as defence in depth. The HTTP route accepts
only `ensure`, `start`, `restart`, `stop`, `sync` or `build` (plus an optional
`reset` boolean for an explicit recovery retry); there is no body field for a
command, path, port, environment variable or provider key. The workspace only
uses `ensure`, `build` is not exposed, and `start`/`stop`/`sync` remain for
explicit API callers.

## 7. Preview security

* The preview URL is constructed only in `previewUrlFromProvider`, from the
  provider's host, and only when it is a canonical `https://<label>.e2b.app`.
* A stored URL is re-validated on every read (`previewHostFromUrl`), **and** its
  label must belong to the port Mavly started (`previewHostMatchesPort`), so a
  validated-but-wrong host for another service cannot be embedded.
* A same-host readiness redirect is followed up to three hops, revalidating each
  destination; an off-host or credential-bearing redirect ends the probe without a
  request to the new location.
* A dependency whose `package.json` spec is not an npm-registry spec (`git`, `http`,
  `file:`, tarball) is refused before install, so `--ignore-scripts` is not the only
  protection.
* The iframe uses `sandbox="allow-scripts allow-same-origin allow-forms
  allow-popups allow-modals"` with `referrerPolicy="no-referrer"`: no top
  navigation, no downloads, no Mavly origin. `allow-same-origin` is the E2B
  origin's storage, not Mavly's.
* The device frame (`RuntimeDeviceFrame`) is presentation only. Its inbound
  `postMessage` listener accepts an event only when `event.origin` exactly equals
  the validated preview origin, and reads only the documented
  `mavly:preview:error` shape. Viewport, orientation, zoom and fullscreen change
  CSS geometry; reload remounts the iframe only. None of them starts, stops,
  syncs or restarts the sandbox.
* No E2B key, internal token or Mavly cookie is placed in the preview document.
* Egress is denied after dependency installation. The dev server needs inbound
  traffic only; if E2B refuses the update, the row records
  `egressRestricted: false` instead of claiming the stronger guarantee.

**Residual risk:** E2B preview hosts are publicly reachable by URL unless the
provider project is configured otherwise. The host label is unguessable but the
URL itself is not an authentication factor. Mavly does not proxy the preview
(no authenticated proxy exists), so a private preview is **not** claimed. Treat a
live preview URL as a secret. If a private preview is mandatory, leave
`MAVLY_RUNTIME_SANDBOX_ENABLED` off (or set an explicit
`MAVLY_RUNTIME_SANDBOX_PROJECTS` restriction); there is no per-project gate by
default.

## 7.1 Provider cleanup reliability

`stopping` is a durable intent, not proof of termination. Owner Stop enqueues an
outbox job, then calls the E2B adapter. The session reaches `stopped` only after
E2B confirms deletion or confirms that the sandbox is already absent, and the
service-role completion RPC atomically acknowledges the job and finalizes the
row. A provider failure leaves `stopping` plus a retryable outbox job and returns
a sanitized `RUNTIME_CLEANUP_PENDING` error.

Failed-start cleanup is tracked in the outbox independently of the terminal
`failed` session. A bounded worker sweep claims at most five jobs under a fenced
lease, retries provider failures with exponential backoff capped at 15 minutes,
and clears `cleanupIncomplete` only after provider confirmation. The sweep runs
while preview creation is disabled; it still requires the server-side E2B key
and service-role worker access.

The worker sweep is **wall-clock bounded** (`MAVLY_RUNTIME_SANDBOX_SWEEP_BUDGET_SECONDS`)
and checks the budget before each provider call, so a slow provider cannot consume
the generation tick. It does four things in order: expire lifetime rows (never
`stopping`), fail starts that stopped recording progress, drain the outbox, then
emit a `sandbox.cleanup.backlog` snapshot (`cleanupPending`, `cleanupProcessing`,
`cleanupOldestSeconds`, `cleanupFailedAttempts`, `cleanupThresholdExceeded`).
Anything it cannot finish stays durably queued for the next tick — never marked
successful and never forgotten.

A provider control-plane call (`connect`, `isRunning`, files, host, kill) is
bounded by the configured per-operation timeout. A transient provider outage is
reported (`sandbox.provider_unreachable`) and the row is preserved; it is never
destroyed by a read.

The outbox deliberately has no foreign keys to projects or runtime sessions.
Its `BEFORE DELETE` trigger copies provider IDs before a direct project/session
cascade, allowing the worker to terminate orphaned sandboxes after deletion.
The authenticated application delete path additionally stops and confirms the
project's active runtime before deleting the project; if cleanup is pending, the
delete is refused. Generation, credits and hosting do not depend on cleanup
success.

If Supabase is unavailable at the same time that a newly created E2B sandbox
cannot be terminated, no database can durably accept its ID. The server attempts
a service-role record-and-enqueue path for this race and reports/logs persistence
failure; E2B's configured maximum lifetime remains the final provider-side bound.

## 8. Agent integration

The runtime row is read through `evidence.ts`, which maps recorded facts to four
explicit checks (`install`, `dev_server`, `readiness`, `build`). Nothing is
inferred from a state name alone.

⚠️ **Evidence is bound to the source it ran.** The row stores `source_hash`; the
orchestrator recomputes the current source hash and refuses a session from an
older revision (`runtimeEvidenceMatchesSource`). A stale preview is reported as
`unavailable`, never as a ready pass or a failure of the new code.

**Practical consequence:** because a generation usually changes files, a preview
started before that run is stale for the new output until it is synced or
restarted. The workspace syncs the finished run's files automatically, but QA
evidence is still bound to the exact source hash it ran: `unavailable` (not a
pass) is reported for a stale session. This is a deliberate conservative limit,
not a claim that every run gets runtime QA evidence.

The following describes the retired specialist-orchestration integration and is
historical only; the `orchestration/engine.ts` execution path is no longer present:

* **Planner / UI-UX / Coding**: `generateApp` remains the only source writer.
* **QA / Security / Repair**: prior workflow records and runtime evidence do not
  authorize deployment or alter the unified-model generation path.
* **Deployment**: a running dev server, build or QA record is not an approval; the
  existing owner proposal gate still applies.

QA does not create a sandbox. Reading evidence never starts, restarts, installs
or spends provider time. The one approved QA build is an owner-triggered action
(`POST /api/runtime/{id} { action: "build" }`) and is off unless
`MAVLY_RUNTIME_SANDBOX_QA_BUILD` is set.

**Deliberate scope boundary:** the generation worker does **not** auto-start a
sandbox after every run. A live Vite install/start can take minutes, and doing it
inside the generation tick would compete with the queue and the run deadline.
The owner starts (or reconnects to) the preview from the workspace; a later QA or
Security review in a worker-dispatched run reads whatever that durable session
recorded. This means a fresh run's QA evidence is `unavailable` until a preview
has been started, and the projection says exactly that. It is not a silent pass.

## 8.1 Expo generation profile

The persisted project type stays `website`; Expo is a **generation profile**, not
a project type. A website run selects it only when:

* the prompt explicitly requests Expo / React Native (and does not negate it), or
* the current files already declare `expo`/`expo-router` or an app config, so an
  existing Expo project keeps its profile on later updates.

An Android project can never select it. The profile uses an Expo Router contract
(`package.json` with `"main": "expo-router/entry"`, `app.json` with
`"web": { "bundler": "metro" }`, `app/_layout.tsx`, `app/index.tsx`,
`README.md`), does not require `preview.html`, and disables the managed-database,
image-plan and static-Next.js verification paths for that run. All file writes,
checkpoints, snapshots and terminal accounting remain the existing website run.

## 9. Diagnostics and events

Terminal output is bounded (last 600 lines, 16 384 stored characters, 1 000 per
line) and redacted before persistence: ANSI escapes and control bytes are
stripped, `e2b_…`, `sk-…`, `npm_…`, JWTs, bearer tokens and URLs are replaced.
Environment variables are never captured. Logs are owner-visible through the
authenticated status route and are read on demand (`?logs=1`), not by a browser
poll that starts work.

Structured events reuse `src/lib/observability/events.ts`:
`sandbox.created`, `sandbox.sync.completed`, `sandbox.install.completed`,
`sandbox.server.started`, `sandbox.ready`, `sandbox.command.failed`,
`sandbox.start_failed`, `sandbox.expired`, `sandbox.stale_recovered`,
`sandbox.stopped`, `sandbox.egress`, `sandbox.provider_unreachable`,
`sandbox.cleanup.pending`, `sandbox.cleanup.completed`,
`sandbox.cleanup.untracked`, `sandbox.cleanup.backlog`, `sandbox.unavailable`.
Fields are allowlisted; `runtimeSandboxId` must be a UUID; no prompt, file content,
key or provider body is emitted. Every line carries the request `traceId` so one
route request and its lifecycle events can be correlated.

Provider cost is **not** claimed. E2B usage is infrastructure spend separate from
Mavly credits and image cost. No credit rule, price or settlement changed.

## 10. Limits

| Limit | Where |
|---|---|
| Lifetime 120–3600 s; idle extension ≤ lifetime; lifetime must contain create + install + startup budgets | config + DB `expires_at` |
| Active sandboxes per user (2 default, ≤5) | DB quota under advisory lock |
| Platform-wide active ceiling (20 default, env) | DB `begin_runtime_sandbox_v2` under advisory lock |
| 10 creations / 3600 s window per user (default) | DB creation-rate window |
| 400 files / 256 KiB each / 4 MiB total (defaults) | `paths.ts` |
| Install ≤ 420 s, startup ≤ 180 s (defaults 120 + 60 fit the 300 s route budget) | config + provider timeout |
| One control-plane provider call ≤ 20 s default (≤60) | `e2b-provider.ts` |
| Build ≤ 240 s | `runRuntimeBuildCheck` |
| 16 384 stored log chars | DB check + sanitizer |
| One active sandbox per project | partial unique index |
| Sweep ≤ 5 provider destroys per batch, wall clock 20 s default | `service.ts` + `worker.ts` |
| Build action requires a ready sandbox | service |

A timed-out command is recorded as `uncertain` in the sense that its side effects
are unknown; the sandbox is destroyed, not reused. There is no unbounded retry:
a failed start records a terminal `failed` row and the user may explicitly retry.

## 11. Unverified

This phase has **not** been exercised against a live E2B account, and the
repository's verification policy forbids the coding agent from running tests,
typechecks, builds or live probes. Therefore:

* No real sandbox was created.
* The admin-only E2B connection-check route was added but not invoked; no
  sandbox creation, command execution or cleanup result is available yet.
* No real `npm` install, Vite/Next/Expo dev server, readiness request or build
  ran.
* The E2B SDK calls are verified against `e2b@2.62.0`’s type definitions, not
  against the live API.
* Migrations 34, 57, 58 and 64 have not been applied to a database.
* Migration 64's admission ceilings, rate window, stale-start recovery and cleanup
  backlog have not been exercised against a live database; the SQL is statically
  reviewed only.
* The new unit tests (capacity defaults, derived stale threshold, provider-outage
  preservation, sync refusal, stale-removal failure, redirect validation, unsafe
  dependency sources, migration-64 static contract) were written but were **not
  executed** by the coding agent, per the repository policy.
* The workspace component and the device-frame controls have not been rendered
  in a browser.
* Expo Router / Metro web, `react-native-web` and the `expo export --platform
  web` build have not been run; the Expo version pins in the generated prompt
  have not been resolved by a real install.
* E2B rate limits, template contents, preview-host public-access defaults,
  `updateNetwork` availability and background-process behaviour are unverified.

The unit tests use a mocked provider and an in-memory store. They prove Mavly's
decisions (path safety, fixed commands, transition legality, readiness rules,
preview-host validation, cleanup), not the vendor's behaviour.

## 12. Rollout

1. Apply `supabase/migrations/34_runtime_sandboxes.sql`, then
   `supabase/migrations/57_runtime_multi_framework.sql`.
2. Confirm the E2B template provides Node 20+ and npm on `PATH`; if `base` does
   not, set `MAVLY_RUNTIME_SANDBOX_TEMPLATE` to one that does (this has not been
   verified against a live account).
3. Set the flag, `E2B_API_KEY` and Supabase URL in one deployment. A project
   list is optional and only narrows access; nothing else is per-project.
4. Open any owned React + Vite, Next.js or Expo web project. The workspace
   automatically ensures a runtime: confirm it moves to “Live preview” only after
   the readiness probe, with no Start control present.
5. Run a generation and confirm the finished source is synced into the running
   preview without a new install, a new sandbox or a manual action.
6. Inspect the log panel; confirm no key or environment value appears.
7. Force a failure (for example a temporary provider outage) and confirm the
   bounded recovery stops after its budget and reports a truthful error with
   “Try again”, not an endless spinner.
8. Only then enable `MAVLY_RUNTIME_SANDBOX_QA_EVIDENCE` and/or
   `MAVLY_RUNTIME_SANDBOX_QA_BUILD`.

See `docs/runbooks/runtime-sandbox.md` for operator checks and failure handling.
