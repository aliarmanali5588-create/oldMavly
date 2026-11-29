# Phase 6.8 — Validation Matrix

Status: static inspection only. Per `AGENTS.md:29-35`, agents must not run automated verification of any kind. No test, lint, typecheck, build, dev server, browser, HTTP probe, SQL, migration, deployment or paid provider call was run.

Labels: **PASS** = static source contract present and coherent; **NOT RUN** = permitted only to the human developer; **BLOCKED** = repository policy or developer-controlled prerequisite; **NOT VERIFIED** = requires live evidence.

| Area | Case | Status | Evidence / required proof |
| --- | --- | --- | --- |
| Generation finalization | Changed source + ready result snapshot | PASS (static) | `src/lib/mavly/finalization.ts`, `run-agent.ts:3439-3478` gate success on ready snapshot. Live proof: staging run. |
| Generation finalization | Changed source + failed snapshot | PASS (static) | `finalization.ts`, `run-agent.ts` emits `generation.finalization_failed`, fails with `GENERATION_PERSIST_FAILED`. |
| Generation finalization | Partial snapshot writes | PASS (static) | `src/lib/mavly/snapshots.ts:200-265` marks metadata not restorable and never presents failed rows as ready. |
| Generation finalization | No-change generation | PASS (static) | `source_unchanged` classification and verification skip in `run-agent.ts`. |
| Generation finalization | Work-log-only changes | PASS (static) | `isAgentControlPath` excludes `.mavly/**` from user-source change detection. |
| Generation finalization | Duplicate finalization | PASS (static) | Fenced `finishRun` with lease token/expiry; duplicate delivery cannot rewrite terminal state. |
| Generation finalization | Worker crash during finalization | PASS (static) | Lease fencing and recovery sweeps; no terminal success without valid snapshot. |
| Worker reliability | Lease expiration | PASS (static) | Migration 16 recovery, `worker.ts` sweep, `lease_recovered` now includes errorClass/reason. |
| Worker reliability | Lease renewal transient failure | PASS (static) | `worker.ts:743-762` tolerates two failures before `lease_lost`. |
| Worker reliability | Repeated lease rejection | PASS (static) | Third consecutive rejection emits `generation.lease_lost`. |
| Worker reliability | Stale worker terminal write | PASS (static) | `store.ts` worker-branch expiry guards on finish/heartbeat/manifest. |
| Worker reliability | Concurrent claims | PASS (static) | Migration 63 advisory lock, `FOR UPDATE SKIP LOCKED`, fresh fencing token. |
| Worker reliability | Duplicate queue delivery | PASS (static) | Idempotent admission, fenced writes, checkpoint validation. |
| Worker reliability | Retry ceiling | PASS (static) | Migration 16 dead-letter at max attempts; run-agent ceiling. |
| Worker reliability | Crash and recovery | PASS (static) | Checkpoint-only resume, orphan/lease sweeps. Live proof required. |
| Verification | Invalid snapshot | PASS (static) | Enqueue requires ready snapshot; each tick re-reads and re-hashes. |
| Verification | Immutable snapshot verification | PASS (static) | `src/lib/sandbox/verification.ts` uses effective snapshot/hash. |
| Verification | Build failure | PASS (static) | `build_failed` distinct from runtime/health; bounded repair. |
| Verification | Runtime startup failure | PASS (static) | `runtime_start_failed` distinct. |
| Verification | Health-check failure | PASS (static) | `health_check_failed` distinct; `passed` requires all three. |
| Verification | Successful repair | PASS (static) | New immutable repair snapshot; requeue against effective snapshot. |
| Verification | Failed repair | PASS (static) | Original outcome preserved on failure. |
| Verification | Repair exhaustion | PASS (static) | `repairAllowedFor`, persisted budget, hard cap 2. |
| Verification | Effective snapshot/hash after repair | PASS (static) | `effectiveSnapshotId`/`effectiveSourceHash` projected through store and API. |
| E2B preview | Successful creation | NOT VERIFIED | Admin connection check and runtime `ensure` require live E2B credentials/template. |
| E2B preview | Client timeout, provider success | PASS (static) | `e2b-provider.ts` bounded lookup on timeout, metadata match, exactly-one adoption. |
| E2B preview | Idempotency replay | PASS (static) | Per-record key passed to `Sandbox.create`; SDK 2.62.0 supports it. Live replay NOT VERIFIED. |
| E2B preview | Metadata-scoped adoption | PASS (static) | `adoptionMetadata` exact-key equality; ambiguous result refused. |
| E2B preview | Ambiguous adoption | PASS (static) | `adopted.value.length !== 1` returns original timeout. |
| E2B preview | Runtime startup and health | NOT VERIFIED | `service.ts` readiness probe is source-complete; live server response required. |
| E2B preview | Cleanup after failed install | PASS (static) | `persistFailure` enqueues cleanup and attempts destroy; `sandbox.cleanup.pending` now emitted. |
| E2B preview | Cleanup after runtime crash | PASS (static) | Expired/provider-expired paths enqueue cleanup; outbox retries. |
| E2B preview | Expired sandbox recovery | PASS (static) | `reconciler.ts` and worker sweeps; live provider proof required. |
| API/DB compatibility | RPC names/signatures | PASS (static) | Store calls match migration definitions for `append_agent_activity_event`, `begin_runtime_sandbox_v2`, `update_runtime_sandbox`, `record_runtime_sandbox_cleanup`, model verification and usage RPCs. |
| API/DB compatibility | Applied schema | NOT VERIFIED | Repository files are not proof of database application. Developer must check markers. |
| Automated validation | Tests/lint/typecheck/build | BLOCKED | `AGENTS.md:29-35`. Human developer runs them before merge. |

## Required human-run checks

`npm test`, `npx tsc --noEmit`, `npx tsc --noEmit --noUnusedLocals --noUnusedParameters`, `npm run lint`, `npm run build`. None was run by the agent.

## Production blockers

1. Migration 86 applied state and fresh Railway model evidence unconfirmed.
2. Migration 89 applied state unconfirmed.
3. Worker claim secret hash, Railway IDs and schema marker 75 unconfirmed.
4. Runtime sandbox markers 34/57/58/64 and verification markers 17/19 unconfirmed.
5. Live E2B create/list/kill/template/health/cleanup unconfirmed.
6. End-to-end staging generation unconfirmed.
