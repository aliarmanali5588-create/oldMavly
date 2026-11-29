# Mavly — Layer C: Project Intelligence and Long-Term Engineering Memory

**Date:** 2026-11-30
**Branch:** `main` at `f6bd240` (dirty working tree — see §24)
**Verdict:** **PARTIALLY IMPLEMENTED — DEVELOPER VALIDATION PENDING**

> Static source inspection only. No test, typecheck, lint, build, migration, SQL,
> provider call or live run was executed, because `AGENTS.md:29-35` prohibits
> automated verification by agents. Every "verified" below says what it actually
> is.

---

## 1. Executive summary

The audit found the same shape as Layers A and B, but with a different split.

**Migration 91 is not the gap. It is the answer.** It already ships four tables
with exactly the right shape for project memory:

| Table | What it already provides |
|---|---|
| `engineering_context_documents` | `document_type`, `content` (≤12k), `content_hash`, `refs`, `source_revision`, `verification`, `status`, `schema_version` |
| `engineering_context_references` | per-path `source_hash`, `reference_type`, indexed on `(project_id, source_path)` |
| `engineering_decisions` | append-only decisions with `proposed`/`accepted`/`rejected`/`superseded` |
| `engineering_context_updates` | what a run changed and how far it was validated |

**No new migration was created, and none is needed.** `engineering_context_references`
IS the per-file metadata table the brief asks for. Adding a
`project_inventory_files` table would duplicate it and the two would disagree the
first time a file changed mid-run.

**What genuinely did not exist: any structured understanding of a project.**

`context-engine.ts` ranks files by keyword overlap. `context-manifest.ts` selects
and renders stored summaries. Both are retrieval. Neither knows what the project
*is*. A grep across the whole `src/lib/` tree for `dependencyGraph`,
`parseImports`, `designToken`, `schemaSnapshot`, `apiContract` or
`projectInventory` returned **zero files**. There was:

- no file inventory with roles and hashes,
- no import graph,
- no schema parsing,
- no API contract derivation,
- no design-token extraction,
- no freshness model for derived facts.

That is what this work adds: **nine pure modules, 239 assertions, one additive
observability change, zero new tables.**

## 2. Initial audit findings

### 2.1 Already implemented — PRESERVED

| Capability | Location | State |
|---|---|---|
| Four-layer context model | `context-manifest.ts` (`ContextLayer = global\|project\|task\|history`) | **PRESERVED** |
| Context selection + budgets | `selectContextEntries` (layer priority, keyword score, char cap) | **PRESERVED** |
| Subordinate rendering | `renderContextManifest` ("NOT the source of truth") | **PRESERVED** |
| Stale entry exclusion | `entryFreshness`, `markStaleEntries` | **PRESERVED** |
| Cross-project rejection | `selectContextEntries` (`crossProjectRejected`) | **PRESERVED** |
| Per-path hashing | `contentHash`, `currentHashes` | **PRESERVED** |
| Whole-source hashing | `mavly/source-hash.ts` `hashSource` | **PRESERVED** |
| Durable decisions | migration 91 + `context-store.ts` | **PRESERVED** |
| Context assembly | `context-service.ts` `loadEngineeringContext` | **PRESERVED** |
| Generation-path context | `loadGenerationEngineeringContext` (owner re-verified) | **PRESERVED** |
| Review recording | `recordReviewContext` (writes `unverified` deliberately) | **PRESERVED** |
| Route derivation | `project-routes.ts` (App Router rules) | **PRESERVED** |
| Layer B roles + contracts | `agent-roles.ts`, `task-graph.ts` | **PRESERVED** |
| Layer A recovery | `recovery-*.ts`, migration 93 | **PRESERVED** |
| Generation engine | `agent.ts` `generateApp` | **PRESERVED, untouched** |

### 2.2 Missing — the actual gaps

| # | Gap | Evidence |
|---|---|---|
| 1 | No file inventory (roles, hashes, exclusions) | grep: zero matches |
| 2 | No import/dependency graph | grep: zero matches |
| 3 | No schema parsing from migrations | grep: zero matches |
| 4 | No API contract derivation | `project-routes.ts` derives *pages*, not API contracts |
| 5 | No design-token extraction | grep: zero matches |
| 6 | No freshness model for derived artefacts | `entryFreshness` covers stored entries only, not derived analysis |
| 7 | No incremental update planning | no diff-driven invalidation anywhere |
| 8 | No per-agent project context routing | Layer B roles exist; nothing maps project facts to them |

### 2.3 Duplicated — deliberately avoided

- **`engineering_context_references` already is the file-metadata table.** No new one.
- **`engineering_decisions` already is decision memory.** No new one.
- **`engineering_context_updates` already is run history.** No new one.
- **`selectContextEntries` already does retrieval.** Layer C produces entries; it does not rank them.
- **`renderContextManifest` already does rendering.** Layer C does not render a second block.

### 2.4 Conflicting — none found

No module in the repository claims to do project inventory, dependency analysis
or design extraction. There was nothing to reconcile.

### 2.5 Not verifiable

- **Whether migration 91 is applied.** `AGENTS.md` states 86 is not applied and no
  Railway runtime evidence exists; 91 is documented as "NOT applied by an agent".
  No database connection was made. **NOT VERIFIED.**
- **Whether any live project's schema matches its migration files.** Requires a
  live database. **NOT VERIFIED** by design.

## 3. Migration 91 assessment

**Status: sufficient as-is. Reused, not extended.**

| Brief requirement | Migration 91 support | Verdict |
|---|---|---|
| Project inventory version | `source_revision` on documents | **SUFFICIENT** |
| File-level metadata | `engineering_context_references` (`source_path`, `source_hash`, `reference_type`, `stale`) | **SUFFICIENT** |
| Dependency relationships | `document_type='dependency_graph'` + `refs` | **SUFFICIENT** |
| Architecture snapshots | `document_type='architecture_summary'` | **SUFFICIENT** |
| Database schema snapshots | `document_type='schema_snapshot'` | **SUFFICIENT** |
| API contract snapshots | `document_type='api_contracts'` | **SUFFICIENT** |
| Design-system snapshots | `document_type='design_system'` | **SUFFICIENT** |
| Context freshness | `verification` + `status` + per-path hashes | **SUFFICIENT** |
| Provenance | `refs`, `source_revision`, `created_at`, `updated_at` | **SUFFICIENT** |
| Tenant isolation | `user_id` + owner-only RLS + SECURITY DEFINER RPCs | **SUFFICIENT** |

**What 91 cannot do, honestly:** it cannot tell you whether a table exists in a
live database. That is not a schema gap; it is the difference between a file and a
deployment, and no column can close it.

## 4. Existing capabilities preserved

No modification to any of:

`agent.ts`, `generation-coder.ts`, `agent-models.ts`, `provider.ts`,
`openrouter*.ts`, `run-agent.ts`, `api.ts`, `mavly/store.ts`,
`context-manifest.ts`, `context-service.ts`, `context-store.ts`,
`context-engine.ts`, `orchestrator.ts`, `task-assessment.ts`, `agent-roles.ts`,
`model-router.ts`, `coder-routing.ts`, `coder-evidence.ts`, `review-service.ts`,
`findings.ts`, `handoff.ts`, `contracts.ts`, `task-graph.ts`, `file-ownership.ts`,
`contradiction.ts`, `execution-plan.ts`, `recovery-*.ts`, `state-machine.ts`,
`worker.ts`, `images/*`, `credits/*`, `project-routes.ts`,
`supabase/migrations/16,31,33,63,70,90,91,92,93`.

**No second memory system. No second context table. No second generation engine.
No second retrieval path. No billing change.**

## 5. Missing capabilities identified

| # | Gap | Severity | Status now |
|---|---|---|---|
| 1 | File inventory | Critical | **IMPLEMENTED** |
| 2 | Dependency graph | High | **IMPLEMENTED** |
| 3 | Schema intelligence | High | **IMPLEMENTED** |
| 4 | API contract intelligence | High | **IMPLEMENTED** |
| 5 | Design-system intelligence | Medium | **IMPLEMENTED** |
| 6 | Freshness model for derived facts | **Critical** | **IMPLEMENTED** |
| 7 | Incremental update planning | High | **IMPLEMENTED** |
| 8 | Per-agent project context | High | **IMPLEMENTED** |
| 9 | Live schema verification | — | **BLOCKED** (no DB access, by policy) |
| 10 | Wiring into the live request path | Medium | **NOT IMPLEMENTED** — see §23 |

## 6. Four-layer context architecture

```plantuml
@startuml
skinparam packageStyle rectangle
skinparam componentStyle rectangle

package "LAYER 1 — GLOBAL (code-authored)" {
  [GLOBAL_CONTEXT_ENTRY\ncontext-manifest.ts] as L1
  note bottom of L1
    Versioned with the build.
    Project files can NEVER
    override it. Rendered first
    and marked non-negotiable.
  end note
}

package "LAYER 2 — PROJECT (migration 91 + Layer C)" {
  [engineering_context_documents] as L2D
  [engineering_context_references\nper-path hashes] as L2R
  [Layer C derived facts\ninventory · graph · schema\napi · design] as L2C
}

package "LAYER 3 — TASK (Layer B)" {
  [AgentTask v1\ntask-graph.ts] as L3
  [entriesForPaths\naffected files] as L3P
}

package "LAYER 4 — HISTORY (migration 91)" {
  [engineering_decisions] as L4D
  [engineering_context_updates] as L4U
}

L1 --> SEL
L2D --> SEL
L2R -.->|invalidates| L2D
L2C --> SEL
L3 --> SEL
L3P --> SEL
L4D --> SEL
L4U --> SEL

[SEL: selectContextEntries\nexisting ranking + budget] as SEL
SEL --> REN[renderContextManifest\nexisting, subordinate]
REN --> AGENT[Layer B agent]

note right of L2C
  Layer C writes ContextEntry
  objects. It does not rank,
  select or render them.
end note

note bottom of L2R
  THIS is the per-file metadata
  table. No new one was created.
end note
@enduml
```

**Why no new storage per layer:** the brief says "do not assume that each layer
requires a separate database". Layers 2 and 4 share migration 91 because they are
the same kind of fact at different scopes. Layer 1 stays in code because a
database row could be edited by a project, and a global rule that a project can
edit is not a global rule. Layer 3 rides on Layer B's task contracts.

## 7. Project inventory design

`src/lib/intelligence/project-inventory.ts`

```plantuml
@startuml
start
:caller supplies the file set\n(it already read it);
partition "exclusion (security first)" {
  :match SECRET patterns\n.env, .pem, .key, credentials;
  if (secret?) then (yes)
    :record path + reason=secret;
    :NEVER read content;
    stop
  endif
  :match noise patterns\nnode_modules, .next, lockfiles, binary;
  if (noise?) then (yes)
    :record path + reason;
    stop
  endif
  if (bytes > 512KB?) then (yes)
    :record reason=too_large;
    stop
  endif
}
partition "classification (order is the algorithm)" {
  :test → migration → docs → route → page
   → style → config → data-access
   → service → component → schema → other;
}
partition "versioning" {
  :sha256 of sorted path + NUL + content-hash;
  :inventoryVersion;
}
:metadata: framework, language,\nruntime, dependency names;
stop
@enduml
```

**Role classification order is load-bearing.** A test file under `app/api/**` is a
`test`, not a `route`. If the route rule ran first, the project would appear to
expose an endpoint it does not, and the API contract snapshot would be wrong.

**Exclusions are a security boundary, not tidiness.** `.env*`, `*.pem`, `*.key`,
`id_rsa`, `.npmrc`, `credentials.json` are excluded **by name, before content is
read**. The inventory records the path and the reason and never touches the bytes.
The test asserts the secret value appears nowhere in the serialised inventory.

**Version hash** uses sorted paths and a NUL separator, matching
`hashSource` in `mavly/source-hash.ts`, so file arrival order cannot change the
version.

## 8. File dependency intelligence

`src/lib/intelligence/dependency-graph.ts`

| Relationship | Discovery | Confidence |
|---|---|---|
| `import x from "./y"` | `static_import` | `high` |
| `export * from "./y"` | `re_export` | `high` |
| `require("./y")` | `static_import` | `high` |
| `import("./y")` literal | `dynamic_import` | `medium` |
| `import(variable)` | — | file marked **incomplete** |
| `import "zod"` | `static_import` | `external` |
| `import "./missing"` | `static_import` | **`low`** |

**The `low` vs `external` distinction is the important one.** An unresolved
*internal* specifier is a deleted file or a wrong alias. Reporting it as
`external` would hide a real broken reference. It is `low` and the file is marked
incomplete.

**`medium` for a resolved dynamic import** because it loads conditionally: a change
to the target does not always propagate.

**Patterns are anchored to line starts** so a string literal containing
`import x from "./fake"` cannot invent an edge. There is a test for exactly that.

**Blast radius is bounded and admits truncation.** `affectedBy` walks dependents
to a depth and file cap and returns `truncated: true` when it hits one. An
unbounded walk on a large project reaches everything, which tells an agent nothing.

**No model call.** Import statements are a solved parsing problem; spending a paid
call to rediscover `import x from "./y"` is the cost failure the brief names.

## 9. Database schema intelligence

`src/lib/intelligence/contract-intelligence.ts`

```plantuml
@startuml
skinparam defaultTextAlignment left
start
:migration files, in filename order;
partition "per file" {
  :create table → parse column block
   (depth-counted, NOT first close-paren);
  :columns: name, type, nullable,
   hasDefault, primaryKey;
  :foreign keys: inline + table-level;
  :create policy → table, command;
  :create function → name, security definer;
}
:a later definition of the same
 table REPLACES the earlier one;
:every fact: provenance=repository_file,
 deploymentStatus=not_verified;
:notes: table_without_policy, no_migration_files;
stop
@enduml
```

**The central rule, enforced in code and asserted in a test:** a migration file
existing proves only that the file exists. `deploymentStatus` is `not_verified` on
every table, and `snapshot.deploymentStatus` is `not_verified` always. `AGENTS.md`
records migration 86 as not applied while its file is present — that is the exact
error this prevents.

**Depth-counted column parsing.** A naive "read until the first `)`" breaks on
`check (status in ('a','b','c'))` and silently truncates the column list, producing
a schema that looks complete and is not. There is a test for it.

**Later migrations replace earlier definitions**, mirroring what applying them in
filename order would do, so the snapshot describes the intended schema rather than
the union of every version ever written.

**No SQL executed, no database contacted.** Parsing text is safe; connecting is
forbidden.

## 10. API contract intelligence

| Field | Source | Honesty |
|---|---|---|
| `path` | route file → URL | Route groups `(app)` dropped, `_private` dropped, `@slot` dropped |
| `methods` | exported `GET`/`POST`/... | Empty list + `no_exported_method_detected` when none found |
| `requiresAuth` | auth-hint regex | A reference, not proof of enforcement |
| `dynamic` | `[` in path | Marks a family, not one endpoint |
| `contractKind` | always `implementation_derived` | Never `documented` — nobody published it |
| `provenance` | always `repository_file` | Read from code |

**Conflicting contracts are detected.** Two files claiming `GET /api/x` means only
one handler can serve it and the other is dead code an agent might edit believing
it is live. `conflictingContracts` reports it, and the risk entry surfaces it.

**Route derivation reuses the App Router rules** already documented in
`project-routes.ts` (groups vanish, private folders are not routes, parallel slots
are not navigable) rather than re-deriving them differently.

## 11. Design-system intelligence

| Source | Extracted | Kind |
|---|---|---|
| CSS custom properties | `--primary: #2563eb` | `extracted` |
| Tailwind `theme.extend.colors` | `brand: "#ff0000"` | `extracted` |
| Tailwind `fontFamily` / `borderRadius` / `screens` | literal values | `extracted` |
| Spacing scale | GCD of ≥3 agreeing values | **`inferred`** |

**The Tailwind config is pattern-read as text, never `eval`'d or `require`'d.** A
config is executable project code, and the brief treats project source as
untrusted. Running it to read a colour would be a code-execution path dressed up
as analysis.

**A project with no theme produces no facts and says so** (`no_theme_source_found`).
This is the most important behaviour in the module: a plausible default palette
would look authoritative and be wrong for every project.

**The one inference is deliberately weak.** It needs three values agreeing on a
GCD between 1 and 16. Two agreeing on 4 is a coincidence; three is a scale. The
result carries `inferenceBasis` and is excluded from `extractedFacts()`.

**The rendered block marks inferred values in the text itself** (`(INFERRED: ...)`),
because a model reading a bare list cannot tell read values from guessed ones.

## 12. Decision and engineering history reuse

**PRESERVED entirely. No new decision system.**

| Brief requirement | Existing support |
|---|---|
| Traceable to run | `engineering_decisions.run_id` |
| Traceable to task | `engineering_decisions.task_id` |
| Supporting evidence | `evidence_references` |
| Alternatives | `alternatives` |
| Status | `status ∈ proposed/accepted/rejected/superseded` |
| Not treated as current when superseded | `listEngineeringDecisions` filters to accepted/proposed |
| Current source outranks history | `renderContextManifest` header states it explicitly |

**Failure history** is already carried by `engineering_context_updates`
(`validation_status ∈ unverified/derived/verified/failed`) plus `run-agent.ts`'s
durable run records. Layer C does not duplicate it; it reads the same tables.

**A superseded decision is retained but never injected as current context.** The
row stays for traceability; the reader filters it. That is the correct behaviour
for "distinguish superseded from current".

## 13. File hash and versioning strategy

| Object | Version field | Derived from |
|---|---|---|
| Inventory | `inventoryVersion` | SHA-256 of sorted `path\0contentHash\0` |
| Dependency graph | `inventoryVersion` | the inventory it came from |
| Schema snapshot | `inventoryVersion` | same |
| API contracts | `inventoryVersion` | same |
| Design system | `inventoryVersion` | same |
| Memory snapshot | `inventoryVersion` + per-artefact `sourceVersion` | same |

**Every derived object names the source version it came from.** That is what makes
"is this still true?" answerable without re-deriving.

**A hash is evidence of sameness, not of freshness in time.** Two inventories with
the same version describe the same bytes. Neither says the bytes are deployed,
built or correct.

## 14. Stale memory detection

`evaluateFreshness` in `memory-lifecycle.ts`, in this order:

```
1. no recorded source version      → UNKNOWN   (cannot prove anything)
2. source version differs          → STALE     (something changed)
3. a recorded path's hash differs  → STALE
4. a recorded path is gone         → STALE     (removal invalidates its analysis)
5. analysis was incomplete         → PARTIAL   (source current, answer not whole)
6. otherwise                       → CURRENT
```

**Step 5 after step 4 is the subtle one.** A partial analysis of unchanged source
is still partial. Reporting it `CURRENT` would let an agent believe it had seen
every consumer of a file.

**`PARTIAL` and `UNKNOWN` are not synonyms for `STALE`.** They need different
responses: re-derive, widen the analysis, or refuse to use. Collapsing them would
lose that distinction.

**`isUsable` allows `CURRENT` and `PARTIAL`, refuses `STALE` and `SUPERSEDED`.**
A partial analysis is true as far as it goes; withholding it loses real evidence. A
superseded fact was explicitly replaced and using it would resurrect a decision the
project moved past.

**A stored `status` column is not evidence of freshness.** A row can say `active`
while the file it references changed a minute ago. `storedFreshness` maps the
stored value to the vocabulary and leaves the real decision to hash comparison.

## 15. Incremental update algorithm

```plantuml
@startuml
skinparam defaultTextAlignment left
start
:previous inventory + next inventory;
:inventoryDiff → added / removed / changed;
if (nothing changed?) then (yes)
  :noWork = true;
  :reuse every artefact;
  stop
endif
:direct = added + changed;
:blast = affectedBy(direct, depth 2, cap 40);
:invalidated = direct ∪ blast;
partition "artefact mapping (the cost control)" {
  :any source change → inventory + dependency_graph;
  :.sql / migration → schema_snapshot;
  :route files → api_contracts;
  :css / tailwind / theme → design_system;
  :app|pages|components|services|lib → architecture_summary;
}
:recompute = touched artefacts;
:reuse = the rest;
if (blast truncated OR dependency incomplete?) then (yes)
  :blastRadiusIncomplete = true;
endif
stop
@enduml
```

**The artefact mapping is what makes "incremental" mean something.** A CSS change
does not invalidate the API contracts; a migration change does not invalidate the
design system. Both are asserted in tests. Recomputing everything on any change is
exactly what the brief forbids.

**The blast radius widens through the graph, then is bounded.** A changed file
invalidates its own analysis and every file that imports it, because a contract
change propagates. When the walk truncates, `blastRadiusIncomplete` says so.

**A failed update never replaces a good snapshot.** `applyUpdate` with
`failed: true` returns the previous snapshot unchanged with
`applied: false` and `update_failed_last_known_good_preserved`. Overwriting valid
memory with a partial refresh means a transient parse failure silently degrades
every future prompt.

**A partial recompute is recorded as `PARTIAL`, not as success.** Artefacts that
were not refreshed keep their old version and are marked so a consumer knows the
snapshot is mixed.

## 16. Intelligent context retrieval

```plantuml
@startuml
participant "Layer B agent" as AG
participant "buildProjectContext" as BC
participant "Layer C modules" as LC
participant "selectContextEntries\n(existing)" as SEL
participant "renderContextManifest\n(existing)" as REN

AG -> BC : role, files, terms, focusPaths, existing entries
BC -> LC : buildProjectIntelligence (reuse if version matches)
LC --> BC : inventory, graph, schema, api, design, memory
BC -> BC : buildProjectIntelligenceEntries
BC -> BC : entriesForRole(role)  ← filter BEFORE selection
BC -> BC : entriesForPaths(focusPaths)  ← targeted, added not substituted
BC -> BC : merge with caller's existing entries
BC -> SEL : merged entries + terms
SEL --> BC : ranked, budgeted, stale-excluded
BC -> REN : selection
REN --> BC : subordinate block
BC --> AG : block + intelligence + notes
@enduml
```

**Role filtering happens before selection, not after.** If it happened after, the
selector would spend its entry and character budget on categories the role cannot
use, and the role would receive fewer relevant facts than it should.

**Targeted retrieval is added, not substituted.** A targeted rework still needs to
know the project's API conventions; `entriesForPaths` joins the role set rather
than replacing it.

**Existing entries are merged, never replaced.** The caller's global rules, stored
documents and durable decisions all survive. A module that returned only its own
entries would silently drop every decision the project had recorded.

**`roleNeedsProjectContext` exists so a conversational turn pays nothing.** The
planner already returns a one-stage `converse` plan for `CHAT`/`CLARIFY`; building
a full inventory for "hello" would be pure waste.

## 17. Layer B integration

| Role | Receives | Rationale |
|---|---|---|
| **Planner** | overview, stack, structure, risk, freshness | Needs to know what the project is and what is broken |
| **Architect** | + schema, api, dependency | Needs the contracts and the graph |
| **Coder** | structure, api, design, dependency, schema | Needs conventions and blast radius; not the risk list |
| **Reviewer** | structure, api, schema, risk | Needs contracts and known risks to judge against |
| **Tester** | structure, api, schema, risk | Needs contracts and regressions; **not** the design palette |

**The Tester does not receive the design system and the Planner does not receive
the schema.** That is the brief's "do not send every category to every agent" made
explicit in `ROLE_ENTRY_PREFIXES`.

**The role vocabulary is Layer B's own** (`AgentRole` from `agent-roles.ts`), so
there is no second role system. The `coder` role covers both surfaces, matching
Layer B's existing design where the frontend/backend split is a *surface* decision
handled by `coder-routing.ts`.

**No new agent execution mechanism.** Layer C produces `ContextEntry` objects;
Layer B's existing invocation path consumes them.

## 18. Security and tenant isolation

| Requirement | Mechanism | Status |
|---|---|---|
| Every record scoped to project + tenant | `project_id` + `user_id` on all four tables | **PRESERVED** |
| Project A never in project B | `selectContextEntries` rejects `entry.projectId !== request.projectId` | **PRESERVED** + tested |
| Users cannot read another tenant's history | owner-only RLS, no direct write grants | **PRESERVED** |
| Workers validate ownership before reading | `loadGenerationEngineeringContext` re-verifies `(project_id, user_id)` | **PRESERVED** |
| No secrets in memory | secret paths excluded **before content is read**; `redactSensitiveText` on write | **IMPLEMENTED** |
| No raw credentials to agents | summaries carry names and counts, never values | **IMPLEMENTED** |
| Project source is untrusted | `GLOBAL_INVARIANTS` + subordinate rendering header | **PRESERVED** |
| Prompt injection in docs/comments cannot override policy | rendered block states files outrank context | **PRESERVED** |
| Sanitize before logging | new fields are closed-vocabulary or counts; identifiers match `^[A-Za-z0-9._:-]{1,80}$` | **IMPLEMENTED** |
| Retention/deletion | `on delete cascade` to `auth.users`; project lifecycle unchanged | **PRESERVED** |

**No RLS policy was weakened and no new policy was needed.** Migration 91's
owner-only model covers every table Layer C writes to.

**The secret exclusion is tested by value, not by path.** The test asserts the
literal secret string appears nowhere in the serialised inventory.

## 19. Provenance and observability

**Every fact answers the brief's questions:**

| Question | Answer source |
|---|---|
| Where did this come from? | `provenance` (`repository_file` / `inferred`) |
| Which file supports it? | `sourceFile` on every design fact, `sourceFile` on every table/contract |
| Which project version? | `inventoryVersion` / `sourceVersion` |
| When last verified? | `analysedAt` (caller-supplied) |
| Deterministic or inferred? | `kind: extracted \| inferred` + `inferenceBasis` |
| Current or stale? | `freshness` (five states) |
| Which tasks consumed it? | `ContextEntry.key` is greppable per category |
| Which decisions depend on it? | `engineering_decisions.evidence_references` |

**Eight new events**, all counts and closed vocabularies:

`project.inventory_built`, `project.memory_freshness`,
`project.incremental_update`, `project.dependency_graph`,
`project.contract_snapshot`, `project.design_system`,
`project.context_retrieved`, `project.memory_invalidated`.

**Fifteen new allowlist fields**, all counts or closed vocabularies:
`inventoryVersion`, `freshness`, `artefact`, `recompute`, `reuse`, `extracted`,
`inferred`, `edges`, `incomplete`, `tables`, `contracts`, `added`, `removed`,
`changed`, `invalidated`.

**No file body, no path list, no dependency name, no prompt and no credential can
be emitted** — none of these fields can carry one, and the three identifier fields
are validated against a character class with no whitespace.

## 20. Performance and cost controls

| Requirement | Mechanism |
|---|---|
| Prefer deterministic parsing | **Zero model calls in the entire layer** |
| Reuse existing hashes | `contentHash` / `hashSource` reused, not reimplemented |
| Reuse verified analysis when unchanged | `buildProjectIntelligence` short-circuits on matching `inventoryVersion` |
| Incremental updates | `planIncrementalUpdate` maps changed paths to the artefacts they actually invalidate |
| No whole-project model analysis | no model analysis at all |
| No re-summarising unchanged files | reuse short-circuit, and `analysedAt` is **not** re-stamped (unchanged memory must not look freshly verified) |
| No whole project to every agent | `ROLE_ENTRY_PREFIXES` + existing char budget |
| Cache with explicit freshness | `memory.artefacts[].freshness`, computed from hashes |
| Bound inventory size | `MAX_ANALYSED_BYTES = 512KB` per file |
| Bound dependency traversal | `affectedBy(maxDepth, maxFiles)` + `truncated` |
| Bound analysis per run | `findCycles(maxCycles)`, refs capped at 40, entries capped by the existing selector |
| Record cost/usage | no cost to record — nothing is spent |

**A conversational turn costs nothing**: `roleNeedsProjectContext` returns false
without files, and the planner's `converse` plan never reaches this layer.

## 21. Database changes and migration status

**No migration was created. None is required.**

| Requirement | Existing support | Verdict |
|---|---|---|
| Inventory version | `engineering_context_documents.source_revision` | **SUFFICIENT** |
| File-level metadata | `engineering_context_references` | **SUFFICIENT** |
| Dependency relationships | `document_type='dependency_graph'` + `refs` | **SUFFICIENT** |
| Schema / API / design snapshots | `document_type` values | **SUFFICIENT** |
| Freshness + provenance | `verification`, `status`, `refs`, `source_revision` | **SUFFICIENT** |
| Decision memory | `engineering_decisions` | **SUFFICIENT** |
| Run history | `engineering_context_updates` | **SUFFICIENT** |

**Persistence reuses the existing RPCs:** `upsert_engineering_context_document`,
`record_engineering_context_update`, `mark_engineering_context_stale`. No new
function, no new grant, no new policy.

**Migrations actually applied: unknown, and deliberately not inferred from
filenames.** `AGENTS.md` states 86 is not applied; 91 is documented as not applied
by an agent. No database connection was made.

**One honest limitation.** `engineering_context_documents.content` is capped at
12,000 characters by a check constraint. A very large project's inventory summary
is truncated at 11,800 to stay under it. The truncation is visible in the content
itself, not silent.

## 22. Tests added and verification status

**6 files, 239 assertions.**

### `tests/project-inventory.test.ts` (47)
Secret excluded and value absent from the serialised inventory; key material and
credential files excluded; noise excluded; oversized file excluded; **a test under
`app/api` is a test not a route**; route groups and private folders; migrations,
styles, config, docs; framework detection returns `null` rather than guessing;
language detection; dependency names only (no version ranges); malformed manifest
yields nothing; **version stable across file order**; a changed byte changes the
version; diff reports added/removed/changed/unchanged; role counts and lookups; no
manifest is reported not invented; schema version stamped.

### `tests/dependency-graph.test.ts` (35)
Relative import resolves `high`; extensionless resolves; bare specifier is
`external`; **unresolved internal is `low`, not `external`**; `@/` alias resolves;
dynamic literal is `medium`; dynamic variable marks incomplete; re-exports and
`require` extracted; **an import inside a string is not an edge**; reverse index;
roots; transitive blast radius; **blast radius bounded and admits truncation**;
cycle reported; file with no content marked incomplete; version carried.

### `tests/contract-intelligence.test.ts` (33)
Table parsed with columns; **migration file never yields `verified`**; **check
constraint does not truncate the column list**; inline and table-level FKs;
policies and security-definer functions; table without policy noted; later
migration replaces earlier; no migrations reported; route path derivation; route
groups and private folders dropped; exported methods detected; auth reference
detected; **contract is `implementation_derived`**; duplicate method+path is a
conflict; distinct paths are not; missing method noted.

### `tests/design-system.test.ts` (29)
CSS properties extracted and classified; every fact names its source file; Tailwind
read without executing; **inferred scale labelled with its basis**; inferred
excluded from extracted; **no theme produces no facts and says so**; rendered block
marks inferred values; fact budget respected; version carried.

### `tests/memory-lifecycle.test.ts` (44)
Unchanged is `CURRENT`; version change is `STALE`; hash change is `STALE`; removed
source is `STALE`; **no version is `UNKNOWN`, not `CURRENT`**; **incomplete is
`PARTIAL` even when unchanged**; usability of all five states; no change means no
work; **CSS change invalidates design but not schema**; **migration change
invalidates schema but not design**; changed file invalidates dependents; removed
file recorded; **failed update preserves last known good**; **partial recompute is
`PARTIAL`, not success**; complete recompute marks `CURRENT`; unusable list; version
stamped.

### `tests/project-intelligence.test.ts` (51)
Builder composes every artefact; **secret value reaches no entry**; stable keys;
every entry scoped to its project; **schema entry says deployment NOT verified**;
API entry says implementation-derived; **each role receives a different relevant
subset** (Architect gets schema, Planner does not; Coder gets design, Tester does
not); **stale entry never handed to a role**; targeted retrieval names importers;
provenance answers; **unchanged project reuses previous snapshot** (and keeps its
original timestamp); changed project does not reuse; **mismatched previous version
is ignored**; **project A never appears in project B**; existing entries merged not
replaced; block is subordinate; summary carries no file content; empty project
yields no schema/API entries rather than empty ones.

### Execution status

**Executed: NONE.** `AGENTS.md:29-35` prohibits agents from running `npm test`,
`tsc`, lint, build, dev server or browser automation. Every test above is
**TESTS ADDED, NOT RUN**.

A syntax-only parse (`ts.transpileModule`) confirmed all nine modules and six test
files have no syntax errors. **That is not a typecheck and is not reported as one.**

## 23. Remaining gaps and blockers

1. **Nothing in the live request path calls `buildProjectContext` yet.** The
   modules are pure and tested, but `run-agent.ts` and `api.ts` are under active
   concurrent modification (397 changed lines in `run-agent.ts` alone). Wiring
   there now would risk overwriting that work. **NOT IMPLEMENTED — deliberate.**
2. **`persistProjectMemory` is not called from any route.** It is written and
   ready; the call site belongs to the same concurrent files. **NOT IMPLEMENTED.**
3. **Live schema verification is impossible by policy.** No database connection, no
   SQL. Every schema fact is `not_verified` and that is the correct answer, not a
   gap to close. **BLOCKED by design.**
4. **Migrations 90, 91, 92, 93 are not applied.** Without 91 the store returns
   `MIGRATION_REQUIRED` and context falls back to Layer A plus saved source.
   **NOT VERIFIED.**
5. **No live project has been analysed.** No inventory has been built against a
   real 400-file project, no dependency graph has been checked against a real
   import set, and no design system has been extracted from a real theme.
   **NOT VERIFIED.**
6. **`authorizeTransition` remains unwired** (Layer A carry-over, unchanged).
   **BLOCKED** on the same concurrent files.

## 24. Exact changed files

**Added — application (9 files, all pure except the store)**

| File | Bytes | Purpose |
|---|---|---|
| `src/lib/intelligence/project-inventory.ts` | 18,514 | Exclusion, classification, versioning |
| `src/lib/intelligence/dependency-graph.ts` | 17,233 | Import parsing, resolution, blast radius |
| `src/lib/intelligence/contract-intelligence.ts` | 16,759 | Schema + API contracts with provenance |
| `src/lib/intelligence/design-system.ts` | 14,475 | Token extraction + labelled inference |
| `src/lib/intelligence/memory-lifecycle.ts` | 16,218 | Freshness, incremental planning, LKG preservation |
| `src/lib/intelligence/project-intelligence.ts` | 21,872 | Aggregation, entries, per-role routing |
| `src/lib/intelligence/project-intelligence-builder.ts` | 6,844 | One entry point, reuse short-circuit |
| `src/lib/intelligence/project-intelligence-context.ts` | 7,173 | Layer B seam |
| `src/lib/intelligence/project-memory-store.ts` | 11,898 | Persistence into migration 91 |

**Modified — application (1 file)**

- `src/lib/observability/events.ts` — 8 new event names, 15 new allowlist fields,
  3 new identifier fields in the closed-vocabulary sanitizer branch.

**Added — tests (6 files, 239 assertions)**

`tests/project-inventory.test.ts`, `tests/dependency-graph.test.ts`,
`tests/contract-intelligence.test.ts`, `tests/design-system.test.ts`,
`tests/memory-lifecycle.test.ts`, `tests/project-intelligence.test.ts`.

**Added — documentation**

`docs/roadmap/MAVLY_PROJECT_INTELLIGENCE_LONG_TERM_MEMORY_REPORT.md` (this file).

**Concurrent agent work preserved, not touched:** `src/lib/ai/agent.ts`,
`agent-models.ts`, `generation-coder.ts`, `src/lib/intelligence/coder-evidence.ts`,
`coder-routing.ts`, `model-router.ts`, `orchestrator.ts`,
`src/lib/mavly/provider-usage.ts`, `run-agent.ts`,
`src/lib/credits/generation-cost-evidence.ts`, four modified test files, plus
`MAVLY_FRONTEND_CLAUDE_EXECUTION_INTEGRATION_REPORT.md`.

## 25. Deployment prerequisites

1. `npx tsc --noEmit` and `npm run lint` (human-run).
2. `npm test` — all six new files are provider-free, database-free and
   deterministic; they should pass with no environment.
3. Apply migration 91 before relying on any persistence. Additive.
4. Apply migration 90 before relying on `agent_tasks`. Additive.
5. Apply migration 93 (Layer A) before relying on recovery backlog counts.
6. Confirm no new table was created:
   `grep -rn "create table" src/lib/intelligence/` should return nothing.

**Manual staging verification for this work:**

1. Build intelligence for a real project: expect `inventory.files.length > 0`,
   `framework` non-null, and `schema.deploymentStatus === "not_verified"`.
2. Add a `.env.local` to that project: expect it in `excluded` with
   `reason: "secret"` and its value absent from every entry.
3. Change one CSS file: expect `recompute` to include `design_system` and exclude
   `schema_snapshot`.
4. Change one migration: expect the inverse.
5. Rebuild with the previous snapshot and no file changes: expect `reused: true`
   and an unchanged `analysedAt`.
6. Ask for `entriesForRole(entries, "tester")`: expect no `project/design` entry.

## 26. Implementation status table

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1 | Migration 91 reused, not duplicated | **PRESERVED** | `project-memory-store.ts` uses existing RPCs |
| 2 | Structured project inventory | **IMPLEMENTED** | `project-inventory.ts` |
| 3 | File dependencies discoverable and queryable | **IMPLEMENTED** | `dependency-graph.ts` |
| 4 | Schema context retains provenance + verification | **IMPLEMENTED** | `contract-intelligence.ts` (`not_verified` always) |
| 5 | API context retains provenance + verification | **IMPLEMENTED** | `contract-intelligence.ts` (`implementation_derived`) |
| 6 | Design conventions reusable across generations | **IMPLEMENTED** | `design-system.ts` + `renderDesignSystem` |
| 7 | Decisions and failures available as history | **PRESERVED** | migration 91 + `context-store.ts` |
| 8 | Context versioned, stale memory detected | **IMPLEMENTED** | `memory-lifecycle.ts` (5 states) |
| 9 | File changes trigger targeted incremental updates | **IMPLEMENTED** | `planIncrementalUpdate` |
| 10 | Unchanged context reused without model calls | **IMPLEMENTED** | reuse short-circuit; zero model calls in layer |
| 11 | Planner and Layer B agents get relevant context | **IMPLEMENTED** | `ROLE_ENTRY_PREFIXES`, `buildProjectContext` |
| 12 | Tenant and project isolation preserved | **PRESERVED** + tested | RLS unchanged; cross-project rejection asserted |
| 13 | Secrets excluded from memory | **IMPLEMENTED** | exclusion before read; value-absence test |
| 14 | Layer A and Layer B intact | **PRESERVED** | no diff to those files |
| 15 | No duplicate memory or generation engine | **PRESERVED** | zero new tables; `agent.ts` untouched |
| 16 | Focused regression tests added | **TESTS ADDED, NOT RUN** | 6 files, 239 assertions |
| 17 | Report distinguishes implementation from verification | **DONE** | this document |
| 18 | Wired into the live request path | **NOT IMPLEMENTED** | blocked on concurrent files (§23) |

**No row is marked complete merely because documentation was written. No row is
marked `VERIFIED BY EXECUTED TEST`, because no test was executed.**

---

## Final verdict

**PARTIALLY IMPLEMENTED — DEVELOPER VALIDATION PENDING**

The audit's useful finding: **migration 91 was already the right foundation, and
the gap was not storage — it was understanding.** Mavly could store a summary of a
project but could not tell you what the project was made of: no inventory, no
import graph, no schema parse, no API contracts, no design tokens, no way to know
whether any of it was still true.

Nine pure modules and 239 assertions close that. They add **zero tables**, make
**zero model calls**, and leave `generateApp` as the only generation engine and
`project_files` persistence exactly where it was.

The freshness model is the piece that matters most. Project memory that cannot
tell whether it is still true is worse than no memory, because it is confidently
wrong. Five explicit states, computed from hashes rather than from a status column,
with `PARTIAL` deliberately distinct from `STALE` because they need different
responses.

Two things are honestly unfinished: nothing in the request path calls
`buildProjectContext` yet, and `persistProjectMemory` has no call site. Both are
blocked on `run-agent.ts` and `api.ts`, which the concurrent agent is actively
rewriting. Naming that is better than wiring into a file someone else is editing.

Mavly is **not** declared production-ready on the basis of this report.
