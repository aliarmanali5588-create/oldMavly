# Mavly OpenHands benchmark sidecar (experimental)

An **isolated, admin-only** greenfield generation benchmark and experimental
engine-contract service. Its worker can run OpenHands in a disposable E2B
sandbox, but all untrusted run-creation routes currently fail closed because
the sandbox does not have controlled egress. It is never connected to Mavly's
production generation queue, `project_files`, credits, payments or hosting.

> Nothing here has been executed against real providers from this repository.
> See `docs/runbooks/openhands-benchmark.md` for the human-run acceptance
> checklist and the exact things that remain **NOT VERIFIED**.

## Why the adapter looks like this

OpenHands SDK **1.66.0** (the pinned version) has two public-API facts that
shape this service:

1. `Conversation(...)` routes every non-`RemoteWorkspace` to `LocalConversation`,
   and `LocalConversation` asserts `isinstance(workspace, LocalWorkspace)`.
   `BaseWorkspace` has no file-read/write helpers.
2. The stock `TerminalTool.create` and `FileEditorTool.create` build executors
   that run on the **local host**, and the terminal tool requires a local
   `working_dir` directory.

Mavly must not run generated code on a Mavly host and must not put the
OpenRouter key in the sandbox. Therefore:

- `app/e2b_workspace.py` subclasses the public `LocalWorkspace` and relays every
  command/file operation to E2B (`execute_command`, `file_upload`,
  `file_download`, `git_changes`, `git_diff`).
- `app/tools.py` constructs the public `TerminalTool` / `FileEditorTool` with
  **custom documented `ToolExecutor`s** that use the E2B adapter. The LLM-facing
  schemas are unchanged.
- The sidecar owns the only LLM client. The sandbox receives **no** provider
  key and no internal bearer token.
- The agent runs in a child process so the supervisor can hard-kill the wall
  clock and destroy the sandbox even if the SDK is stuck.

This uses documented public classes only. It does not speak the agent-server's
internal HTTP/WebSocket protocol and does not use the legacy CLI.

## Endpoints

All except `/health` require `Authorization: Bearer $MAVLY_OPENHANDS_BENCH_TOKEN`.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Configuration readiness only (the SDK import is checked by preflight). Never contacts a provider. |
| `POST` | `/v1/preflight` | `{ "liveModel": bool, "liveSandbox": bool }`. The live model check proves the exact model answers **and returns a tool call**; the live sandbox check creates the experimental template, echoes a marker, prints pinned versions and destroys it. |
| `POST` | `/v1/engine/runs` | Versioned Mavly Engine V1 request (`x-mavly-engine-contract: 2026-12-06.v1`); currently returns `503 EGRESS_POLICY_UNAVAILABLE` after authentication and schema validation. |
| `GET` | `/v1/engine/runs/{runId}` | Engine V1 lifecycle and terminal result, including verification and cleanup evidence. |
| `POST` | `/v1/engine/runs/{runId}/cancel` | Engine V1 cancellation; accepts an empty body or `{}`. |
| `POST` | `/v1/bench/runs` | Legacy benchmark request; currently returns `503 EGRESS_POLICY_UNAVAILABLE`. |
| `GET` | `/v1/bench/runs/{runId}` | Status/result. Results are in memory only. |
| `POST` | `/v1/bench/runs/{runId}/cancel` | Kill the worker process group and the sandbox. |

The Mavly admin route starts a run and polls, so a platform function timeout
does not lose a benchmark.

## Run locally

```bash
cd openhands-bench
python3.12 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env        # fill values; never commit
set -a && . ./.env && set +a
PYTHONPATH=. python -m app.service
```

Build the experimental template first: `infra/e2b-openhands/README.md`.

## Deploy to Railway

This is a **separate** Railway service. The repository root is a Next.js app, so
Railway must not be allowed to auto-detect it.

1. Create a new service from this repository and set its **Root Directory** to
   `openhands-bench` (Settings → Source → Root Directory).
2. Leave the config-as-code path at its default. `openhands-bench/railway.json`
   is the recognized filename in the service root, so Railway picks it up
   automatically and builds with the `Dockerfile` in that directory.
3. Set the public networking target port to `8080` (the service reads `PORT`,
   defaulting to `8080`).
4. Set the variables listed in `.env.example`, then deploy.

`railway.json` also pins `startCommand` to `python -m app.service`, so a stale
`npm start` left over in the service settings cannot take precedence (config as
code overrides the dashboard). The healthcheck is `GET /health`, which returns
`200` even when prerequisites are missing — readiness is reported in the body,
not as an HTTP failure.

## Costs and metrics

- **OpenRouter cost** is the SDK/LiteLLM estimate (`source: "sdk_estimate"`).
  It is not queried from OpenRouter's invoice API and is never labelled actual.
- **E2B cost** is `null` unless the operator sets both or either rate env vars.
  No default price is assumed.
- Missing tokens/requests/cost stay `null`; the service never substitutes zero.

## Security boundaries

- Admin-only at the Mavly boundary; bearer-only and constant-time comparison
  here.
- Disposable sandbox, fixed template, fixed lifetime, no provider key inside.
- Generated code never executes on the sidecar host.
- Only the prompt and a cosmetic project name are accepted; every other field
  is rejected (`extra="forbid"`).
- Generated files are scanned for the sidecar's own credentials; a match fails
  the run and redacts the content.
- `.env`/key-shaped generated files fail the result (contents are not read).
- No database, no Supabase, no migrations, no billing writes.
- The engine and benchmark run-creation endpoints both fail closed with
  `503 EGRESS_POLICY_UNAVAILABLE`. E2B sandbox creation now requests deny-all
  internet access and dependency installation uses npm's offline mode. Keep
  the code-owned block until provider enforcement and the template's cached
  dependency coverage are verified in controlled staging.

## Known limitations

- E2B sandbox creation requests deny-all outbound internet access. Installation
  can therefore succeed only when all required packages are already cached.
  Provider enforcement and dependency-cache coverage have not been verified
  live, so the service refuses to start an untrusted generation run.
- The model budget guard can pause only between agent steps; an in-flight
  request cannot be unsent. The wall clock and sandbox lifetime are the hard
  stops.
- No preview is served. "First preview ready" is the moment a verified
  `dist/index.html` exists, not a running URL.
- The repair loop is bounded and uses the same conversation; it is not a
  formal proof of correctness.
- Results are lost when the sidecar restarts (persistence is prohibited).
- The engine API's idempotency registry is process-local and in-memory. It
  prevents concurrent duplicate submissions only within one live replica and
  retention window; it is not restart-safe or multi-replica exactly-once
  protection. Keep Railway at one replica until durable idempotency exists.
