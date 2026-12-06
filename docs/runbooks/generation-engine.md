# Runbook — Independent Generation Engine (opt-in)

The engine is off by default. This runbook covers enabling it for a controlled
cohort, checking readiness, and rolling back. It does **not** claim the engine
has been run; see the final report for verified/unverified status.

## 1. Prerequisites

- The engine service is deployed and answers `GET /health` with `ready: true`.
- A server-only bearer token (≥32 chars) is shared between Mavly and the engine.
- The service verifies `install → build → runtime → health` for the frameworks
  it accepts (`next-app-router`, `react-vite`).
- The platform has `MAVLY_GENERATION_ENGINE_*` set (see
  `docs/ENVIRONMENT_VARIABLES.md`).

## 2. Enable for one project

```bash
MAVLY_GENERATION_ENGINE_ENABLED=1
MAVLY_GENERATION_ENGINE_PROJECTS=<one-internal-project-id>
MAVLY_GENERATION_ENGINE_URL=https://<engine-origin>
MAVLY_GENERATION_ENGINE_TOKEN=<32+ chars, server-only>
```

Use a *single* internal project id first. An empty cohort authorizes nothing,
and a malformed entry reports `invalid_cohort`.

## 3. Readiness check (no paid run)

- `engineConfigView()` reports `requested`, `ready`, `problems`, `cohort`.
- If `ready` is false, the platform stays on the existing path. The `problems`
  list is exact (`missing_url`, `invalid_token`, `missing_cohort`, …).
- A live model/sandbox preflight is the engine's responsibility and must be
  explicit; the platform never spends provider budget on a readiness check.

## 4. Acceptance (before widening the cohort)

For the single project, require **all** of:

1. the result parses under `parseEngineResult`;
2. `engineOutcomeIsSuccess` returns `{ success: true }`;
3. the persisted files match the result;
4. telemetry shows engine stage timings;
5. cleanup was scheduled or completed.

If any check fails, keep the project on the platform path.

## 5. Widen, then observe

Add project ids one at a time. Watch:

- failure classes (`agent_timeout`, `build_failed`, `health_failed`);
- provider request counts against the per-run ceiling;
- cleanup completion (`cleanupScheduled` must be true);
- engine stage timings — p50/p95 only once samples exist.

## 6. Rollback

Unset `MAVLY_GENERATION_ENGINE_ENABLED`, or remove the project from
`MAVLY_GENERATION_ENGINE_PROJECTS`. The client refuses to start when not
configured, and dispatch defaults to the platform path. No database migration is
required for the implemented boundary.

## 7. Railway Sandboxes — do not enable for builds yet

Railway has no per-host egress allowlist and no deny-all-while-alive mode. The
current verification build allows exactly three hosts. Enabling Railway for
untrusted build execution would weaken that control. The config requires
`MAVLY_RAILWAY_SANDBOX_EGRESS_ACK=1` and still reports
`securityEquivalent: false`. Use it only for the admin smoke test until a
host-level egress control exists.
