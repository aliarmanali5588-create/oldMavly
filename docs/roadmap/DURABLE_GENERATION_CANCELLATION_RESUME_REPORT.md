# Durable generation, instant cancellation and cross-device resume

## Verdict

The durable pipeline was already in place and remains unchanged. The gaps were in the control plane around it:

1. A running worker could keep an accepted provider stream alive after an owner cancelled, because there was no server-side abort seam on the existing `complete` callback.
2. A locally aborted provider call is reported by the adapter as `TIMEOUT` / `external`; without an explicit guard it could be classified as a retryable timeout and scheduled for another attempt.
3. The browser had no first-load reconciliation of an existing run. A refresh restored messages and project state, but did not explicitly reattach to the same run from the authenticated backend.
4. Stop was a single unguarded click with a toast. It did not disable repeated clicks, show a pending state, or reconcile the terminal state from the server before settling the UI.

This change strengthens those four seams. It does not change the durable queue, worker claim/lease model, provider, canonical model, credit semantics, ownership/RLS, migrations, snapshots or generated files.

## What was changed

### Backend control plane

`src/lib/mavly/run-agent.ts`

- Added `watchRunCancellation`: a per-invocation, server-side observer of the authoritative `project_runs` row. Every 2 seconds it reads the run with `getRun(projectId, runId, guard.client)` and aborts the invocation's `AbortController` when the row is cancelled, has `cancellation_requested_at`, is finished, or is missing.
- The watcher is read-only. It never writes a run, never settles credits, never deletes files, and is cleared in a `finally` when the invocation settles. A failed read is ignored and retried on the next tick.
- Created one `AbortController` immediately before `generateApp` and passed its signal into the existing `complete` callback's `chatCompletion` call. This is the narrowest seam: `assertRunOwned` already runs before each provider dispatch, and `agent.ts` and the provider contract remain untouched.
- Added `RunCancelledError` checks before each provider dispatch and provider-result callback when the local signal is aborted.
- Added an explicit post-generation guard: when the local signal is aborted, the worker re-reads the authoritative row. A cancelled row returns `{ status: "cancelled" }`; a finished or missing row returns a fenced no-op. It never falls through to `fail()`, so an external abort cannot become a retryable timeout or a new worker attempt.

Existing machinery that was verified and reused, not rewritten:

- `assertRunOwned` already throws `RunCancelledError` when `stage === "cancelled"` or `cancellation_requested_at` is set, and throws lease/superseded errors when the fence no longer matches.
- `finishRun` maps `status: "cancelled"` to persisted `status: "error"`, `stage: "cancelled"`, and updates only while `finished_at is null` with lease/claim guards.
- Migration 16's `renew_generation_lease` is service-role-only and returns `lost` once `finished_at` is set.
- Migration 31's credit terminal RPC coalesces `cancellation_requested_at`, refuses already-terminal runs, and releases the reservation through the existing service-role-only path.
- `classifyGenerationFailure` already maps `RUN_CANCELLED` and cancellation text to `{ retryable: false, errorClass: "cancelled" }`.
- `writeFiles` only deletes explicit `deletedPaths`; cancellation passes no generated paths as deletions, so partial work is preserved.

### Client lifecycle

`src/components/workspace/generation/useRunResume.ts` (new)

- Reads `agent/status` and `agent/progress` on load for the same authenticated project.
- Restores run id, coarse status, server `startedAt`, and the sanitized durable progress projection.
- Never calls `agent.start`, `agent.stop`, or writes localStorage. It is an observer, not a lifecycle owner.
- Failed reads use bounded exponential backoff with jitter (1s to 30s) and expose `reconnecting`. A successful read reconciles missed progress from the durable projection and stops the hook; the page's existing status poller and `useRunProgress` continue observation.

`src/app/project/[projectId]/page.tsx`

- Calls `useRunResume` for v2 projects after the initial project load.
- Restores the run clock from the server when the local clock is empty, which covers hard refresh and a different computer.
- Starts the existing status poller when the authoritative status says a run is already active. It does not resubmit the prompt or create a new job.
- Replaced `handleStopAgent` with a guarded flow: ignore repeated clicks while stopping, call the durable `agent/stop` endpoint, then reconcile project and `agent/status` from the server before showing the final state. A failed request reports that the stop was not confirmed and leaves the run alone.
- Keeps a server-confirmed `stopConfirmed` flag so `Cancelled` remains visible until the next run starts.

`src/components/workspace/ChatPanel.tsx`, `src/i18n/en.ts`, `src/lib/run-progress.ts`, `src/components/workspace/generation/ThinkingStream.tsx`

- Stop button is disabled while stopping, shows a spinner and `Cancelling…`, and the confirm dialog's confirm action is disabled with the same copy.
- No optimistic completion: the UI only shows `Cancelled` after server reconciliation.
- Reconnecting is shown as an observation state, explicitly stating that generation continues on the server.
- The durable `cancelled` stage now reads `Cancelled` rather than the generic `Stopped`.

### Tests

`tests/durable-cancellation-resume.test.ts` (new, not run)

Static-invariant tests following the repository's existing convention. They assert the abort seam, read-only watcher, retry guard, terminal fencing, credit release, idempotency, resume behavior, bounded reconnect, and Stop UI guards by reading the authoritative source files.

## Sequence: explicit cancellation with an in-flight provider call

```mermaid
sequenceDiagram
    participant U as User
    participant UI as Browser observer
    participant API as Authenticated API
    participant DB as project_runs
    participant W as Worker
    participant P as Provider

    W->>DB: lease / heartbeat
    W->>P: streamed completion via complete callback
    U->>UI: Stop + confirm
    UI->>API: POST agent/stop
    API->>DB: verify owner, run, active state
    API->>DB: terminal cancelled + cancellation_requested_at + finished_at
    API->>DB: settle/release credits by existing RPC
    API-->>UI: confirmed cancelled
    W->>DB: watcher read (<= 2s)
    DB-->>W: cancelled / cancellation_requested_at
    W->>P: abort local stream
    P-->>W: external abort (TIMEOUT / external, non-retryable)
    W->>DB: re-read authoritative row
    W-->>W: cancelled, no retry, no terminal overwrite
    UI->>API: reconcile project + agent/status
    UI-->>U: Cancelled, completed files kept
```

The provider request already accepted upstream cannot be recalled by any local action. The guarantee is narrower and explicit: after cancellation is observed, no further provider call or batch starts, no late worker overwrites the terminal state, and no credit is released twice.

## Sequence: refresh, crash or another device

```mermaid
sequenceDiagram
    participant U as User
    participant UI as New browser tab / device
    participant API as Authenticated API
    participant DB as Backend run state
    participant W as Worker

    U->>UI: open project
    UI->>API: GET project + conversation
    UI->>API: GET agent/status + agent/progress
    API->>DB: owner-scoped read of latest run
    DB-->>API: run id, stage, startedAt, progress, activity history
    API-->>UI: authoritative state
    UI->>UI: restore run clock, timeline and observer
    Note over W: generation never depended on the originating browser
    W->>DB: continues batches, checkpoints and terminal state
    UI->>API: poll / realtime observation
    API-->>UI: reconciled progress and final state
```

No prompt is resubmitted. No new job is admitted. No credit is reserved again. A cancelled run does not auto-restart.

## Sequence: offline observation

```mermaid
sequenceDiagram
    participant UI as Browser observer
    participant API as Authenticated API
    participant W as Worker

    UI->>API: observation read fails
    UI->>UI: reconnecting; backoff 1s..30s with jitter
    Note over W: worker continues without the browser
    UI->>API: bounded retry
    API-->>UI: authoritative run state
    UI->>UI: reconcile missed progress, clear reconnecting
```

## Validation status

| Check | Status |
| --- | --- |
| Static inspection of changed files and diffs | PASS |
| Regression tests added | PASS (file written) |
| `npm test` | NOT RUN, prohibited by `AGENTS.md:29-35` |
| `npx tsc --noEmit` | NOT RUN, prohibited by `AGENTS.md:29-35` |
| `npm run lint` | NOT RUN, prohibited by `AGENTS.md:29-35` |
| `npm run build` / dev server / browser | NOT RUN, prohibited by `AGENTS.md:29-35` |
| SQL execution or migration application | NOT RUN, developer-controlled; no migration added |
| Live cancel during a paid provider call | NOT VERIFIED, requires developer staging run |
| Refresh / tab close / offline / cross-device live checks | NOT VERIFIED, requires developer staging run |
| Commit / push / deploy | NOT DONE |

The human developer must run the repository's documented checks before merge and validate the live cancellation and resume flows in staging. Migration file existence is not evidence of application; no migration was added or applied here.

## Scope notes

- No AI provider, model, fallback, generation architecture, durable queue, claim/lease model, credit-billing semantics, auth/authz, RLS policy, snapshot architecture, E2B isolation, migration, timeout, memory limit or generated file was changed.
- No secret was read or printed.
- The working tree also contained unrelated adaptive multi-agent changes when this work was done. Those files were not touched by this mission.
- Branch: `main`. No commit was created.
