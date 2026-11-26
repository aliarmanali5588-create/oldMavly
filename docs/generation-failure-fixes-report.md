# Generation Failure, Cost Accounting & Checkpoint Recovery Fix

## 1. Confirmed root causes

### Timeout and output-limit handling

- `src/lib/ai/agent.ts` used one fixed 12,000-token ceiling for every ordinary batch. A reasoning model spends part of that budget on hidden reasoning, so a large group could truncate at exactly 12,000 completion tokens. The failed run recorded two such `finish_reason: length` responses.
- All timeout variants collapsed into one retry decision. Idle stalls, absolute caps, worker deadlines and cancellations were not distinguished in the attempt record or in retry logic.
- A batch timeout or truncation was answered by reducing scope, which is correct, but the compact retry kept the same ceiling and the resume state did not persist that a single path had already exhausted its narrow retry.
- Model selection was verified as server-authoritative and unchanged. `src/lib/ai/models.ts` fixes the catalog to `deepseek/deepseek-v4.1-flash-1017`; `resolveGenerationModelSelection` rejects overrides and the adapter checks catalog membership before any network call. The recorded model was the configured model, not a routing defect. `MAVLY_CLEAN_BASELINE.md` was stale and named the previous Claude model; it has been corrected.

### Cost accounting

- `src/lib/observability/cost.ts` treats a run total as known only when every attempt reports a cost. That rule correctly prevents a partial sum being presented as a total, but it discarded the known $0.021 when seven timeout attempts had no usage, leaving `cost_known=false` and `reported_cost_usd=null`.
- Timeout attempts carried no usage evidence and there is no late provider reconciliation implementation, despite a captured `providerRequestId`.
- `boundedAttempts` in `src/lib/mavly/store.ts` dropped `runAttempt`, `timeoutClassification`, `retryReason` and timing fields, so persisted evidence could not express the global attempt index or the timeout class.
- No USD→INR provider-cost conversion or rate version exists in `project_runs`, `ai_usage_attempts` or `ai_cost_rates`. The `reported_cost_inr_paise` field in the brief does not exist in this checkout. INR appears only in customer package pricing and is unrelated to provider spend. No conversion was invented.

### Checkpoint and resume reliability

- Completion was defined only as “every planned path is in `completedPaths`”. `app/page.tsx` could remain the Mavly starter page and still pass path-presence verification.
- A single remaining truncated path was terminal unless more than one planned path remained. The AUREX run had a partial response checkpoint for `app/page.tsx` but no route to a bounded fresh attempt.
- `state.generated` was not seeded on resume, so a resumed result could claim an empty file list even though files were reused from the database.

### 3D output quality

- `src/lib/generation/strategies/3d/builder.ts` server-authored an icosahedron as `HeroCanvas` and made `ProductShowcase` a pure re-export of `HeroScene`. That is exactly the AUREX output: a generic primitive presented as a hypercar showcase.
- The blueprint's materials, camera and lighting reached the model only as prompt text; the deterministic scaffold ignored them.
- Visual QA ran once before generation and returned `unavailable` on static evidence, so it never acted as a quality gate.

## 2. Files modified

- `src/lib/observability/cost.ts` — added explicit partial-cost evidence without changing the all-or-nothing authoritative total.
- `src/lib/ai/timeout-classification.ts` — new pure taxonomy for idle timeout, absolute timeout, cancellation, worker deadline, output limit, malformed response, connection failure and rate limit.
- `src/lib/ai/agent.ts` — wired the taxonomy into attempt records and retry decisions; added group-aware batch token ceiling; seeded `state.generated` on resume.
- `src/lib/mavly/store.ts` — retained global attempt index, timeout class, failure class and retry reason in persisted attempt records.
- `src/lib/mavly/completion-gate.ts` — new pure gate requiring planned files to be present, non-starter and checkpoint-verified before a run can finish.
- `src/lib/mavly/run-agent.ts` — wired the completion gate and passed partial-checkpoint evidence into truncation retry classification.
- `src/lib/generation/state-machine.ts` — a lone truncated path is recoverable only when a partial checkpoint exists.
- `src/lib/generation/strategies/3d/builder.ts` — replaced the primitive scaffold with category-aware procedural vehicle geometry, blueprint-driven materials/lighting/camera, a distinct showcase, and working view controls.
- `MAVLY_CLEAN_BASELINE.md` — corrected stale model documentation.
- `tests/generation-failure-fixes.test.ts` — new regression tests.

No migration was created or executed. No generation, credit, auth, hosting or billing semantics were changed. No provider request was made during implementation or testing.

## 3. Timeout fixes

- Idle timeout, absolute timeout, external cancellation, worker deadline, output limit, malformed response and connection failure are now distinct classes.
- Identical retries are limited to genuinely transient connection/rate-limit failures and the manifest class's explicit opt-in. Timeouts on batches and repairs still reduce scope rather than paying for the same request again.
- Batch output ceiling now scales down for small groups and stays at the existing class ceiling for large groups and previews. It never increases a ceiling.
- The per-run provider attempt ceiling (default 12) and worker deadlines/leases are unchanged.

## 4. Cost-accounting fixes

- `partialCostEvidenceOf` reports known spend, known attempt count and unknown attempt count separately. Unknown attempts are never treated as free.
- The authoritative run total remains `null` when any attempt is unreported; a partial sum is never written as a total and never used for credit settlement.
- Persisted attempt records now retain the fields needed to trace and classify each paid call.
- No estimated cost is reported as actual. No new billing engine, credit path or currency conversion was introduced.

## 5. Checkpoint and resume fixes

- A run cannot complete while a planned file is missing, contains starter content in create mode, or lacks a verified checkpoint.
- Truncated partial responses remain context only; they never become files or an active preview.
- A lone truncated path with a partial checkpoint is now eligible for one bounded fresh attempt; without a partial checkpoint it remains terminal.
- Verified completed files are reused. The AUREX-style case is covered by a test asserting that only `app/page.tsx` is outstanding.
- `state.generated` is seeded from existing files for completed paths so a resumed result reports reused work truthfully.

## 6. 3D quality improvements

- The hero scaffold now emits separate extruded body, box cabin and four cylindrical wheels, with blueprint-driven materials, lighting and camera.
- `ProductShowcase` is a real lazy-loaded component, not a re-export. Front/side/rear controls drive the camera; reduced-motion and WebGL fallbacks remain.
- Three.js geometries are disposed on unmount. The procedural path is explicitly a fallback, not a claim of photorealism or a GLB/GLTF asset.
- A real GLB/GLTF asset is still preferred when one is available; no asset was fabricated.

## 7. Tests performed and exact outcomes

- `npx tsc --noEmit --skipLibCheck`: passed, 0 errors.
- Targeted new tests: 8/8 passed.
- Related suites before final changes: 132 tests, 116 passed, 14 pre-existing failures. After changes: 132 tests, 118 passed, 14 failures. The two apparent new failures were traced to my changes and fixed; the remaining 14 are pre-existing static-source assertions and a missing `standard.ts` fixture in the checkout.
- Full `npm test`: 1,618 tests, 1,544 passed, 74 failed. The 74 failures match the pre-change baseline count exactly; my work adds 8 passing tests and no new failures.
- `npm run lint`: exit 0, 0 errors, 18 pre-existing warnings.
- `npm run build`: exit 0, compiled successfully.
- `git diff --check`: clean.

No billable OpenRouter request was made. No real AUREX resume was initiated. No browser or live database verification was performed.

## 8. Remaining unknown expenditure

The seven timeout attempts with no reported usage remain financially unknown. The known recorded cost is $0.02101709364 from provider evidence supplied in the brief; this repository cannot independently confirm it. The approximately $0.04 account change must not be attributed to this run without provider-side billing records. There is no late reconciliation implementation in this codebase and no OpenRouter billing endpoint was called.

## 9. Infrastructure limitations requiring further action

- Migration 68 model-status evidence and migration 77 inline cost RPC remain outside this change. No SQL was executed and no remote database was touched.
- Run-level partial cost cannot be stored in `project_runs` without a new additive migration. This change keeps the authoritative total honest and exposes partial evidence in application logic only.
- `ai_cost_rates` is empty by design, so estimated cost remains unavailable. No rate card was invented.
- No USD→INR provider-cost rate or version exists. Adding one requires an operator-approved, versioned rate source and a migration; it was not guessed.
- Live 3D visual quality was not verified in a browser or sandbox. The improvement is structural and source-level, not a claim of rendered photorealism.
- The completion gate relies on verified checkpoint paths. A run whose manifest is absent cannot be gated; such legacy runs remain governed by the existing static verification path.
