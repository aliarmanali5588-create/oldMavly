# Runbook — OpenHands benchmark sidecar (experimental)

> **Human-run only.** `AGENTS.md` forbids agents from running tests, builds,
> servers, typechecks, lint or browser probes. Every command below is for the
> human developer/operator. Nothing in this document has been executed from the
> repository.

## 0. What this deploys

One **separate Railway Python service** (`openhands-bench/`) plus an admin-only
Next.js route. There is no database migration, no Supabase write, no queue, no
credit or payment change, and no production E2B template change. **Generation
is currently blocked:** both benchmark and engine run-creation routes return
`503 EGRESS_POLICY_UNAVAILABLE`. Sandbox internet access is requested disabled
and npm installation is offline-only, but provider enforcement and template
cache coverage have not been verified. Do not attempt a generated build until
controlled staging establishes both.

## 1. Prerequisites

- An E2B account/key that can build templates and create sandboxes.
- An OpenRouter key with access to `deepseek/deepseek-v4.1-flash`.
- A Railway project/workspace where a new service may be created.
- `MAVLY_OPENHANDS_BENCH_TOKEN`: ≥ 32 random characters. Store it as a Railway
  secret and in Vercel; never in the repo.
- Node.js ≥ 22.19 for the template build script (uses the repo's `e2b` SDK).

## 2. Build the experimental E2B template

```bash
# From the repository root; key only in the operator environment.
E2B_API_KEY=... node infra/e2b-openhands/build.mjs
```

Record the printed template id. Then accept it (the sidecar's live preflight
does this too, after deployment):

1. Create a sandbox from that id.
2. Confirm `node --version` = `v24.22.2`, `python3 --version` = `3.12.x`,
   `bun --version` = `1.4.4`, `pnpm --version` = `12.18.0`, `git --version`.
3. As uid 1000, write a file under `/home/user/project`.
4. Terminate the sandbox.

Do **not** set this id as `MAVLY_RUNTIME_SANDBOX_TEMPLATE`.

The worker requests `allow_internet_access=False` and installs dependencies
with `npm --offline`. The experimental template currently contains no warmed
project dependency cache, so installation may fail until an operator builds
and verifies an appropriate cache. Do not restore network access to make the
install pass.

## 3. Deploy the sidecar to Railway

1. Create a new service from this repository.
2. Set the service **Root Directory** to `openhands-bench` and leave the
   config-as-code path at its default: `openhands-bench/railway.json` is
   auto-detected from the service root (`DOCKERFILE` builder, `startCommand`
   `python -m app.service`, health check `/health`). Do not point the service at
   a `railway.*.json` file in the repository root.
3. Set the public networking target port to `8080`.
4. Set variables (see `openhands-bench/.env.example`):
   - required: `MAVLY_OPENHANDS_BENCH_TOKEN`, `OPENROUTER_API_KEY`,
     `E2B_API_KEY`, `MAVLY_OPENHANDS_BENCH_E2B_TEMPLATE`
   - recommended: `MAVLY_OPENHANDS_BENCH_MAX_CONCURRENT=1`,
     `MAVLY_OPENHANDS_BENCH_WALL_CLOCK_SECONDS=900`,
     `MAVLY_OPENHANDS_BENCH_MAX_COST_USD=1.50`
   - optional E2B rates only if you want an estimate:
     `MAVLY_OPENHANDS_BENCH_E2B_USD_PER_VCPU_HOUR`,
     `MAVLY_OPENHANDS_BENCH_E2B_USD_PER_GIB_HOUR`
5. Deploy. Confirm Railway's health check passes and the logs show
   `service starting ready=True`.
6. Note the public HTTPS origin (no trailing slash).

`/health` reports configuration readiness only (the SDK import is checked by
`/v1/preflight`). It does **not** spend money.

## 4. Preflight (explicit; does not enable generation)

```bash
curl -sS https://<sidecar-host>/v1/preflight \
  -H "authorization: Bearer $MAVLY_OPENHANDS_BENCH_TOKEN" \
  -H "content-type: application/json" \
  -d '{"liveModel":true,"liveSandbox":true}'
```

Expect:

- `sdk.ok = true` with `openhands-sdk`/`openhands-tools` = `1.66.0`.
- `openrouter.ok = true`, `toolCalling = true`, a latency and token counts.
  A non-tool-call response is `TOOL_CALLING_UNAVAILABLE` — treat it as a real
  failure, not a warning.
- `e2b.ok = true`, the template id and the version lines.

This proves only that the configured model can return a tool call and that the
fixed sandbox preflight can create/terminate a workspace. It does not prove a
website generation, build, runtime, or acceptable egress policy.

## 5. Do not configure Mavly generation yet

Do not set `MAVLY_OPENHANDS_BENCH_ENABLED=1`, and do not call the admin route
to start a run. The adapter requests deny-all internet access and installs
offline-only, but provider enforcement and a usable dependency cache have not
been verified in staging. The route-level code-owned gate is intentionally
false; an environment variable or an operator acknowledgement is not an
equivalent security boundary.

For future engine staging variables and the Mavly/sidecar token-name mapping,
see `docs/runbooks/generation-engine.md`. Keep
`MAVLY_GENERATION_ENGINE_ENABLED=0` and the project cohort empty.

## 6. Acceptance checklist

Mark each item only with evidence.

| # | Check | How | Status in this repository |
|---|---|---|---|
| 1 | Python service starts | Railway deploy + `/health` `ready=true` | **NOT VERIFIED** |
| 2 | SDK initializes | `/v1/preflight` `sdk.ok=true` | **NOT VERIFIED** |
| 3 | OpenRouter connects | preflight `openrouter.ok=true` | **NOT VERIFIED** |
| 4 | Model responds | preflight latency + token counts | **NOT VERIFIED** |
| 5 | Tool calling works | preflight `toolCalling=true` | **NOT VERIFIED** |
| 6 | E2B sandbox creates | preflight `e2b.ok=true` | **NOT VERIFIED** |
| 7 | Adapter executes commands | Not available while the run-creation gate is closed | **BLOCKED** |
| 8 | Upload/download works | Not available while the run-creation gate is closed | **BLOCKED** |
| 9 | Website generates | Not available while the run-creation gate is closed | **BLOCKED** |
| 10 | Dependencies install | Not available while the run-creation gate is closed | **BLOCKED** |
| 11 | Production build succeeds | Not available while the run-creation gate is closed | **BLOCKED** |
| 12 | Automatic repair | Requires a future secure run path | **BLOCKED** |
| 13 | Timeout/cancel | Requires a future secure run path | **BLOCKED** |
| 14 | Usage metrics returned | `metrics.tokens`, `metrics.costs` present | **NOT VERIFIED** |
| 15 | Non-admin rejected | signed-in non-admin gets 401/403, never a run result | **NOT VERIFIED** |
| 16 | No secrets in logs/files | inspect returned files, Railway logs | **NOT VERIFIED** |
| 17 | No production DB writes | read-only row counts before/after | **NOT VERIFIED** |
| 18 | Production generation unchanged | `git diff --stat` review | **VERIFIED (static)** |

### Test 12 — future only: controlled build error (repair path)

Do not run this while `EGRESS_POLICY_UNAVAILABLE` is in effect. After a
reviewed egress policy and an approved staging window, the worker has a
**test-only** fault injection, off by default:

```text
MAVLY_OPENHANDS_BENCH_FAULT_INJECT_BUILD=1
```

When set for a run, after the agent finishes and before the first build, the
worker appends one unresolved import to the detected entry point
(`src/main.tsx`, `src/main.ts` or `src/index.tsx`). The first build now
fails; the repair prompt receives the real error; the agent must fix it and
rebuild. The result must show `repairAttempts >= 1` and `buildSucceeded=true`.
The variable is read only by the worker, is never exposed through the API, and
must be removed (or set to `0`) after the test. A run that still fails after the
configured attempts must report `BUILD_FAILED` with the real exit code.

### Test 15 — non-admin

Sign in as a normal user and request `GET /api/adminsh/bench/openhands?runId=...`.
Expect `403 FORBIDDEN` (or `401 ADMIN_AUTHENTICATION_REQUIRED` when the account
has no active admin grant), always with
`cache-control: private, no-store, max-age=0`. Signed-out requests expect `401`.

### Test 17 — no production writes

Before and after one run, as an operator with read-only access (human-run):

```sql
select count(*) from public.project_runs;
select count(*) from public.project_files;
select count(*) from public.credit_ledger;
```

Counts must be unchanged. The sidecar has no Supabase client and no service-role
key.

## 7. Monitoring and logs

- Railway logs: one line per service start plus uvicorn access logs. The bearer
  header is not logged. Worker stderr is bounded and redacted before it is
  surfaced.
- Mavly: the route returns structured JSON only; no browser console secrets.
- E2B dashboard: confirm no sandbox survives a cancelled/timed-out run. The
  supervisor kills by id after a hard timeout.
- In-memory retention: 50 runs / 1 hour. A sidecar restart loses results; this
  is intentional (persistence is prohibited).

## 8. Cost controls

- Start with `MAX_CONCURRENT=1`, `MAX_REPAIRS=1`, `MAX_STEPS=40`,
  `MAX_COST_USD=0.50`, `WALL_CLOCK_SECONDS=600`.
- The OpenRouter cost in a result is an SDK estimate. Check the OpenRouter
  dashboard for actual spend.
- E2B cost is `null` unless both/either rate variables are set; no default price
  is assumed.
- Per-admin starts are limited to 5 per 10 minutes per Mavly instance.

## 9. Troubleshooting

| Symptom | Meaning | Action |
|---|---|---|
| `503 BENCH_NOT_CONFIGURED` from Mavly | Flag/URL/token invalid | Check the four Mavly variables; the route never reveals them |
| `504 BENCH_TIMEOUT` | A single sidecar call exceeded 15 s | Check Railway health/network; do not retry a POST blindly-start a second run — poll the run id if one was returned |
| `429 CONCURRENCY_LIMIT` | Sidecar at its run cap | Wait or raise `MAX_CONCURRENT` after checking E2B/OpenRouter quotas |
| `SDK_VERSION_MISMATCH` | Image has a different SDK | Rebuild from the pinned `requirements.txt`; do not "fix" it by changing the model |
| `SDK_SURFACE_MISMATCH` | SDK refactor | Stop; review the public API at the pinned version |
| `E2B_CREATE_FAILED` | Template id/key/quota | Run live preflight; confirm the template id |
| `TOOL_CALLING_UNAVAILABLE` | Model/provider path cannot call tools | Do not run a full benchmark; investigate before spending |
| `BUILD_FAILED` | Build or `dist/index.html` missing | Inspect `build.output`/`errors`; increase repairs only within the cap |
| `AGENT_RUN_FAILED` | The SDK run stopped (for example a pause or iteration error) | Inspect `agentError`, stage logs and the step limit; a build pass alone is not claimed as success |
| `WALL_CLOCK_EXCEEDED` | Hard stop | Reduce prompt scope, steps or repairs; inspect stage logs |
| `SECRET_LEAK_DETECTED` | A credential value appeared in generated files | Treat as a security incident; rotate the key if it was the OpenRouter key; content is already redacted |
| `SECRET_FILE_CREATED` | An `.env`/key file was generated | Inspect the path; do not read the content; tighten the prompt if recurring |

## 10. Rollback

1. Unset `MAVLY_OPENHANDS_BENCH_ENABLED` (or all three Mavly variables) and
   redeploy Next.js. The route reports `503 BENCH_NOT_CONFIGURED`.
2. Stop or delete the Railway sidecar service. Any active run is killed with the
   service.
3. Confirm no E2B sandbox remains (dashboard). Delete the experimental template
   if it will not be reused.
4. No SQL, migration, Supabase row, credit or payment rollback is needed.

## 11. What to do next if a live run fails

1. Save the run id and the returned `logs`, `build`, `metrics` and `failureReason`.
2. Run `/v1/preflight` with both live flags and record the exact failure code.
3. Reproduce with `MAX_STEPS=20`, `MAX_REPAIRS=0`, `MAX_COST_USD=0.20` to keep
   the failure cheap.
4. Do not weaken the build check, the secret scan or the fixed-model rule to
   make a run pass.
