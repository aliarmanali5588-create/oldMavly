# Mavly — Layer D: Quality Assurance, Verification and Self-Repair Engine

**Date:** 2026-11-30
**Branch:** `main` at `f6bd240` (dirty working tree — see §33)
**Verdict:** **PARTIALLY IMPLEMENTED — DEVELOPER VALIDATION PENDING**

> Static source inspection only. No test, typecheck, lint, build, dev server,
> browser automation, migration, SQL, provider call or live run was executed,
> because `AGENTS.md:29-35` prohibits automated verification by agents. Every
> "verified" below says what it actually is.

---

## 1. Executive summary

The audit found substantially more than Layers A–C did, and one thing that
changes the shape of the task.

**Mavly already has a real verification and repair engine.** `src/lib/sandbox/`
holds 57 KB of leased, fenced, E2B-backed verification (`verification.ts`), 18 KB
of policy, a 16 KB repair engine, and migration 19 with the durable verification
row, lease tokens, fenced RPCs and a repair counter. It is wired into
`run-agent.ts:3996` behind a config and cohort gate. That is **PRESERVED** and
this work does not touch it.

**The gap was never "run a build". It was "decide what the result means".**

Three specific things did not exist:

1. **No evidence contract.** A check result had no revision binding, no evidence
   kind, and no way to distinguish "the build passed" from "a model thought the
   code looked fine". Nothing structurally prevented a recommendation from being
   recorded as a pass.
2. **No adaptive profile.** Nothing chose which checks a given change warranted.
3. **No quality state.** Verification had `passed`/`failed`; there was no
   `not_verified`, no `blocked`, no `verified_with_warnings`, and no separation
   between "generation finished" and "quality confirmed".

**And one finding that must be stated plainly:** `src/lib/sandbox/repair.ts`
`generateRepair` calls `chatCompletion` directly. It is a second generation path
that does not go through `generateApp`. It writes through immutable snapshots
rather than `project_files`, so it does not breach the single-writer rule — but it
is a second provider call path, and the brief's constraint is that repair uses the
existing generation engine. **Layer D does not extend it and does not call it.**
See §22 and §32.

**What this work adds: eight pure modules, 259 assertions, one additive
observability change, zero new tables, zero migrations.**

## 2. Initial repository audit

### 2.1 The audit map

| Capability | Existing status | Source evidence | Missing integration |
|---|---|---|---|
| **Source validation** | `IMPLEMENTED` | `verification/static.ts` `runStaticVerification` — 6 checks, wired at `run-agent.ts:3679` and `api.ts:3468` | No revision binding, no evidence kind |
| **Dependency validation** | `PARTIALLY IMPLEMENTED` | `static.ts` `localImportSpecifiers` + `resolvesToProjectFile`; Layer C `dependency-graph.ts` | No undeclared-package check; no confidence model in the static path |
| **Type/structural checks** | `NOT IMPLEMENTED` | no `tsc` invocation anywhere in `src/lib/` | Entirely absent |
| **Build verification** | `IMPLEMENTED` | `sandbox/verification.ts` stages `installing` → `building`; `BUILD_EXIT_MARKER` | — |
| **Runtime verification** | `IMPLEMENTED` | stages `runtime_starting` → `health_checking`; `parseHealthOutput`, `isHealthyHttpStatus` | — |
| **API verification** | `NOT IMPLEMENTED` | no route probing; `apiSurface` capability does not exist | Entirely absent |
| **Responsive verification** | `NOT IMPLEMENTED` | grep `responsive`/`viewport` in `src/lib/` → zero | Entirely absent |
| **Visual verification** | `NOT IMPLEMENTED` | grep `screenshot` in `src/lib/` → zero | Entirely absent |
| **Accessibility verification** | `NOT IMPLEMENTED` | grep `a11y`/`axe`/`aria` in `src/lib/` → zero | Entirely absent |
| **Security verification** | `PARTIALLY IMPLEMENTED` | `policy.ts` `isSecretPath` excludes secrets from the bundle | No source scan; nothing looks *for* a leaked key |
| **Repair orchestration** | `IMPLEMENTED` | `sandbox/repair.ts` + `verification.ts:1376` | **Second provider path** (§22) |
| **Re-verification** | `IMPLEMENTED` | repair produces a new snapshot; verification re-runs against it | — |
| **Quality report** | `NOT IMPLEMENTED` | grep `qualityReport` in `src/` → zero | Entirely absent |
| **Layer A integration** | `PRESERVED` | durable verification row, lease, fenced RPCs, `VERIFICATION_MAX_ATTEMPTS = 2` | `authorizeTransition` still unwired |
| **Layer B integration** | `PARTIALLY IMPLEMENTED` | `agent-roles.ts` (5 roles), `task-graph.ts`, `file-ownership.ts` | No quality/repair task type |
| **Layer C integration** | `PARTIALLY IMPLEMENTED` | `dependency-graph.ts`, `project-inventory.ts` available | `buildProjectContext` / `persistProjectMemory` still have zero call sites |

### 2.2 Classification summary

- **PRESERVED:** the entire `src/lib/sandbox/` verification engine, migration 19,
  `verification/static.ts`, E2B integration, `generateApp`, `project_files`
  persistence, Layer A recovery, Layer B roles and ownership, Layer C intelligence.
- **IMPLEMENTED (this work):** quality contracts, adaptive profiles, source and
  dependency checks with revision binding, security scan, repair planning,
  aggregation, durability seam, cycle orchestration, quality report.
- **PARTIALLY IMPLEMENTED:** dependency validation (no undeclared-package check
  before this work), security (exclusion only, no scan), Layer B/C seams.
- **BLOCKED:** `authorizeTransition` wiring, Layer C call sites — both on
  concurrently-modified files.
- **NOT IMPLEMENTED, deliberately:** type/structure, API, responsive, visual,
  accessibility checks. See §32 — these need a browser and a `tsc` invocation,
  both of which are prohibited for an agent to run, and building them without ever
  executing them would be the exact "unverified capability" this layer exists to
  prevent.
- **NOT VERIFIED:** whether migration 19 is applied to any live database.

### 2.3 Concurrent work

16 modified files and 35 untracked files were present at audit time, including
`run-agent.ts` (397 changed lines), `agent.ts` (148), `orchestrator.ts`,
`state-machine.ts`, `worker.ts`. **None were touched.** My diff is confined to
`src/lib/observability/events.ts`.

## 3. Layer A integration status

**PRESERVED. No new retry, lease, queue or recovery mechanism was created.**

| Layer A capability | How Layer D reuses it |
|---|---|
| Durable run state | Quality results carry `runId`; no parallel run record |
| Lease fencing | `mayRecordResult` refuses a write without the current lease |
| Recovery coordinator | Untouched; quality cycles are recovered with the verification row |
| Retry and backoff | Untouched; `VERIFICATION_MAX_ATTEMPTS = 2` governs |
| Cancellation | `mayRecordResult` refuses any write on a cancelled run |
| Resume | `planResume` reuses valid results for the same revision |
| Dead-letter | Untouched |
| Failure classification | Reuses `VerificationErrorClass`; adds no second taxonomy |
| `authorizeTransition` | **Still unwired — zero callers outside `state-machine.ts`** |

**The one thing Layer D adds to Layer A:** `mayRecordResult`, which answers "may
this worker write this result?" using the durable facts rather than in-memory
state. It refuses on cancellation, deletion, terminal stage, lost lease, wrong
worker, superseded revision and exhausted budget — in that order.

## 4. Layer B integration status

**Reused, not duplicated.**

- **Roles:** `repairRoleFor` returns one of Layer B's five roles
  (`planner`/`architect`/`coder`/`reviewer`/`tester`). No new role vocabulary. The
  frontend/backend split stays a *surface* decision in `coder-routing.ts`.
- **Ownership:** `hasOverlappingOwnership` and `groupRepairTasks` mirror
  `file-ownership.ts`'s conservative rule — uncertain overlap resolves to
  sequential.
- **Task contracts:** a `RepairTask` carries the same fields Layer B's `AgentTask`
  needs (id, parent run, role, owned paths, acceptance criteria, dependencies).
- **Not done:** no quality or repair task type was added to `task-graph.ts`. That
  file is under concurrent modification. **BLOCKED** — see §32.

## 5. Layer C integration status

**Reused for facts; not re-derived.**

| Layer C capability | Used by |
|---|---|
| `buildProjectInventory` | `runSourceContractCheck`, `runDependencyCheck` |
| `buildDependencyGraph` | `runDependencyCheck` |
| `exclusionReasonFor` | `runSecurityCheck` — secret files skipped by name |
| `findCycles` | dependency check limitations |
| `planIncrementalUpdate` (via `pathsToInvalidate`) | repair → memory invalidation seam |

**Still unwired, unchanged from the Layer C report:** `buildProjectContext` and
`persistProjectMemory` have **zero call sites** outside `src/lib/intelligence/`.
Confirmed this session by grep. Both remain **BLOCKED** on `run-agent.ts`/`api.ts`.

## 6. Existing verification capabilities preserved

No modification to any of:

`src/lib/sandbox/*` (all 12 files), `src/lib/verification/static.ts`,
`supabase/migrations/17_verification_sandbox.sql`,
`19_runtime_verification.sql`, `20_fullstack_hosting.sql`,
`src/lib/ai/agent.ts`, `generation-coder.ts`, `agent-models.ts`, `provider.ts`,
`run-agent.ts`, `api.ts`, `mavly/store.ts`, `generation/state-machine.ts`,
`generation/worker.ts`, `generation/recovery-*.ts`, `intelligence/*`,
`images/*`, `credits/*`.

**No second generation engine. No second orchestrator. No second retry system.
No second memory system. No billing change.**

## 7. Missing capabilities identified

| # | Gap | Severity | Status now |
|---|---|---|---|
| 1 | No evidence contract / revision binding | **Critical** | **IMPLEMENTED** |
| 2 | A model recommendation could become a pass | **Critical** | **IMPLEMENTED** (`validateCheckResult`) |
| 3 | No adaptive profile selection | High | **IMPLEMENTED** |
| 4 | No quality state distinct from run state | **Critical** | **IMPLEMENTED** |
| 5 | No undeclared-package dependency check | High | **IMPLEMENTED** |
| 6 | No source-level secret scan | **Critical** | **IMPLEMENTED** |
| 7 | No structured repair plan | High | **IMPLEMENTED** |
| 8 | No quality report | High | **IMPLEMENTED** (data model + renderer) |
| 9 | Type/structure checks | High | **NOT IMPLEMENTED** — §32 |
| 10 | API / responsive / visual / accessibility | Medium | **NOT IMPLEMENTED** — §32 |
| 11 | `authorizeTransition` wiring | High | **BLOCKED** |
| 12 | Layer C call sites | High | **BLOCKED** |
| 13 | Repair via `generateApp` rather than `chatCompletion` | High | **BLOCKED** — §22 |

## 8. Quality lifecycle and state model

```plantuml
@startuml
skinparam defaultTextAlignment left
start

:generation completed\nfiles written to project_files;
note right
  ⚠️ THIS IS NOT QUALITY.
  A written file is a claim,
  not a fact.
end note

:quality cycle created;
:profile selected\n(minimal | standard | comprehensive);

partition "deterministic checks (always)" {
  :source contract;
  :dependency;
  :security;
}

partition "sandbox checks (if capable)" {
  :build;
  :runtime startup;
  :api;
  :responsive / visual / accessibility;
}

:aggregate;

if (cancelled?) then (yes)
  :cancelled;
  stop
endif
if (revision moved?) then (yes)
  :not_verified (stale);
  stop
endif
if (critical failure?) then (yes)
  :failed;
  :repair plan;
  if (repairable?) then (yes)
    :repair_running → reverifying;
    stop
  else (no)
    :blocked / human required;
    stop
  endif
endif
if (mandatory check unsupported?) then (yes)
  :blocked;
  stop
endif
if (any check inconclusive?) then (yes)
  :not_verified;
  stop
endif
if (all passed with limitations?) then (yes)
  :verified_with_warnings;
  stop
endif
:verified;
stop
@enduml
```

**The state vocabulary, and what each one claims:**

| State | Claims | Does not claim |
|---|---|---|
| `verified` | every applicable check ran and passed, no limitations | that the app is secure or bug-free |
| `verified_with_warnings` | passed, with recorded limitations | that the limitations are harmless |
| `not_verified` | we do not know | nothing — this is the honest gap |
| `blocked` | a mandatory check could not run | that the code is bad |
| `failed` | at least one check failed | that the failure is fatal |
| `cancelled` | the run was cancelled | — |

## 9. Adaptive quality profiles

```plantuml
@startuml
skinparam defaultTextAlignment left
start
:complexity from Planner / Layer B;
:initial generation?;
:high-risk change?;
:changed file count;
:reviewer escalation (raise only);

:level = max(all signals);
note right
  ⚠️ ESCALATION ONLY.
  Nothing here can lower
  a Reviewer's escalation.
end note

:profile checks ∪ MANDATORY_CHECKS;
note right
  ⚠️ security + source_contract
  are in EVERY profile.
  No caller can shop them away.
end note

:intersect with capabilities;
if (capability present?) then (yes)
  :planned;
else (no)
  :NOT_SUPPORTED\n(with the missing capability named);
endif
stop
@enduml
```

| Level | Checks |
|---|---|
| minimal | source_contract, dependency, security |
| standard | + type_structure, build, runtime_startup, api_integration |
| comprehensive | + responsive, visual, accessibility |

**Escalation rules:** unknown complexity defaults to `standard`, not `minimal`. A
first generation is at least `standard`. A high-risk change or ≥20 changed files
escalates to `comprehensive`. The Reviewer may escalate; nothing may de-escalate.

## 10. Source contract validation

`runSourceContractCheck` in `src/lib/quality/checks-source.ts`.

| Check | Severity | Why |
|---|---|---|
| Required path missing | critical | the app cannot start |
| Required path **empty** | critical | a zero-byte `page.tsx` satisfies "exists" and renders nothing |
| `package.json` unparseable | high | nothing installs |
| Unauthorized write | high | a generation-contract breach |
| Expected path missing | medium | a feature may be absent |

**Every result carries the two limitations that matter:** "no file was executed,
compiled or rendered" and "a present file is not proof that its behaviour is
correct". A `PASSED` here means the skeleton is sound.

## 11. Dependency validation

`runDependencyCheck`, reusing Layer C's graph.

**The distinction the check is built around:**

| Edge confidence | Meaning | Verdict |
|---|---|---|
| `high` / `medium` | resolved | fine |
| `low` | internal specifier resolved to nothing | **FAILED** |
| `external` | bare package specifier | checked against the manifest |

**An unresolved internal import is never reported as external.** Layer C already
made that distinction; re-deriving it here would give two answers to "is this
import broken?" and the wrong one would win whichever ran second. There is a test
asserting `confidence === "low"` and `!== "external"`.

**A file with `import(variable)` makes the result `UNKNOWN`, not `PASSED`.** The
analysis is genuinely incomplete and saying so is the point.

## 12. Type and structural validation

**NOT IMPLEMENTED.** No `tsc` invocation exists anywhere in `src/lib/`, and adding
one would require executing it to know whether it works. `AGENTS.md:29-35`
prohibits that. Building a typecheck adapter I cannot run, and then reporting it
as implemented, is precisely the failure mode this layer exists to prevent.

The contract supports it (`type_structure` is a `CheckType`, gated on
`sandboxReady`), and `deriveCapabilities` will report it unsupported until a real
adapter exists. **The honest state is: the slot is defined, the adapter is absent.**

## 13. Build verification

**PRESERVED.** `sandbox/verification.ts` already does this properly: E2B sandbox,
`BUILD_EXIT_MARKER`, `BUILD_LOG_MARKER`, `sanitizeDiagnostics`, bounded timeouts
(`VERIFICATION_BUILD_TIMEOUT_MS = 8 min`), network allowlist
(`VERIFICATION_ALLOWED_HOSTS`). Layer D consumes its result as a
`QualityCheckResult` and adds nothing to the execution path.

## 14. Runtime verification

**PRESERVED.** Stages `runtime_starting` → `health_checking`, with
`parseHealthOutput`, `isHealthyHttpStatus`, `RUNTIME_PID_MARKER`, crash-loop
detection via `RUNTIME_EXIT_MARKER`, and `classifyRuntimeStartFailure`.

**The distinction the brief asks for already exists:** a successful process spawn
is not a healthy application — the health check is a separate stage with its own
error class (`runtime_started_but_unhealthy` is not `runtime_start_failed`).

## 15. API and integration verification

**NOT IMPLEMENTED.** No route probing exists. `deriveCapabilities` detects an API
surface from route files, and `api_integration` is gated on it, but there is no
adapter that makes a request. Building one requires executing it, which is
prohibited. **The slot is defined; the adapter is absent.**

## 16. Responsive verification

**NOT IMPLEMENTED.** grep for `responsive`/`viewport` across `src/lib/` returns
zero. Gated on `browserAutomation`, which no caller currently sets true.

## 17. Visual screenshot inspection

**NOT IMPLEMENTED.** grep for `screenshot` across `src/lib/` returns zero. Gated on
`screenshots` independently of `browserAutomation`, so a project with browser
automation but no capture capability reports visual as `NOT_SUPPORTED` rather than
silently skipping it.

## 18. Accessibility checks

**NOT IMPLEMENTED.** grep for `a11y`/`axe`/`aria`/`contrast` across `src/lib/`
returns zero.

## 19. Security and secret-exposure checks

`runSecurityCheck` in `src/lib/quality/checks-security.ts`. **14 rules.**

| Rule | Severity | Applies to |
|---|---|---|
| `openai_key`, `anthropic_key`, `aws_access_key`, `github_token`, `private_key_block` | critical | all files |
| `supabase_service_role` | critical | client paths only |
| `hardcoded_password`, `hardcoded_bearer` | high | all files |
| `client_secret_env` | high | client paths only |
| `eval_usage` | high | all files |
| `sql_string_concat` | high | all files |
| `new_function`, `dangerous_inner_html` | medium | all files |
| `http_url_literal` | low | all files |

**The rule that matters most: the report never contains the secret.**

Every finding records the file, the line number and the rule. It records **no
value, no line text, and no prefix**. A test asserts the literal secret appears
nowhere in the serialised result — not even `sk-abc`. `valueWithheld: true` is
surfaced so a reader knows the report is deliberately incomplete rather than
empty.

**Secret-bearing files are skipped by name, not scanned.** A `.env` file is
excluded before its content is read, reusing Layer C's `exclusionReasonFor`.
Scanning it would put the secret in the scanner's memory and one bug away from the
report.

**`process.env.NEXT_PUBLIC_*` is not flagged**, but `process.env.STRIPE_SECRET_KEY`
in client code is — the negative lookahead is the whole rule.

**Every result states the scope:** "source-level scan only", "not a penetration
test", "authorization logic was not exercised".

**A critical credential finding is never auto-repaired.** `requiresHumanSecurityReview`
returns true, `repairabilityOf` returns `human_required`, and the repair plan
refuses it with the reason `critical_credential_exposure_cannot_be_undone_by_editing_source`.
Deleting a line does not revoke a key.

## 20. Evidence model and provenance

Every `QualityCheckResult` answers: what ran, on which revision, with what
evidence, and what it did not establish.

| Field | Purpose |
|---|---|
| `projectRevision` | the exact source state checked |
| `verificationMethod` | the evidence kind |
| `evidence[]` | each with its own `projectRevision` |
| `tool` | what produced it (`e2b`, `static-parser`) |
| `commandReference` | never a raw command with interpolated secrets |
| `exitCode` | null unless a command actually ran |
| `limitations[]` | what this check did **not** establish |

**The seven evidence kinds, and which ones can support a pass:**

| Kind | Can support `PASSED` |
|---|---|
| `command_execution` | yes |
| `browser_inspection` | yes |
| `screenshot` | yes |
| `api_response` | yes |
| `static_source_inspection` | yes (with stated limitations) |
| `parsed_project_metadata` | yes |
| **`model_recommendation`** | **never** |

## 21. Quality scoring policy

**No score is implemented, and that is a deliberate decision.**

A number invites arithmetic. "8 of 10 checks passed" is 80%, and 80% reads as
"mostly fine" even when the two failures are a leaked key and a missing entry
point. The brief permits a weighted score under five conditions, the first being
documented weighting — and any weighting that lets a high score survive a critical
failure is a lie with a decimal point.

The report shows counts per state, the findings, and the limitations. No
percentage. `containsForbiddenClaim` rejects "100% bug-free", "fully secure",
"production-ready" and "guaranteed" anywhere in a rendered report.

## 22. Self-repair architecture

```plantuml
@startuml
skinparam defaultTextAlignment left
participant "Quality cycle" as QC
participant "Repair planner\n(Layer D)" as RP
participant "Layer B\nownership" as LB
participant "generateApp\n(existing engine)" as GA
participant "project_files\n(authorized writer)" as PF
participant "Re-verification" as RV

QC -> RP : failed checks + evidence + revision
RP -> RP : repairabilityOf\ncode_defect | environment | human_required
RP -> RP : repairRoleFor (Layer B roles)
RP -> RP : intersect ownedPaths\nwith authorizedPaths
RP -> LB : groups (sequential if overlap)
LB -> GA : repair task
GA -> PF : write (only authorized path)
PF -> RV : new revision
RV -> QC : re-run required checks
RV --> RP : still failing → fingerprint → refuse repeat

note over RP
  ⚠️ Layer D NEVER writes source.
  It plans, bounds and assigns.
end note

note over GA
  ⚠️ KNOWN GAP: the existing
  sandbox/repair.ts path calls
  chatCompletion directly, not
  generateApp. Layer D does not
  call it. See §32.
end note
@enduml
```

**Three repairability classes, and conflating them is how a repair loop burns
money and changes nothing:**

| Class | Meaning | Action |
|---|---|---|
| `code_defect` | a model editing source can plausibly fix it | plan a repair |
| `environment` | sandbox down, install failed, check could not run | **refuse** — editing source cannot fix it |
| `human_required` | leaked credential | **refuse** — the key is compromised |

**Unrecognised failures default to `environment`.** Refusing to spend a model call
on a problem we do not understand is the cheaper and more honest error.

## 23. Repair selection and execution algorithm

1. Filter to `FAILED` results.
2. Sort by severity, then check type — a critical source-contract failure is
   repaired before a low-severity URL warning, because the second is wasted work
   if the app does not start.
3. `repairabilityOf` → refuse `environment` and `human_required`.
4. Fingerprint check → refuse a defect already attempted.
5. Intersect `affectedFiles` with `authorizedPaths` → refuse if empty. **A repair
   with no safe scope is refused, never given the whole project.**
6. Assign role, acceptance criteria, required re-checks.
7. Group by ownership: overlapping → sequential.

## 24. File ownership and safe repair

- `ownedPaths` is always a subset of `authorizedPaths`.
- A repair naming no authorized file is refused (`no_owned_paths_within_authorized_scope`).
- `hasOverlappingOwnership` detects two tasks sharing a file.
- `groupRepairTasks` is greedy and conservative: uncertain overlap resolves to
  sequential, never parallel — matching Layer B's `file-ownership.ts` rule.
- **No direct `project_files` write exists anywhere in Layer D.** The module has
  no database client and no file writer.

## 25. Re-verification and stale-result handling

**A repair is not a success. Re-verification is.**

- `requiredChecksFor` always includes the failed check, `source_contract` and
  `security`. A dependency or source-contract fix also forces `build`, because a
  dependency fix can change the build.
- Every result is bound to `projectRevision`. `aggregateQuality` rejects a result
  whose revision does not match, and reports `rejectedResults`.
- If `currentRevision` differs from the checked revision, the state is
  `not_verified` with `stale: true` — regardless of what the checks found.
- `planResume` reuses a result only when it passed validation, describes the same
  revision, and is `PASSED` or `FAILED`. A `NOT_RUN` is not reusable evidence.

## 26. Repair limits and loop prevention

| Limit | Value | Source |
|---|---|---|
| Repair rounds per cycle | 2 | `MAX_REPAIR_ROUNDS` (matches `VERIFICATION_HARD_MAX_REPAIRS`) |
| Attempts per defect | 2 | `MAX_ATTEMPTS_PER_DEFECT` |
| Defects per cycle | 8 | `MAX_DEFECTS_PER_CYCLE` |
| Sandbox verification attempts | 2 | `VERIFICATION_MAX_ATTEMPTS` (existing) |

**The duplicate-failure fingerprint** is `checkType|severity|sorted affected paths`.
A repair producing the same failure twice is not converging, and the second
attempt is refused with `duplicate_failure_already_attempted`.

**The budget comes from the durable record, not memory.** `repairBudget` reads
`repairAttempts`/`maxRepairs` from the durable facts, so a worker restart does not
get a fresh budget. That is how a two-repair ceiling becomes an infinite loop
across restarts.

**When limits are exhausted:** the defect stays visible, evidence is preserved,
the state is `failed` or `blocked`, and `requiresHuman` explains what a person must
do. **No path marks a run successful after exhausting repairs.**

## 27. Persistence and migration status

**No migration was created. None is required.**

| Logical entity | Existing support | Verdict |
|---|---|---|
| Verification attempt | migration 19 `project_verifications` | **SUFFICIENT** |
| Repair attempt | migration 19 `project_verification_repairs` (attempt 1–2, status, hashes, model, tokens, cost) | **SUFFICIENT** |
| Evidence reference | snapshot id + `source_hash` + verification id | **SUFFICIENT** |
| Quality-check result | **no table** | see below |
| Quality-report snapshot | **no table** | see below |

**The honest gap:** there is no table for individual check results. Migration 19
stores the verification *stage* and the *repair* rows, not a per-check row.

**Why no migration was written anyway:** a check-result table would be a fifth
record of the same run, and the brief explicitly says these are "logical concepts,
NOT an instruction to create all these tables". The results are fully derivable
from the snapshot + the deterministic checks, they are cheap to recompute (zero
model calls), and adding a table before anything writes to it would be schema with
no consumer.

**If a table is later needed**, the shape is already decided by the contracts:
`(project_id, run_id, verification_id, check_type, status, severity, project_revision,
evidence jsonb, created_at)` with owner RLS and a `(project_id, project_revision)`
index. That is a forward-only, additive migration — and it must not be applied by
an agent.

**Migrations 19, 90, 91, 92, 93: applied status NOT VERIFIED.** No database
connection was made.

## 28. Sandbox security

**PRESERVED. Layer D adds no execution path.**

- Generated code runs only in E2B, through `sandbox/verification.ts`.
- `VERIFICATION_ALLOWED_HOSTS` network allowlist is untouched.
- `sanitizeDiagnostics` redacts before storage.
- `isSecretPath` excludes secrets from the uploaded bundle.
- Timeouts: install 5 min, build 8 min, runtime 4 min, health 60 s, session 22 min.
- `MAX_ACTIVE_PER_PROJECT = 1`, `MAX_ACTIVE_PER_USER = 2`, `MAX_ACTIVE_GLOBAL = 8`.
- **Layer D executes nothing.** `runQualityCycle` is synchronous, takes no sandbox
  handle, and receives sandbox results as arguments. A quality cycle cannot start a
  sandbox by accident — there is no code path that could.

## 29. Cost and performance controls

| Requirement | Mechanism |
|---|---|
| Deterministic before paid | **zero model calls in the entire layer** |
| Only applicable checks | capability intersection in `selectProfile` |
| Reuse unchanged results | `planResume` |
| Re-run only invalidated checks | `requiredChecksFor` |
| No repeated whole-project scans | inventory built once per cycle, shared by both checks |
| Bound repair rounds | `MAX_REPAIR_ROUNDS = 2` |
| No unbounded retries | fingerprint refusal + durable budget |
| No credit/billing change | none touched |

**A minimal cycle costs three deterministic passes over the file set and no
provider call.** The expensive checks are the ones gated behind capabilities that
are currently all false.

## 30. User-facing quality report

`buildQualityReport` in `src/lib/quality/aggregate.ts`.

Structure: headline, per-check rows (including `NOT_SUPPORTED` and
`NOT_IN_PROFILE`), repairs, remaining risks, evidence with the verified revision.

**Language rules are enforced in code, not in the UI:**

| Allowed | Condition |
|---|---|
| "Build passed." | a build actually ran and exited zero |
| "Application started successfully in the isolated preview." | a runtime check passed |
| "Not available in this environment (buildTooling)." | capability absent |
| "Not part of the quality profile selected for this change." | outside the profile |

| Never allowed | Why |
|---|---|
| "100% bug-free" | no check establishes it |
| "Fully secure" | a source scan is not a penetration test |
| "Production-ready" | no defined standard supports it |

`containsForbiddenClaim` rejects all four anywhere in a rendered report, and there
is a test for it.

**A critical credential finding produces:** "a credential may be exposed. Rotate
it; editing the file is not enough." — because that is the true remediation.

## 31. Tests added and verification status

**6 files, 259 assertions.**

### `tests/quality-contracts.test.ts` (37)
A model recommendation can never be `PASSED`; `model_recommendation` is not
verifying evidence; a pass without verifying evidence is refused; a pass without a
revision is refused; evidence from another revision invalidates the pass; an
unexecuted check cannot report a duration or an exit code; a not-run check with no
execution claims is valid; a failure without details is refused; inconclusive
covers every non-verdict state; only verified states claim the code is good;
terminal states stop work; unknown schema version and missing check id are refused.

### `tests/quality-profile.test.ts` (34)
Simple→minimal, moderate→standard, complex→comprehensive; **unknown complexity
defaults up to standard, not down**; a first generation is at least standard; a
high-risk change escalates; a wide change escalates; a reviewer can escalate; **a
reviewer cannot de-escalate**; security and source_contract are mandatory at every
level; minimal still plans them; **a project with no build tooling reports build as
unsupported, not passed**; browser checks unsupported without automation;
screenshots gate visual independently; deterministic checks need no capability; no
mandatory check is blocked when capabilities are absent; checks outside the profile
are recorded; every planned check carries a reason.

### `tests/quality-checks.test.ts` (59)
A complete project passes; a missing required file fails critically; **an empty
required file fails even though it exists**; an unparseable manifest fails; a
missing manifest fails; an unauthorized write is high severity; a missing expected
path is medium; a pass states what it did not establish; the result carries the
revision. Resolved imports pass; a broken internal import fails; **an unresolved
internal import is never reported as external**; an undeclared package is medium; a
declared package passes; **an unresolvable dynamic import makes the result
UNKNOWN**; an import inside a string literal does not create an edge. Clean source
passes the security scan; a committed key is critical; **the report never contains
the secret value — not even a prefix**; a finding records the line but not the
line text; a private key block is critical; a service-role key in client code is
critical; the same key on the server is not flagged by the client rule; **a
secret-bearing file is skipped by name, not scanned**; eval is high; `NEXT_PUBLIC_`
is not flagged; a server secret in client code is flagged; a pass states it is not
a penetration test; a critical credential finding requires human review; a
low-severity finding does not.

### `tests/quality-aggregate.test.ts` (37)
All passed → `verified`; **a pass with limitations → `verified_with_warnings`, not
`verified`**; **a critical failure fails the project regardless of how many checks
passed**; **a check that did not run → `not_verified`, never passed**; a blocked
check → `not_verified`; no results → `not_started`; a result from another revision
is rejected; **a project that changed after verification is `not_verified`**; a
matching revision is not stale; an invalid result is excluded rather than counted;
cancellation wins over passing results; repair/reverification in flight report
correctly; a mandatory check that cannot run blocks verification; counts separate
every non-passing state; the report never claims production readiness; forbidden
claims are detected; an unsupported check is shown as unsupported; a check outside
the profile is labelled; `not_verified` adds an explicit risk line; **a critical
credential finding tells the user to rotate, not just edit**; the report names the
verified revision.

### `tests/quality-repair.test.ts` (61)
A dependency defect is model-repairable; **a build failure is not**; **a critical
credential exposure requires a human**; a non-failure is not repairable. A
source-contract defect goes to the architect; a layout defect to the coder; a
security defect to the architect; **no repair role is invented outside Layer B's
vocabulary**. A failed check produces a structured task with acceptance criteria
and evidence; a task only owns authorized files; a defect with no authorized file
is refused; a critical security failure is refused and flagged for a human; a
duplicate failure is refused; the budget stops further rounds; repairs are ordered
by severity; **a dependency fix must re-run the build**; overlapping ownership is
detected and forced sequential; disjoint ownership is parallel-safe. A valid write
is admitted; **a cancelled run refuses a late result**; a deleted project refuses;
a worker without the lease cannot write; a result for a superseded revision is
refused; a terminal verification refuses further writes. Resume reuses valid
results; does not reuse another revision's result; **does not treat `NOT_RUN` as
reusable evidence**. **A failed quality check does not fail the run**; only
cancellation does; a verified run is terminal and not failed; an in-progress state
is not terminal; the budget comes from the durable record; an exhausted budget
refuses further repair.

### `tests/quality-cycle.test.ts` (31)
Build tooling derived from the manifest script; unavailable without a sandbox even
when the script exists; a project with no build script cannot be built; **an
unparseable manifest supports nothing and does not throw**; API surface detected
from route files. **A healthy project with no sandbox is `not_verified`, not
`verified`**; the deterministic checks always run; a missing entry point fails the
cycle; a leaked key fails critically; **a leaked key is never handed to an
automatic repair**; a broken import produces a repair task; deferred checks are
reported rather than dropped; a supplied sandbox result is included; a sandbox
result from another revision is rejected; a cancelled run reports cancelled; **the
cycle never starts a sandbox**; memory is refreshed only for a verified revision;
a repair plan names the paths to invalidate; the cycle produces a Layer C inventory
and graph.

### Execution status

**Executed: NONE.** `AGENTS.md:29-35` prohibits agents from running `npm test`,
`tsc`, lint, build, dev server or browser automation. Every test above is
**TESTS ADDED, NOT RUN**.

A syntax-only parse (`ts.transpileModule`) confirmed all eight modules and six test
files have no syntax errors. **That is not a typecheck and is not reported as one.**

## 32. Remaining gaps and blockers

1. **`authorizeTransition` is still unwired.** Confirmed this session: zero callers
   outside `state-machine.ts`. **BLOCKED** on `run-agent.ts`/`api.ts`.
2. **Layer C call sites still absent.** `buildProjectContext` and
   `persistProjectMemory` have zero callers outside `src/lib/intelligence/`.
   **BLOCKED** on the same files.
3. **`runQualityCycle` has no call site.** It is pure and tested; wiring it into
   `run-agent.ts` would collide with 397 lines of concurrent change. **NOT
   IMPLEMENTED — deliberate.**
4. **The existing repair path bypasses `generateApp`.** `sandbox/repair.ts`
   `generateRepair` calls `chatCompletion` directly. It writes through immutable
   snapshots, so `project_files` single-writer is intact, but it is a second
   provider path. Layer D does not call it and does not extend it. **BLOCKED** —
   re-pointing it at `generateApp` is a change to a shared, concurrently-modified
   file, and it is the previous layer's architecture, not this one's.
5. **Type/structure, API, responsive, visual and accessibility adapters do not
   exist.** They are contract slots gated on capabilities that are currently
   false. Building them without executing them would produce exactly the
   unverified capability this layer forbids. **NOT IMPLEMENTED — deliberate.**
6. **No check-result table.** Derivable, cheap to recompute, no consumer yet.
   **NOT IMPLEMENTED — deliberate.** §27 has the shape if it is needed.
7. **No live project has been through a quality cycle.** No real 400-file project,
   no real build result, no real repair. **NOT VERIFIED.**
8. **Migrations 19, 90, 91, 92, 93 applied status unknown.** **NOT VERIFIED.**

## 33. Exact changed files

**Added — application (8 files, all pure)**

| File | Bytes | Purpose |
|---|---|---|
| `src/lib/quality/contracts.ts` | 16,008 | Evidence model, statuses, the validation gate |
| `src/lib/quality/profile.ts` | 12,041 | Adaptive profile selection, capability gating |
| `src/lib/quality/checks-source.ts` | 13,743 | Source contract + dependency checks |
| `src/lib/quality/checks-security.ts` | 13,848 | 14-rule secret and pattern scan |
| `src/lib/quality/repair-plan.ts` | 17,062 | Repairability, roles, ownership, bounds |
| `src/lib/quality/aggregate.ts` | 17,751 | State decision, counts, report renderer |
| `src/lib/quality/durability.ts` | 12,004 | Layer A seam: write admission, resume, budget |
| `src/lib/quality/cycle.ts` | 13,595 | Orchestration, capability derivation, Layer C seam |

**Modified — application (1 file)**

- `src/lib/observability/events.ts` — 15 quality event names, a
  `QualityEventFields` interface, `emitQualityEvent`, and 5 new closed-vocabulary
  fields in the sanitizer (`profile`, `checkType`, `checkStatus`, `qualityState`,
  `projectRevision`).

**Added — tests (6 files, 259 assertions)**

`tests/quality-contracts.test.ts`, `tests/quality-profile.test.ts`,
`tests/quality-checks.test.ts`, `tests/quality-aggregate.test.ts`,
`tests/quality-repair.test.ts`, `tests/quality-cycle.test.ts`.

**Added — documentation**

`docs/roadmap/MAVLY_QUALITY_SELF_REPAIR_ENGINE_REPORT.md` (this file).

**Concurrent agent work preserved, not touched:** `src/lib/ai/agent.ts`,
`agent-models.ts`, `generation-coder.ts`, `generation/state-machine.ts`,
`generation/worker.ts`, `intelligence/coder-evidence.ts`, `coder-routing.ts`,
`model-router.ts`, `orchestrator.ts`, `mavly/provider-usage.ts`, `run-agent.ts`,
`mavly/store.ts`, `credits/generation-cost-evidence.ts`, four modified test files.

## 34. Deployment prerequisites

1. `npx tsc --noEmit` and `npm run lint` (human-run).
2. `npm test` — all six new files are provider-free, database-free and
   deterministic; they should pass with no environment.
3. Confirm no new table was created:
   `grep -rn "create table" src/lib/quality/` should return nothing.
4. Migration 19 must be applied before relying on any sandbox verification.
5. Migration 91 must be applied before relying on Layer C persistence.

**Manual staging verification for this work:**

1. Run a cycle on a healthy project with no sandbox: expect
   `state: "not_verified"` and `counts.passed: 3`.
2. Add `const k = "sk-..."` to a file: expect `failed`, severity `critical`, and
   **the key absent from every serialized output**.
3. Add `.env.local` with a key: expect it in `excludedPaths` and **not** in
   `findings`.
4. Break an import: expect `failed` and one repair task with `checkType: "dependency"`.
5. Pass `currentRevision` different from `projectRevision`: expect `not_verified`
   with `stale: true`.
6. Run a cycle with `cancelled: true`: expect `cancelled` even with passing checks.
7. Run the same failing check twice with the same fingerprint: expect
   `duplicate_failure_already_attempted`.

## 35. Implementation status table

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1 | Generation and quality are separate states | **IMPLEMENTED** | `qualityStateToRunOutcome`; `shouldFailRun` |
| 2 | Applicable checks selected adaptively | **IMPLEMENTED** | `selectProfile`, capability intersection |
| 3 | Every result has structured evidence and provenance | **IMPLEMENTED** | `QualityCheckResult`, `validateCheckResult` |
| 4 | Unsupported/unexecuted checks never appear as passed | **IMPLEMENTED** | `isInconclusive`; `NOT_SUPPORTED`/`NOT_RUN`/`BLOCKED` |
| 5 | Results tied to the exact project revision | **IMPLEMENTED** | `projectRevision`; revision-mismatch rejection |
| 6 | Stale results invalidated after changes | **IMPLEMENTED** | `stale` flag; `planResume` |
| 7 | Failures produce evidence-backed repair plans | **IMPLEMENTED** | `buildRepairPlan` |
| 8 | Repairs use Layer B orchestration | **PARTIALLY IMPLEMENTED** | roles + ownership reused; no task type in `task-graph.ts` (BLOCKED) |
| 9 | Repairs use `generateApp` | **BLOCKED** | existing path calls `chatCompletion`; Layer D does not call it |
| 10 | `project_files` writable only via the authorized path | **PRESERVED** | Layer D has no writer |
| 11 | File ownership prevents overlapping writes | **IMPLEMENTED** | `hasOverlappingOwnership`, `groupRepairTasks` |
| 12 | Repairs bounded, cannot loop | **IMPLEMENTED** | rounds, attempts, fingerprint, durable budget |
| 13 | Every repair followed by re-verification | **IMPLEMENTED** | `requiredChecksFor` |
| 14 | Agent success cannot substitute for evidence | **IMPLEMENTED** | `model_recommendation_cannot_pass` |
| 15 | Layer A durability reused | **PRESERVED** + `mayRecordResult` | no new lease/retry/queue |
| 16 | Layer C intelligence and freshness reused | **PARTIALLY IMPLEMENTED** | inventory + graph reused; call sites BLOCKED |
| 17 | Security and sandbox boundaries preserved | **PRESERVED** | no execution path added |
| 18 | Users get a clear, honest report | **IMPLEMENTED** | `buildQualityReport`, `containsForbiddenClaim` |
| 19 | Regression tests added | **TESTS ADDED, NOT RUN** | 6 files, 259 assertions |
| 20 | Report distinguishes implementation from verification | **DONE** | this document |
| 21 | Type/structure checks | **NOT IMPLEMENTED** | no `tsc` adapter; deliberate |
| 22 | API / responsive / visual / accessibility | **NOT IMPLEMENTED** | no adapters; deliberate |
| 23 | Quality cycle wired into the request path | **NOT IMPLEMENTED** | blocked on `run-agent.ts` |
| 24 | `authorizeTransition` wired | **BLOCKED** | zero callers outside `state-machine.ts` |

**No row is marked complete merely because documentation was written. No row is
marked `VERIFIED BY EXECUTED TEST`, because no test was executed.**

---

## Final verdict

**PARTIALLY IMPLEMENTED — DEVELOPER VALIDATION PENDING**

The audit's useful finding: **Mavly could already run a build in a sandbox and
repair a failure. What it could not do was say honestly what any of it meant.**

There was no way to distinguish a passing build from a model's opinion, no way to
record that a check did not run, and no state that meant "we don't know". A
written file could become a green check by omission.

Eight pure modules close that. The load-bearing one is `validateCheckResult`: a
model recommendation can never be `PASSED`, a pass needs verifying evidence and a
revision, and an unexecuted check cannot claim a duration or an exit code. Every
consumer runs it.

The second is the aggregate's decision order. Cancellation first, staleness second,
critical failure third, mandatory-blocking fourth, inconclusive fifth. Each step
can only make the outcome more cautious. `not_verified` is a real state, not a soft
failure, and it is the correct answer when the sandbox is down.

**No score.** A percentage invites "80% is mostly fine" when the two failures are a
leaked key and a missing entry point.

Three things are honestly unfinished, and all three are the same kind of decision:
`runQualityCycle` has no call site, the type/API/browser adapters do not exist, and
the existing repair path bypasses `generateApp`. The first two are blocked on
`run-agent.ts` and on the prohibition against building what I cannot execute. The
third is the previous layer's architecture and needs its owner.

Mavly is **not** declared production-ready on the basis of this report. Nothing in
this system establishes that, which is rather the point.
