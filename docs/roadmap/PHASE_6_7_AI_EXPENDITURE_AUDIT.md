# Phase 6.7 — AI Expenditure Audit

Status: static source audit only. No tests, lint, typecheck, build, dev server, browser, SQL, migration, deployment, or paid provider call was run. No savings percentage or token cost is claimed.

## Scope

Full generation lifecycle: prompt ingestion, context construction, project file selection, planning/manifest, file batches, provider retries, malformed/truncated responses, repair, image generation, usage accounting, interrupted/duplicate requests, and run-to-provider correlation.

Primary evidence: `src/lib/mavly/run-agent.ts`, `src/lib/ai/agent.ts`, `src/lib/ai/openrouter.ts`, `src/lib/ai/retry.ts`, `src/lib/ai/budget.ts`, `src/lib/ai/stream-contract.ts`, `src/lib/generation/worker.ts`, `src/lib/generation/state-machine.ts`, `src/lib/mavly/provider-usage.ts`, `src/lib/mavly/provider-cost.ts`, `src/lib/observability/cost.ts`, `src/lib/credits/*`, `src/lib/sandbox/{verification,repair,state}.ts`, `src/lib/images/service.ts`, `src/lib/mavly/image-limits.ts`, and migration 86.

## Lifecycle summary

1. Admission creates a durable `project_runs` row through `create_generation_job` with idempotency and backlog caps (migration 10, tightened by migration 63).
2. The Railway worker claims with a fresh lease token and fixed identity proof; local/Vercel paths remain inline.
3. `run-agent.ts` builds a bounded context from persisted source, memory, rules, design, schema and work log.
4. `agent.ts` requests a manifest/plan, then bounded file batches. Every real call goes through OpenRouter with streaming and usage included.
5. Checkpoint writes persist verified batches; retries resume only from verified checkpoints.
6. A successful changed-source run requires a `ready` result snapshot before terminal success, settlement and verification handoff.
7. Verification is separate and optional. Repair is bounded and writes a new immutable repair snapshot.
8. Image generation is separate: planning-driven assets are reusable; the standalone route is unbilled and persists nothing.

## Findings

Severity is risk/severity of the code path, not a measured incident.

### 1. Duplicate provider calls from bounded retries — High, bounded risk

- `src/lib/ai/retry.ts:37-43` sets `maxAttempts: 4` by default.
- `src/lib/ai/agent.ts:765-807` sets manifest/repair/batch policies to `maxAttempts: 2`.
- `src/lib/ai/agent.ts:818-831` enforces a per-run ceiling of 4–40 attempts, default 12.
- Each retry is a new outbound call and may be billed. The ceilings are present; no runaway loop is demonstrated.
- Action: keep ceilings. Ensure every attempt carries provider attempt/request ids. Already present in generation events and migration 86 per-request usage.

### 2. Duplicate paid work across durable/inline attempts — High, documented non-exactly-once risk

- `src/lib/generation/state-machine.ts:242-244` states a retry is a new job attempt, not exactly-once; only verified checkpoints are reused.
- `src/lib/generation/worker.ts:521-539` passes `resume` on later job attempts.
- `src/lib/mavly/run-agent.ts:666-679` seeds carried usage for inline continuations.
- Unverified provider work before lease loss can be repeated. This is a real cost risk, not proof of a specific duplicate run.
- Action: preserve checkpoint-only resume. Do not increase concurrency or relax fencing.

### 3. Echoed completed files can be paid for but skipped — Medium

- `src/lib/ai/agent.ts:2999-3003` refuses to write the same path twice if a provider echoes it.
- `src/lib/ai/agent.ts:3828-3830` tells the provider not to return completed paths.
- `src/lib/ai/agent.ts:3889-3905` includes completed paths in the file index.
- Duplicate writes are prevented; duplicate paid generation is not strictly prevented.
- Action: no generation change now. Log skipped echoed paths in attempt metadata when the existing metadata path is touched.

### 4. Large accumulated batch context — Medium

- `src/lib/ai/agent.ts:604-615` bounds individual components: 120,000 context chars, 60,000 batch context chars, 8,000 memory/plan chars.
- `src/lib/ai/agent.ts:3749-3752` slices design to 30,000, memory to 8,000, schema to 12,000.
- `src/lib/ai/agent.ts:3808-3826` assembles manifest, plan, design, schema, memory, engineering context, rules, starter, focus, images and file context into one batch prompt.
- Components are bounded, but no single aggregate prompt cap is visible. Input cost can grow across batches.
- Action: add one aggregate prompt-size budget using existing `InstructionContextMetrics` values before any future prompt expansion. No model or prompt-content change in this phase.

### 5. Output budget and truncation — Medium, historical defect mitigated

- `src/lib/generation/file-output-budget.ts:42-50` documents the old mismatch: preflight measured 48 KB against a 24k ceiling while the request capped at 12k tokens.
- `file-output-budget.ts:95-141` now applies safety margin and scales output ceiling to group bytes.
- `src/lib/ai/agent.ts:720-748` uses the scaled ceiling; comments record that a flat 12k ceiling caused paid `finish_reason: "length"` and compact retries.
- Action: keep preflight and request ceilings unified. No change in this phase.

### 6. Repeated planning — Medium, risk only

- `src/lib/mavly/run-agent.ts:395-463` persists manifest/planning checkpoints.
- `src/lib/ai/agent.ts:3675-3712` is the paid manifest call.
- Checkpoint reuse is demonstrated; no static proof that planning repeats when checkpoint persistence succeeds.
- Action: keep checkpoint reuse. Add a planner-repeat diagnostic only if live logs show recurrence.

### 7. Repair cannot improve the same failure — Medium

- `src/lib/sandbox/state.ts:82-98` permits repair only for build/runtime/health failures.
- `state.ts:349-358` caps repairs at 2 with bounded output/context/files.
- `src/lib/sandbox/repair.ts:176` refuses repeat repair when the previous fingerprint equals the current fingerprint.
- The fingerprint is stored in a human-readable summary; repair results carry tokens/cost but no visible run/provider-request id in the shown contract.
- Action: keep the fingerprint guard. Add structured fingerprint and provider-request correlation when the repair usage path is next modified. No change in this phase.

### 8. Image generation cost/correlation gap — High

- `src/lib/mavly/api.ts:3924-3927` states no credit charge for images.
- `api.ts:3956-3965` consumes a limiter before generation.
- `api.ts:3975-3979` states provider cost is not returned and remains server-side for future accounting.
- `src/lib/mavly/image-limits.ts:9-21` explicitly says counters are in-memory and not a hard global cap.
- `src/lib/ai/openrouter-images.ts:28-33` does not retry timeout/network because the call may already be billed.
- `src/lib/images/service.ts:405-421` reuses ready assets and records zero cost when no call is made.
- This is a demonstrated accounting/correlation gap, not observed spend.
- Action: persist provider-reported image cost and provider request id in existing server-side image/usage records. Do not add billing semantics in this phase.

### 9. Usage can be lost from the bounded attempt list — High

- `src/lib/observability/cost.ts:85-119` explains that `provider_attempts` retains only the newest 60 records and run totals must combine persisted prior totals with current attempts.
- `supabase/migrations/31_credit_foundation.sql:1529-1536,1592-1623` inserts one usage row per retained attempt with an idempotent key.
- `src/lib/credits/store.ts:589-638` provides per-attempt begin/complete RPCs.
- Worker paths use per-attempt RPCs; inline guard evidence shows derived tracking disabled (`trackProviderUsage: false`) with carried usage seeded from the row.
- Truncation-loss design risk is demonstrated; a specific lost row was not observed.
- Action: record inline attempts through existing per-attempt RPCs before the retained list can truncate. Do not change credit settlement.

### 10. Interrupted requests and provider-request correlation — High

- `src/lib/ai/openrouter.ts:105-110` captures `x-request-id`, `x-openrouter-request-id`, and `openrouter-processing-id`.
- `openrouter.ts:302-325` classifies external abort as non-retryable timeout and idle/absolute timeout as retryable with partial content.
- `openrouter.ts:365-373` builds success/failure metadata from response headers.
- `src/lib/mavly/run-agent.ts:524-567` correlates generation events with trace/run/project/worker/attempt and cumulative usage.
- Repair and direct-image records do not visibly carry the same provider-request correlation.
- Action: capture provider request id as soon as headers arrive and include it in abort, repair and image records using existing allowlisted fields.

## Confirmed cost-control corrections in this phase

No model, provider, prompt, concurrency, credit or billing change was made. The phase implemented structured observability corrections only, so duplicate calls, retries, repair skips and cleanup failures are diagnosable without spending API credits. Cost-control code changes are deliberately deferred where the existing ceiling or checkpoint already mitigates the risk.

## Prioritized remaining issues

1. Persist image cost/provider request id for direct and planning-driven image calls.
2. Record inline provider attempts through per-attempt RPCs before bounded-list truncation.
3. Add a single aggregate prompt-size budget before any future context expansion.
4. Add structured repair fingerprint and provider-request correlation.
5. Emit planner-repeat diagnostic only if live evidence shows repeated planning.
6. Log skipped echoed paths when the attempt metadata path is next changed.

## Blocked checks

Tests, lint, typecheck, build, dev server, browser, SQL, migrations, paid generation and live provider billing review are BLOCKED by `AGENTS.md` or developer-controlled operations. No runtime cost figure is claimed.
