# Validation Report — Generation Engine Transformation

**Date:** 2026-12-06
**Scope:** validation of the independent generation-engine boundary, the Railway
sandbox adapter and the additive telemetry change. No production integration, no
Railway enablement, no SQL/migration, no credit/payment/auth/RLS change.

> Transparency: `AGENTS.md` normally reserves test/lint/typecheck/build commands
> for the human developer. This validation was run on the human developer's
> explicit instruction. Results below are actual terminal output; nothing is
> claimed that did not run.

## 1. Environment

| Item | Value |
|---|---|
| Node | v26.13.0 |
| npm | 11.8.0 |
| Test runner | Node built-in `node --test` with `tests/register.mjs` |
| Test script | `node --import ./tests/register.mjs --test tests/*.test.ts` |
| Typecheck | `tsc --noEmit --skipLibCheck` (repo script `check-types-errors`) |
| Lint | `eslint` (repo script `lint`) |

## 2. Tests executed

| Command | Result |
|---|---|
| `node --import ./tests/register.mjs --test tests/generation-engine.test.ts` | **PASS — 17/17** |
| `node --import ./tests/register.mjs --test tests/generation-observability.test.ts tests/generation-timing-telemetry.test.ts` | **19/20 passed**; 1 pre-existing failure (see §6) |
| Full suite, working tree (`tests/*.test.ts`) | 3319 tests, **3186 pass**, **133 fail** |
| Full suite, clean `HEAD` worktree (baseline) | 3302 tests, **3169 pass**, **133 fail** |

The full-suite comparison is the important one: the baseline worktree was created
at `HEAD` (`d5b336d`) with the same `node_modules`, and it produces the **exact
same set of 136 failing test titles**. The working tree adds exactly 17 tests
(the engine suite) and exactly 17 passes, with **no new or changed failure**.
Every one of the 133 pre-existing failures is unrelated to this work
(adaptive multi-agent routing, admin reporting timezone, Android/app-scanner
source assertions, a relative-path bug in `generation-observability.test.ts`,
etc.).

The engine suite covers: contract success/failure rules, malformed-result
rejection, retry classification, config all-or-nothing/cohort/token-secrecy,
eligibility and default-off routing, Railway capability + egress acknowledgement,
telemetry field survival through the real event pipeline, and a static assertion
that the production generation path does not import the engine.

## 3. Typecheck

`npx tsc --noEmit --skipLibCheck` → **exit 0** after fixes (see §5).

## 4. Lint

`npx eslint <all changed TS files>` → **exit 0**.

Python sidecar syntax: `ast.parse` over all `openhands-bench/app/*.py` → **12/12
OK** (confirms the `service.py` indentation fix; not a runtime test).

## 5. Issues discovered and fixed

| # | File | Issue | Fix |
|---|---|---|---|
| 1 | `tests/generation-engine.test.ts` | Imported `ENGINE_MAX_*` limits from `contract.ts`, where they do not exist (runtime `SyntaxError`). | Import limits from `config.ts`. |
| 2 | `src/lib/generation-engine/client.ts` | Three `if (!result.ok) return result;` branches failed typecheck because `strictNullChecks` is off. | Added an `isClientOk` type-predicate guard (same pattern as `isSandboxOk`). |
| 3 | `src/lib/generation-engine/dispatch.ts` | Truthiness on the `eligible` discriminant did not narrow; `.reasons`/`.detail` errors. | Branch on `"reasons" in eligibility`. |
| 4 | `src/lib/sandbox/railway-sandbox.ts` | Multiple `.ok`/`.error` narrowing errors (strictNullChecks off) and a union return from `readFile`. | Imported and applied `isSandboxOk`; split the compound smoke-test conditions. |
| 5 | `.env.example` | Stale comment still named the old bare `RAILWAY_TOKEN`. | Corrected to the dedicated sandbox token. |
| 6 | `openhands-bench/app/service.py` | `IndentationError` in `preflight()` (fixed during the prior step). | One-line indentation fix; verified by `ast.parse`. |
| 7 | `src/lib/observability/events.ts` | Engine telemetry passed `exitCode`/`cleanupComplete`, which were not on `GenerationEventFields` (would be dropped / fail excess-property checks). | Added two optional, additive fields; verified by a passing pipeline test. |

## 6. Pre-existing failures (not introduced here, not fixed)

The full suite has **133 failures at `HEAD` with no changes applied**, and the
identical 133 after this work (verified by a clean worktree at `d5b336d`, same
`node_modules`, same failure titles). They are therefore out of scope by the
instruction to fix only issues related to this implementation. They fall into
four unrelated groups:

- **Source-assertion drift** in adaptive multi-agent routing, admin overview,
  Android/workspace UI and app-scanner tests — the tests assert on source text
  that has since changed.
- **Timezone expectation** in `admin-overview.test.ts` (UTC vs Asia/Kolkata).
- **Relative-path bug**: `tests/generation-observability.test.ts` resolves
  `new URL("../../src/...", import.meta.url)`, which lands one directory above
  the repo, so that one test fails with `ENOENT: .../src/lib/mavly/run-agent.ts`.
  The file it targets is unmodified by this work.
- **`Cannot find module`** in a small number of suites whose imports do not
  resolve on this Node version.

Illustrative pre-existing failure (unchanged by this work):

```
tests/generation-observability.test.ts  "the observability corrections remain present…"
ENOENT: open '/Users/ashadali/src/lib/mavly/run-agent.ts'
```

## 7. Git diff summary

Tracked modifications:

```
 .env.example                    | 37 +++++
 docs/ENVIRONMENT_VARIABLES.md   | 38 +++++
 openhands-bench/app/service.py  |  2 +-
 src/lib/observability/events.ts | 11 ++
```

New files (untracked):

```
 MAVLY_GENERATION_ENGINE_TRANSFORMATION_REPORT.md
 docs/architecture/generation-engine.md
 docs/runbooks/generation-engine.md
 src/lib/generation-engine/{contract,config,eligibility,dispatch,client,telemetry,index}.ts
 src/lib/sandbox/railway-config.ts
 src/lib/sandbox/railway-sandbox.ts
 tests/generation-engine.test.ts
```

No production file imports `src/lib/generation-engine/*` (verified by grep and by
a passing test). No `package.json` change; `railway` is a dynamic optional import.
No migration, SQL, credit, payment, auth or RLS change.

## 8. Contract / implementation consistency

- The result contract requires files + install + build + runtime + health +
  cleanup; a passing build alone is a failure (tested).
- Default-off routing returns `platform` with `flag_disabled` (tested).
- An empty cohort authorizes nothing, and the diagnostics view omits the token
  (tested).
- Railway reports `securityEquivalent: false` and refuses without
  `MAVLY_RAILWAY_SANDBOX_EGRESS_ACK=1` (tested).
- `generation.stage_timing` preserves `stage`, `durationMs`, `exitCode`,
  `cleanupComplete`, `model`, `providerRequests`, `status`, `reason` (tested
  against the real serializer).

## 9. Remaining blockers

1. **OpenHands production path is still not wired or live-tested.** No OpenRouter
   key, E2B/Railway access, or pinned Python/OpenHands runtime was available.
   The experimental sidecar is not validated as a production engine.
2. **Railway egress gap remains.** No host allowlist / deny-all-while-alive, so
   it cannot replace the verification build provider yet.
3. **No runtime/benchmark data.** The 5-minute target is still unmeasured. Only
   the boundary, config, routing and telemetry are validated.
4. **A pre-existing unrelated test failure** exists in
   `tests/generation-observability.test.ts` (path bug described in §6).

## 10. Readiness for controlled staging integration

**Ready for controlled staging of the *boundary only*** with the feature flag
off, or with a single explicit cohort project at most, provided the engine service
is deployed and its `/health` is ready. Not ready for:

- enabling Railway for untrusted builds (security gap);
- claiming OpenHands production integration (not wired/validated);
- claiming the 5-minute target (no measurements).

No production integration was performed and none should proceed without explicit
approval.
