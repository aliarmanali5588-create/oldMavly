# Runtime Sandbox Startup Timeout — Root-Cause Fix & Reliability Report

**Mission:** focused production-reliability fix for the staging `sandbox.start_failed` / `STARTUP_TIMEOUT` on `modern-responsive-landing-page` (sandbox `e5bb6234-f9f5-475e-848d-2695382dec4e`, trace `0be4fac3810745ecac63317406f5b2f8`).

**Date:** 2026-11-29

## Verdict

The failure is an **HTTP-readiness timeout, not a process-spawn failure**. The dev process started and stayed alive through the whole startup window; the server-side readiness probe never received an acceptable HTTP answer. The exact upstream reason (transport failure, wrong status, redirect, or preview-host access token) is **NOT VERIFIED**, because the only diagnostic emitted for the failure was silently erased by the observability sanitizer.

The permanent fix in this mission makes that diagnostic survive and separates process spawn from HTTP readiness in the event stream. It does not change generation, the durable queue, credits, auth, RLS, the E2B provider boundary, or the generated files.

## Evidence and reasoning

### What the incident timeline proves

- `sandbox.server_started` fired at 18:44:26; `sandbox.start_failed` at 18:45:29. The 63-second gap matches the default `MAVLY_RUNTIME_SANDBOX_STARTUP_TIMEOUT_SECONDS` of 60 seconds (`src/lib/runtime-sandbox/config.ts:60,240-243`).
- The failure code was `STARTUP_TIMEOUT`, not `DEV_SERVER_EXITED`. In `src/lib/runtime-sandbox/service.ts:1537-1550`, `DEV_SERVER_EXITED` is emitted only when `listProcesses` shows the spawned `devPid` is gone. The process was therefore alive for the full window.
- `sandbox.server.started` is emitted immediately after `startBackground` returns a PID (`service.ts:1422-1428`). It means **process spawned**, not HTTP ready. Readiness is a separate server-side probe loop (`service.ts:1461-1531`) that accepts only 2xx/3xx (`src/lib/runtime-sandbox/policy.ts:693-695`).
- `sandbox.install.completed` at 18:44:24 proves dependency install finished; it is not readiness proof. The egress restriction at 18:44:25 and the preview-host traffic-access-token behavior remain **candidate contributors**, not proven causes. No provider change was made without evidence.
- Peak memory 245 MB / 2048 MB gives no evidence of memory pressure. No memory or timeout limit was increased.
- `verification.unavailable` / `android_build.unavailable` with reason `disabled` are separate disabled subsystems; source inspection found no dependency from the runtime readiness loop on either. They are not treated as causes.

### Confirmed defect (fixed)

`persistFailure()` emitted `sandbox.start_failed` with `reason: reason.slice(0, 80)` (`service.ts:501` before this change). The event sanitizer accepts `reason` only when it matches `/^[A-Za-z0-9._:-]{1,80}$/` (`src/lib/observability/events.ts:509-520`), so the human-readable sentence was dropped from the log line. That is exactly why the Vercel event carried no readiness detail. The durable `failureReason` column was unaffected.

## Changes made

### `src/lib/runtime-sandbox/service.ts`

1. `sandbox.start_failed` now emits a sanitizer-safe `reason` token derived from the failure code, via a new `safeEventReason()` helper. Provider prose is never placed in an allowlisted field; the full text remains in the durable `failureReason`.
2. `sandbox.start_failed` now also carries `runtimePort`, `healthHttpStatus`, `redirects`, elapsed `commandMs` and `remainingBudgetMs` from the existing diagnostics, so a terminal failure states the detected port, last HTTP answer and timing.
3. `sandbox.server.started` now reports `status: "process_spawned"` and `stage: "process_start"` instead of the ambiguous `"started"`. It no longer reads as readiness proof.
4. The readiness loop emits a bounded `sandbox.command.failed` event with `stage: "readiness"`, `errorClass: "READINESS_PROBE_FAILED"`, a safe `reason` (`http_<status>` or `no_response`), `runtimePort`, `redirects`, elapsed `commandMs` and `remainingBudgetMs`. It emits once per distinct outcome, not once per poll, so there is no per-second log flood. No new event names, no new fields, no secrets or env values.

All fields used are already in the observability allowlist (`src/lib/observability/events.ts:252,264-265,289,311,358-359,365,378`). No migration is needed.

### `tests/runtime-sandbox.test.ts`

Added four regression tests using the existing `deps()` / `mockProvider()` / `config()` seams:

- readiness timeout records separate process-spawn and HTTP-readiness evidence, with correct failure code and port/status on `sandbox.start_failed`;
- a probe that never answers is distinguished from a wrong HTTP status (`no_response` vs `http_503`);
- readiness success emits `sandbox.ready` separately from `sandbox.server.started`;
- a failed runtime start preserves the source snapshot and destroys only the sandbox.

The existing suite already covers successful startup, process exit before readiness, wrong port, delayed readiness, hot reuse, healthy/stale sandboxes, concurrent starts and source preservation. Those paths were not duplicated.

## What was deliberately not changed

- No timeout, retry interval or memory limit was increased; the 60-second startup budget is already separate from create (120s) and install (120s) budgets, and the request-level start budget (`src/lib/runtime-sandbox/start-budget.ts`) already accounts for them.
- No E2B provider, host, traffic-token or egress behavior was changed. Those remain hypotheses until live evidence shows a direct dependency.
- No generated file, checkpoint, snapshot, static preview, migration, auth rule, credit rule, queue or worker behavior was touched.
- No automatic repair or regeneration was triggered.

## Validation status

| Item | Status |
| --- | --- |
| Static source trace of the full runtime lifecycle | PASS |
| Root cause narrowed to HTTP readiness | PASS (static) |
| `git diff --check` | PASS |
| Tests, lint, typecheck, build, dev server, browser | NOT RUN — prohibited by `AGENTS.md:29-35`; developer runs these |
| Live staging retry of the existing project | NOT RUN — developer-controlled |
| Exact upstream readiness failure reason | NOT VERIFIED — diagnostic was erased before this fix |
| `verification` / `android_build` direct dependency | NOT FOUND in source; not treated as cause |

## Developer validation checklist

1. Run the repository checks (`npm test`, `npx tsc --noEmit`, `npm run lint`, `npm run build`) on this branch; the agent did not run them under the repository policy.
2. Retry the runtime start for `modern-responsive-landing-page` in staging using the **existing** source snapshot. Do not regenerate the project.
3. Confirm the new event sequence: `sandbox.server.started` with `status=process_spawned`, then either `sandbox.ready` or a `sandbox.command.failed` with `stage=readiness` and `reason=http_<status>` / `no_response`, then `sandbox.start_failed` with a surviving `reason=STARTUP_TIMEOUT` plus `healthHttpStatus` and `runtimePort`.
4. If readiness still fails, the new `reason` and `healthHttpStatus` identify the next concrete step: a non-2xx/3xx status points at the app or port; `no_response` points at the provider preview host, traffic-token/access path, or egress timing. Investigate that specific path only.
5. Confirm the static preview and all 15 generated files remain available throughout.

## Bottom line

The code now tells the truth about where startup failed. The next staging retry will either succeed or produce the first usable readiness evidence for this incident. Until that retry is run, the live preview is **NOT VERIFIED**.
