# Mavly Context Engineering

**Status:** Implemented, statically reviewed. No live retrieval run recorded.
**Modules:** `src/lib/intelligence/context-engine.ts` (existing, task ranking) and
`src/lib/intelligence/context-manifest.ts` (new, persistent layers + freshness).

---

## 1. Why two modules

They answer different questions.

| Module | Question | Status |
|---|---|---|
| `context-engine.ts` | *Given these saved files and this task, which files are relevant now?* | Already wired into `run-agent.ts` |
| `context-manifest.ts` | *What durable engineering knowledge exists, is it still true, and may this project see it?* | New |

`context-engine.ts` already ranks the **current authoritative** file set for the
generation path and is unchanged. This document adds the persistent layer beneath
it.

## 2. The four layers

| Layer | Contents | Scope |
|---|---|---|
| **A — global** | How Mavly itself is built: stack, boundaries, workers, providers, invariants | shared by all projects |
| **B — project** | How one generated project is built: modules, entities, API contracts, conventions, debt, decisions | **owner project only** |
| **C — task** | Original request, relevant files, related symbols, prior decisions, acceptance criteria, open risks | one task |
| **D — history** | What changed, why, files affected, decisions, rejected alternatives, bugs found, tests added/executed, remaining risks | one project |

A global entry has `projectId: null`. A project entry has a real id and is
**rejected** at selection time for a different project.

## 3. Freshness is the safety property

Every entry records:

- the **SHA-256 of each file content** it summarises (`refs`);
- the source revision it was derived from;
- `verification`: `verified` | `derived` | `stale`.

At read time the caller supplies the **current** hashes. `entryFreshness()`
returns:

- `stale` — a referenced file's hash changed → the entry is withheld;
- `fresh` — every known ref still matches;
- `unverifiable` — no refs, or no ref is present in the current set. Neither
  fresh nor provably stale, so it is not presented as confirmed fact.

`/AGENTS.md`: *"Never allow stale documentation to override actual source code."*
That is enforced by **excluding** stale entries from the selection rather than
lowering their rank.

## 4. Retrieval

Deterministic, no vector database, no extra model call:

1. task classification (already decided by the Planner);
2. module identification by deterministic keyword match on key, summary and paths;
3. layer priority — task → project → global → history;
4. bounded selection (`maxEntries`, `maxChars`);
5. stale entries counted and withheld;
6. cross-project entries counted and rejected.

Unrelated context is excluded **and counted**, so a caller can see how much was
considered and dropped instead of trusting an opaque "context used" number.

## 5. Framing

Rendered context is explicitly subordinate:

```
PERSISTENT ENGINEERING CONTEXT — background only. This is NOT the source of truth.
The current repository files, the current user request and non-negotiable safety
rules ALWAYS outrank this block.
If this context disagrees with a file you can read, the file wins and the context
is wrong.
```

Without this, a summary would function as an instruction. The block is data.

## 6. Incremental update

After an implementation:

1. identify changed files (the existing diff/source hash);
2. identify affected modules from paths;
3. recompute only those entries' refs;
4. record decisions in layer D;
5. update dependency edges only where a changed file crosses a boundary;
6. associate entries with the new source revision.

No full re-index is required. An entry whose refs are untouched stays fresh.

```plantuml
@startuml Context Retrieval and Invalidation
title Persistent context: retrieve what is true, withhold what is not

start

:entries (layer A/B/C/D)
each has refs = {path -> sha256},
sourceRevision, verification;

:current project_files;
:currentHashes(files);

partition "Freshness check (per entry)" {
  foreach (entry) {
    if (refs empty?) then (yes)
      #lightgrey:unverifiable
    elseif (any known ref hash differs?) then (yes)
      #pink:stale -> verification = "stale"
    elseif (no ref currently present?) then (yes)
      #lightgrey:unverifiable
    else (all match)
      #lightgreen:fresh
    endif
  }
}

partition "Selection" {
  if (entry.projectId not null and != request.projectId) then (other project)
    #pink:REJECT (crossProjectRejected++)
    stop
  endif
  if (verification = stale) then (stale)
    :WITHHOLD (stale++);
    note right: never presented as fact
    stop
  endif
  :score by terms\n+ layer priority (task > project > global > history);
  :take until maxEntries / maxChars;
}

:renderContextManifest()
explicitly labelled "NOT the source of truth";

:agent prompt
(current files + user request still outrank this block);

stop

note over entries
  After an implementation, only entries whose
  refs changed are recomputed. A project's
  entries are never shared with another project.
end note
@enduml
```

## 7. Context budget

Prioritization order (highest first):

1. current task instructions;
2. non-negotiable safety and architecture rules;
3. relevant source files;
4. relevant API/database contracts;
5. previous decisions;
6. prior agent handoffs;
7. relevant conversation history;
8. optional background.

**Important source and safety information is never truncated to hit a token
target.** The selection reduces *breadth*, not the mandatory blocks; when the
budget is exhausted the omitted entries are counted, not silently dropped from
the middle of an important file.

## 8. Measured efficiency (available, not yet measured)

The architecture exposes the inputs to these metrics; **none has been measured in
this repository**:

- context tokens per agent (`agent_handoffs.total_tokens`);
- retrieved files per task (`context-engine.ts` `retrievalMetrics`);
- omitted files (`retrievalMetrics.omittedFiles`);
- stale/withheld entries (`ContextSelectionResult.stale`);
- cross-project rejections (`crossProjectRejected`);
- cost per successful task (`agent_tasks` + `agent_handoffs.cost_usd`).

A "cache hit rate" is deliberately **not** claimed: there is no cross-task context
cache today, only the provider's own prompt cache reported by the adapter
(`cachedReadTokens`). Reuse within a task is the Planner-handoff reuse, not a
cache.

## 9. Privacy

- Project entries are scoped by `projectId` and rejected across projects.
- No entry is shared between users.
- The manifest holds **references and summaries**, never a duplicated codebase.
- Secrets, credentials and connection strings are never accepted into an entry
  summary by the caller contract, and `buildHandoff()` redacts credential-shaped
  values before persistence.

## 10. Known limitations

- No context entry store exists yet beyond `agent_handoffs`. Layer A/B/D entries
  are built and rendered in-process; persisting them is a follow-up that needs its
  own additive migration and is **not** claimed here.
- `context-engine.ts` (file ranking for generation) still uses keyword scoring;
  it has no embedding search and no semantic ranking.
- Freshness is file-hash based. A change with an identical hash (impossible
  practically) or a change in a file with no ref would not be detected; such
  entries surface as `unverifiable`, not `fresh`.

---

## 11. Durable context (migration 91) — supersedes the "no store" limitation

The earlier limitation ("no context entry store exists yet beyond
`agent_handoffs`") is closed for layers B, C and D. Layer A stays in code **on
purpose**: it is versioned and hashed with the release, so it cannot drift from
the build and no user can edit it. Storing a per-user copy would create N copies
of a fact the build already owns.

### 11.1 Entities

| Table | Layer | Purpose |
|---|---|---|
| `engineering_context_documents` | B / C / D | bounded summary + per-path refs + verification + status |
| `engineering_context_references` | B / C / D | indexable per-path hash mirror; incremental invalidation |
| `engineering_decisions` | D | why a change was made, what was rejected, the evidence |
| `engineering_context_updates` | D | what a run changed and how far it was validated |

### 11.2 Write path

All writes are `SECURITY DEFINER` RPCs that re-check `(project_id, auth.uid())`.
`authenticated` has SELECT only. There is no service-role path in the context
modules.

### 11.3 Read path and freshness

`context-service.ts` loads the project's documents, recomputes each entry's
freshness against the **current** file hashes, marks mismatches `stale`, excludes
them from selection, and renders the remaining entries **before** the file
evidence with an explicit "the file wins" header. Retrieval order is task →
project → global → history, bounded by entry and character budgets.

### 11.4 Incremental invalidation

`mark_engineering_context_stale(project_id, paths)` marks only the documents whose
recorded refs include a changed path. Nothing rebuilds the whole knowledge base.

### 11.5 Recording after a review

`recordReviewContext()` writes a `history` document, a context update and (up to
four) decisions. It writes `validationStatus: "unverified"` deliberately: a
review is not a build, a runtime check or a deployment.

```plantuml
@startuml
start
:task starts;
:load Layer A (code-authored) +
Layer B/C/D rows (RLS);
:recompute freshness from
current file hashes;
fork
  :hash matches -> fresh;
  :hash differs -> stale;
  :no ref/path -> unverifiable;
end fork
:select: task > project > global > history
(count + char budgets);
if (stale?) then (yes)
  :WITHHOLD and count it;
endif
:render subordinate block
(before file evidence);
if (migration 91 absent?) then (yes)
  :status = migration_required;
  :review continues on Layer A + source;
endif
:pipeline runs;
:recordReviewContext
(unverified);
:mark stale on changed paths;
stop
@enduml
```

### 11.6 Remaining limits

- Migration 91 has **not** been applied and no row has been read or written.
- No semantic ranking: selection is deterministic keyword + layer priority.
- Context is a navigation aid; source files remain authoritative.
