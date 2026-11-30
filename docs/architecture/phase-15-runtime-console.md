# Runtime Console (observability only)

The Runtime Console is a **read-only** view over a generation run. It adds no
pipeline, no queue, no model call, no retry and no write to generation state. It
reads rows the existing pipeline already persists.

## Sources of truth

| Surface | Table | Owner access |
|---|---|---|
| Run header, history, terminal error | `project_runs` | existing `project_runs_select_own` RLS |
| Event stream, pipeline timeline | `agent_activity_events` | existing `agent_activity_events_select_own` RLS |
| Per-request AI usage and cost | `ai_usage_attempts` | existing `ai_usage_attempts_read_own` RLS |
| Review-agent usage | `agent_review_run_usage` (migration 94) | project-owned read |
| Verification / deployment context | `project_verifications`, `project_deployments` | existing owner RLS |

Realtime is a **delivery** channel, never the source of truth. The client loads
durable history first, then tails `agent_activity_events`, and re-reads on
reconnect, so a dropped socket cannot lose an event. Deduplication is by the
deterministic event id (`<runId>:<sequence>`) and ordering is by the database
sequence, not by clock.

## Correlation

- `run_id` — `project_runs.id`
- `request_id` — `project_runs.trace_id` (non-secret 32-hex, migration 16)
- `attempt_id` — the provider-attempt UUID created before each outbound call

Every activity event produced by `run-agent.ts` carries the run's `request_id`,
so one identifier retrieves the full history. Provider events additionally carry
`attempt_id`, `provider`, `model`, `duration_ms` and an `error_code`.

## Migration 97 (additive)

`supabase/migrations/97_generation_runtime_console.sql`:

- adds nullable/defaulted columns (`severity`, `event_name`, `request_id`,
  `attempt_id`, `agent`, `provider`, `model`, `duration_ms`, `error_code`,
  `metadata`) to the existing journal;
- adds run/request/stage inspection indexes and a `project_runs` history index;
- grants owner `SELECT` on the new columns (migration 80 grants columns, so a new
  column must be granted explicitly);
- adds `append_generation_runtime_event(...)`, a **new** service-role-only,
  lease-fenced append RPC with the same invariants as migration 89. Migration
  89's allocator is untouched, so an old application instance keeps writing
  during a rolling deploy;
- adds `runtime_console_schema_version()` as the capability marker.

It removes no column, policy, grant or index and performs no data deletion. No
prompt, generated source, provider body, credential or email is stored; the
metadata object is bounded by a check constraint.

## Graceful degradation

- Migration 97 absent → the enriched RPC is undefined, the emitter falls back to
  migration 89's allocator, and the console reports `consoleAvailable: false`
  while still showing events and history.
- A producer whose enriched payload violates a data constraint also falls back to
  the legacy write. Fencing refusals (`LEASE_LOST`, `RUN_SUPERSEDED`,
  `RUN_FINISHED`, `SEQUENCE_STALE`, `SEQUENCE_CONFLICT`) are **not** swallowed.
- Observability failure never fails a generation: `publishActivity` logs and
  continues.

## Truthful usage and cost

- A missing token count or cost is `null`, never `0`.
- A sum is `null` when every contributing value is unknown, and reports how many
  requests were unavailable when only some were known.
- Provider-reported cost and rate-card estimates are never added together and
  never substituted for one another.

## API

- `GET /api/runtime-console/runs?projectId=…` — paginated run history.
- `GET /api/runtime-console/runs/{runId}?projectId=…` — run, event window,
  grounded failure diagnostics, usage, verification and deployment context.

Both verify the session, then project ownership through the caller's RLS client,
then read. A guessed run id cannot cross an ownership boundary.

## UI

`components/runtime-console/RuntimeConsole.tsx` renders the header, pipeline
timeline, live event stream (severity, pause, autoscroll, copy, search and
filters), error inspector, AI usage panel and historical inspector. It opens from
`RuntimePanel` inside the generation panel without changing the chat layout.
