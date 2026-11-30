# Runtime Console runbook

## What it is

A read-only diagnostic surface for a generation run. It cannot start, retry,
cancel, charge or finish anything. Every value is read from durable rows.

## Enable

1. Apply `supabase/migrations/97_generation_runtime_console.sql` (additive,
   non-destructive, safe while the previous application version serves traffic).
2. Deploy the application version that calls `append_generation_runtime_event`.
   Until then, writers keep using migration 89's allocator.

There is no feature flag: before migration 97 the console reports
`consoleAvailable: false` and still shows the legacy activity stream.

## Verify

- `select public.runtime_console_schema_version();` must return `97`.
- Open a project with a completed run → generation panel → **Runtime console**.
- Header shows the run status, stage, duration, model and event counts.
- **Timeline** lists only stages that actually produced events.
- **Events** pages through stored events in sequence order; pause/autoscroll/copy
  and the severity/stage/agent/provider/model/search filters work.
- **Errors** is populated only for a failed/blocked run and never invents a cause.
- **AI usage** shows tokens and cost per request/agent/model. Unknown values read
  `Unavailable`, never `0`.
- **History** lists older runs; selecting one loads its console.

## Known limits

- `ai_usage_attempts.stage` is constrained to `manifest|batch|repair`; review-agent
  requests live in `agent_review_run_usage` and are merged into the same panel.
- Verification and deployment rows are project-scoped, not run-bound; the UI
  labels them as context and never claims they belong to the selected run.
- Cost is provider-reported only. There is no rate card, so an estimated cost is
  shown only when a durable row already carries one.

## Rollback

The console is additive. Reverting the application leaves migration 97's columns,
RPC and marker in place; migration 89's allocator continues to work. Do not drop
the columns or the RPC while any instance still writes the richer payload.

## Troubleshooting

| Symptom | Cause | Action |
|---|---|---|
| `consoleAvailable: false` | migration 97 not applied | apply it; legacy stream still works |
| Events missing console fields | rows written before migration 97 | expected; they degrade to `info` severity and null dimensions |
| AI usage panel says unavailable | no usage table/row for that deployment or run | do not fabricate; check migration 86/94 |
| History empty for a project with runs | RLS/ownership mismatch | verify the project belongs to the signed-in user |
