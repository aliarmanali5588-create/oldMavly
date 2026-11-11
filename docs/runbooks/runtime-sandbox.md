# Runbook — live runtime preview sandbox (Phase 13)

The live preview runs an existing web project's real development server in an
isolated E2B sandbox. It supports **React + Vite**, **Next.js** and **Expo +
React Native Web**. It is **off by default**, **globally enabled once the
deployment flag is on**, and unrelated to the Phase 3/4 verification sandbox and
to production hosting.

## 1. Prerequisites

- Migrations `34_runtime_sandboxes.sql` and
  `57_runtime_multi_framework.sql` applied after 33.
- A server-only E2B API key with sandbox-create permission.
- An explicitly configured E2B template name or ID in
  `MAVLY_RUNTIME_SANDBOX_TEMPLATE` that provides **Node 20+ and npm on `PATH`**.
  There is no implicit `base` default. The code does not install Node.
- The Mavly server runtime must use Node.js `>=22.19.0`, as required by the
  currently locked `e2b@2.62.0` package.
- `NEXT_PUBLIC_SUPABASE_URL` configured (already required by the app).
- The project is a website project whose persisted files match one adapter:
  - **React + Vite**: `package.json` (react + vite), a root `index.html` with a
    local module entry, and that entry module;
  - **Next.js**: a `next` dependency/config and an `app/layout.*`/`app/page.*`
    (or `pages/`) entry;
  - **Expo web**: `expo`/`expo-router` plus `react-native-web`, an
    `app.json`/`app.config.*` and an entry (`app/_layout.*` or root `App.*`).
  Android and other frameworks return `RUNTIME_SANDBOX_UNSUPPORTED` with an exact
  reason.
- For QA/Security evidence and the worker expiry sweep, the run must be
  production-dispatched to the durable worker and the deployment must have
  `SUPABASE_SERVICE_ROLE_KEY`. Production dispatch has no project allowlist.

There is **no per-project allowlist**. Ownership/RLS, the deployment flag, the
framework detector, the per-user sandbox cap and the lifetime/install limits are
the actual controls. `MAVLY_RUNTIME_SANDBOX_PROJECTS` is an optional temporary
restriction only.

The admin connectivity check can be used before enabling live previews. It still
requires the server-only key and exact template setting but does not require the
feature flag or a project session; the endpoint itself requires an active admin
session.

## 2. Enable

```bash
MAVLY_RUNTIME_SANDBOX_ENABLED=1
E2B_API_KEY=...                    # server-only
MAVLY_RUNTIME_SANDBOX_TEMPLATE=<actual E2B template name or ID>
# Optional: restrict to a named subset (empty or `*` = every eligible project)
# MAVLY_RUNTIME_SANDBOX_PROJECTS=
# Optional runtime limits:
# MAVLY_RUNTIME_SANDBOX_PORT=5173
# MAVLY_RUNTIME_SANDBOX_MAX_LIFETIME_SECONDS=1800
# MAVLY_RUNTIME_SANDBOX_IDLE_SECONDS=600
# MAVLY_RUNTIME_SANDBOX_INSTALL_TIMEOUT_SECONDS=120
# MAVLY_RUNTIME_SANDBOX_STARTUP_TIMEOUT_SECONDS=60
# MAVLY_RUNTIME_SANDBOX_MAX_ACTIVE_PER_USER=2
# MAVLY_RUNTIME_SANDBOX_QA_EVIDENCE=1
# MAVLY_RUNTIME_SANDBOX_QA_BUILD=1
```

A misconfigured deployment shows the static preview plus a truthful
`RUNTIME_SANDBOX_NOT_CONFIGURED` message; it never creates a sandbox.

To verify connectivity without enabling project previews, an authenticated
Mavly admin can send `POST /api/adminsh/e2b/connection-check`. The route uses
the configured key/template, runs the harmless marker command and reports
whether cleanup succeeded. It does not expose the sandbox ID or credential.

## Custom E2B template

The reusable `mavly-base-runtime` definition is in [`infra/e2b/`](../../infra/e2b/).
It uses E2B Build System 2.0 and pins a Node.js 24.22.2 LTS base image by digest,
with npm 11.19.1, Bun 1.4.4 and pnpm 12.18.0. The template build checks required
tool versions and installs only common system utilities; it contains no project
source, framework dependencies or secrets.

An authorized operator can build it from the repository root with Node.js
22.19.0 or newer:

```bash
node --env-file-if-exists=.env.local infra/e2b/build.mjs
```

`E2B_API_KEY` must be available to the operator process and is never added to
the image or printed. The script prints the actual E2B template ID. Building
does not update production settings. Before changing
`MAVLY_RUNTIME_SANDBOX_TEMPLATE`, create a sandbox from that exact ID and
complete this acceptance check without changing Mavly's production template
setting:

1. Create a sandbox from the exact returned template ID in the E2B console.
2. In its terminal, run `node --version`, `npm --version`, `bun --version`,
   `pnpm --version`, `git --version`, `curl --version` and `wget --version`.
   Confirm Node/npm/Bun/pnpm report the pinned versions in
   [`infra/e2b/README.md`](../../infra/e2b/README.md).
3. Run this local-only HTTP check in the sandbox terminal. It binds only to
   loopback and stops the server on shell exit:

   ```bash
   mkdir -p /tmp/mavly-e2b-smoke
   server_pid=
   cleanup() {
     if [ -n "$server_pid" ]; then kill "$server_pid" 2>/dev/null || true; fi
   }
   trap cleanup EXIT
   node -e 'require("node:http").createServer((_, response) => response.end("MAVLY_E2B_HTTP_OK")).listen(8765, "127.0.0.1")' \
     >/tmp/mavly-e2b-smoke/server.log 2>&1 &
   server_pid=$!
   sleep 1
   curl --fail --silent http://127.0.0.1:8765/
   ```

4. Confirm the response is `MAVLY_E2B_HTTP_OK`, exit the terminal and terminate
   the sandbox in E2B. Only after successful cleanup should the operator set
   `MAVLY_RUNTIME_SANDBOX_TEMPLATE` to the returned ID. Keep the existing
   template configuration unchanged until then; an explicit `base` value
   remains available for temporary testing.

## 3. Human-run smoke test

The repository's policy forbids the coding agent from running these. A human
operator must:

1. Open any owned React + Vite, Next.js or Expo web project in the workspace.
2. Press **Start live preview**.
3. Confirm the status moves through `Preparing`, `Copying project files`,
   `Installing dependencies`, `Starting application dev server`, then `Live
   sandbox runtime` — and only after readiness.
4. Open the **Logs** panel; confirm install/dev-server output is visible and
   contains no `e2b_…`, `sk-…`, bearer token, JWT or URL.
5. Press **Restart**; confirm the old process is stopped, not duplicated.
6. Reload the page; confirm the same session is reused and no second install
   starts.
7. Finish a generation that changes a file, then press **Sync** (it also runs
   automatically once). Confirm the preview updates without a restart and the
   sandbox id is unchanged.
8. Change viewport, orientation and zoom, and press the frame Reload; confirm
   none of these restarts the sandbox.
9. Press **Stop**; confirm the provider sandbox is deleted and a second Stop says
   stopped/already stopped.
10. With `MAVLY_RUNTIME_SANDBOX_QA_BUILD=1`, press **Build** on a ready session;
    confirm the check reports `passed`/`failed` from the actual framework build,
    and that a failed build is not shown as a passing preview.
11. In the database, confirm the row reaches `ready` only with
    `provider_sandbox_id`, `port` and `preview_url` set.

If a real start cannot be performed (missing E2B key/template or another
prerequisite), report the feature as **unverified**, not working.

## 4. Observability

Look for `[runtime-sandbox]` lines:

- `sandbox.created` — provider sandbox request accepted.
- `sandbox.sync.completed` — authoritative files copied (counts/bytes only).
- `sandbox.install.completed` / `sandbox.command.failed` — exit code and duration.
- `sandbox.server.started` — background Vite PID exists.
- `sandbox.ready` — readiness probe answered 2xx/3xx.
- `sandbox.start_failed` — a specific failure class.
- `sandbox.expired` — lifetime, idle or sweep expiry.
- `sandbox.stopped` — owner stop finalized.

The DB row carries `state`, `failure_code`, `failure_reason`, `install_ms`,
`startup_ms`, `command_count`, `diagnostics` (including `healthHttpStatus`,
`devPid`, `egressRestricted`) and bounded `logs`.

Suggested alerts:

- `sandbox.start_failed` rate above ~10% for an hour.
- `INSTALL_TIMEOUT`/`STARTUP_TIMEOUT` recurring for one project.
- `PROVIDER_RATE_LIMITED` or `not_configured` from the provider.
- `expire_runtime_sandboxes` errors in the worker tick.
- Active rows older than their lifetime (sweep not running).

## 5. Failure handling

| Symptom | Meaning | Action |
|---|---|---|
| `RUNTIME_SANDBOX_NOT_CONFIGURED` | flag/key/Supabase URL missing or invalid | fix configuration; nothing was created |
| `MIGRATION_REQUIRED` | migration 34 or 57 missing | apply it; start/sync fails before provider work |
| `RUNTIME_SANDBOX_UNSUPPORTED` | not a supported web framework project | keep static preview; do not force-install a framework |
| `RUNTIME_SANDBOX_BUSY` | a start is already in flight for this project | wait; the route polls the same row |
| `PROVIDER_CREATE_FAILED` / `PROVIDER_RATE_LIMITED` | E2B rejected creation | check key/quota; retry by hand once, no automatic loop |
| `SYNC_INCOMPLETE` | required files exceeded limits or were excluded | inspect `diagnostics.skippedFiles`; raise limits only deliberately |
| `SYNC_FAILED` | provider write failed | check provider status; retry |
| `INSTALL_FAILED` | npm exited non-zero | read bounded logs; the project is likely missing/broken dependencies |
| `INSTALL_TIMEOUT` | install exceeded 420 s or the configured limit | investigate size/network; do not raise blindly |
| `DEV_SERVER_START_FAILED` | background command rejected | check the template has the framework binary after npm install |
| `DEV_SERVER_EXITED` | dev server exited before readiness | read logs; often a syntax/config or missing Expo web dependency |
| `STARTUP_TIMEOUT` | no 2xx/3xx within the startup limit | check `healthHttpStatus` and logs |
| `PREVIEW_HOST_INVALID` | provider returned a host Mavly will not embed | verify E2B domain/defaults |
| `EXPIRED` / `PROVIDER_EXPIRED` | lifetime elapsed or provider lost it | press Start; it rebuilds from persisted files |

A failed **sync** does not change the run, the files or the sandbox state; a
framework change is refused with “restart instead of syncing”.

A failure is terminal for that session. It never changes the generation run,
checkpoints, images, credits or deployment state.

## 6. Pause, drain and rollback

- **Pause new sandboxes**: unset `MAVLY_RUNTIME_SANDBOX_ENABLED` (or set an
  explicit restriction list). Existing rows stay readable; the workspace falls
  back to static.
- **Drain running sandboxes**: press Stop for each project, or let the worker's
  expiry sweep destroy them. The sweep is safe to run with the flag off only if
  you call it directly; the worker skips it when the flag is off.
- **Rollback the app**: unset the flag and redeploy the previous build. Migration
  34 is additive; leaving it applied is safe. Do not drop the table while rows
  are live.
- **Rotate the E2B key**: replace `E2B_API_KEY`, redeploy, then stop existing
  sandboxes. A sandbox created with the old key is still reachable only until it
  expires or is stopped.

## 7. Quotas and cost

- One active sandbox per project; 2 per user by default (1–5).
- Lifetime 1800 s by default (max 3600); idle 600 s.
- Sync 400 files / 256 KiB per file / 4 MiB total by default.
- Install 120 s, startup 60 s (fits the 300 s start route), build 240 s by default.
  Raising the install/startup limits can make the synchronous Start request time out
  on the serverless function before the sandbox reaches `ready`.
- E2B spend is infrastructure cost, separate from Mavly credits and image spend.
  There is no per-sandbox billing, price or credit settlement in this phase.
- Do not raise quotas to claim capacity for many concurrent users. The provider
  account's own limits apply and are unverified here.

## 8. Known limitations

- React + Vite, Next.js and Expo + React Native Web only. No backend server
  process, database or arbitrary framework.
- Debug/preview only: no production build is implied by `ready`, and no
  deployment is authorized by a running preview.
- No sandbox writeback to `project_files`; only the explicit sync copies files
  *into* the sandbox.
- Expo web requires a real `react-native-web` dependency; native-only Expo is
  refused rather than guessed.
- The E2B preview host is public by URL unless the provider project configures
  otherwise; Mavly does not proxy it. Do not describe a preview as private.
- Sandbox expiry destroys installed dependencies; a restart reinstalls them.
- The full path has not been exercised live by the coding agent. Treat the first
  operator smoke test as the acceptance gate.
