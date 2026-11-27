# Agent Activity — evidence-based instrumentation matrix

Status: static source evidence plus deterministic harness. No live provider call,
worker run, Supabase instance or browser session was used to produce this matrix.

| Event emitted | Source | Real operation | Boundary | Evidence the operation occurred | Status |
|---|---|---|---|---|---|
| `plan_created` | `src/lib/mavly/run-agent.ts` `onManifest` (~2198) | Planner returned a structured manifest | After `setRunManifest` succeeded | Manifest is durable in the run row; `manifest.files.length` | completed only |
| `generation_batch_completed` | `onBatch` (~2345) | `persist_generation_batch` committed | After the fenced RPC returned | `checkpoint.data.batch_index`, `writtenPaths.size` | completed only |
| `retry_started` | `onProgress` (~2380) | Real retry/shrink decision | On `retrying`/`shrinking` progress event | `guard.jobAttempt`, run stage patch | retrying |
| `provider_response_received` / `issue_detected` | provider-attempt hook (~2803) | Provider response or classified failure arrived | On recorded provider attempt | `attempt.runAttempt`, `attempt.providerRequestId`, `attempt.errorCode` | completed / failed |
| `execution_completed` | `complete()` (~3346) | All completion gates passed | End of successful terminal path | Prior validation and checkpoint gates | completed only |
| `execution_failed` / `execution_blocked` | `fail()` (~3838) | Run reached a terminal failure | Terminal failure path | `classification.errorClass`, manifest generation mode | failed / blocked |

## Deliberately not emitted

No event is emitted for dependency installation, dev-server startup, browser
runtime verification, Android builds, visual 3D verification or command output.
Those operations either live in config-gated sandbox paths that are off by
default or do not execute generated code on a Mavly host. Emitting them from the
generation run would be fabrication.

## Delivery chain

- Producer: `src/lib/agent-activity/emitter.ts` — validates, persists before publish, never fails a run.
- Journal: `supabase/migrations/80_agent_activity_events.sql` — deterministic id, unique `(run_id, sequence)`, owner-derived RLS SELECT, service-role-only writes, Realtime publication.
- History: `src/app/api/agent-activity/route.ts` — authenticated, RLS-scoped, cursor-based.
- Live tail: `src/lib/agent-activity/realtime.ts` + `useAgentActivity.ts` — dedup, reconnect backfill, polling fallback.
- Rendering: `src/components/conversations/AgentActivityTimeline.tsx` — sequence order, no timers, no percentages, reduced motion respected.
- Locale: `src/lib/agent-activity/locale.ts` — captured once from the persisted conversation at launch, immutable across retries/restarts/refresh.

## Deployment state

Migration 80 is **created and statically validated only**. It has not been
applied to staging or production. Until it is applied, activity writes log a gap
and generation continues; the history API returns an honest unavailable result.
