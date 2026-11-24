# Generation reliability audit and fixes

**Status:** implemented, statically reviewed, **not executed or load-tested**.
This document was produced by reading the repository. No test, typecheck, lint,
build, dev server, live provider call, database migration or 1,000-job run was
performed by the agent that wrote it. Its worker-schema references describe the
audit-time baseline; migration 71 now raises the current worker preflight to 71.
See “Verification status”.

## 1. Why this audit exists

Two production symptoms were reported:

1. Generation failed with `OpenRouter request failed (401): User not found.`
2. The system could not absorb a spike of ~1,000 user requests; generation was
   rejected or stalled instead of waiting in a durable queue.

They have different causes and different fixes. Conflating them would produce a
change that rotates a credential for a capacity problem, or raises concurrency
for an authentication problem.

## 2. Request path (as inspected)

```
browser composer
  → src/lib/mavly/api.ts                 auth, project ownership, admission
  → create_generation_job[_with_credits] (Supabase, SECURITY DEFINER)
  → public.project_runs                 durable queue row (queued)
  → workers/supervisor.mjs              Railway: app on 127.0.0.1 + poller
  → workers/generation-poller.mjs       authenticated bounded ticks
  → GET /api/internal/generation-worker/tick   CRON_SECRET + execution-host gate
  → src/lib/generation/worker.ts         preflight → recover → claim → verify → run
  → src/lib/mavly/run-agent.ts           manifest → batches → checkpoints → finish
  → src/lib/ai/agent.ts                  prompts, parsing, source validation
  → src/lib/ai/provider.ts → openrouter.ts → OpenRouter chat completions
  → project_files + project_run_batches + preview document
```

Railway executes generation; Vercel serves the product. Local development and
Vercel previews use the inline `after()` path and do not require the worker.

## 3. The 401: confirmed cause and what changed

### 3.1 Where the string comes from

`OpenRouter request failed (401): User not found.` is produced in exactly one
place: `src/lib/ai/openrouter.ts`, when the non-ok response body is decoded. It is
the provider's own error body, not a Supabase session, a worker identity or a
Mavly account. `classifyHttpFailure(401)` maps it to the non-retryable
`AUTHENTICATION` class, which becomes `provider_auth` in
`src/lib/generation/state-machine.ts`. A run therefore fails terminally after one
attempt and is not billed further.

### 3.2 Confirmed root cause

The `OPENROUTER_API_KEY` value held by the **generation runtime** is rejected by
OpenRouter. `User not found` is returned for an invalid, revoked or deleted key;
it is not a model-permission or balance error (those have their own messages).
The relevant copies are the Vercel project environment and the Railway worker
service. A local `.env.local` value being well-formed proves nothing about either.

### 3.3 Hypotheses that are *not* confirmed

These are plausible operator mistakes but were not observable from the
repository:

- the key was copied from a different OpenRouter account than the one intended;
- the key was revoked or its account deleted;
- a quoted value, `Bearer ` prefix or trailing newline was pasted into a dashboard;
- Vercel and Railway hold different values, one of them stale.

The 401 body is identical for all of them, which is why the code now separates
*credential unusable* from *credential rejected*.

### 3.4 Code changes

- **`src/lib/ai/credentials.ts` (new).** One parser for the raw environment value:
  trims whitespace, strips one pair of matching quotes and a `Bearer ` prefix,
  then refuses a value that cannot be transported as a bearer token at all
  (internal whitespace, control/non-ASCII characters, implausible length). It
  deliberately does **not** guess the provider or claim authentication: a
  syntactically safe but revoked value is sent once and reported by the provider
  check. It returns `missing | malformed | configured` plus a short SHA-256
  fingerprint that is safe to log. The key itself is never put in an error, log or
  API response.
- **`src/lib/ai/openrouter.ts`.** `isAiConfigured()` now requires a *usable* key,
  not a non-empty string. A missing or malformed value returns a non-retryable
  `CONFIGURATION` failure **before any network call**, so a paste artifact can no
  longer become a paid request and a misleading 401.
- **`src/lib/ai/provider-key-check.ts` (new).** A bounded, non-billable
  `GET https://openrouter.ai/api/v1/key` with an 8 s timeout, no redirects, no
  retries and a 64 KiB cap. It distinguishes `valid`, `unauthorized`,
  `rate_limited`, `provider_error`, `unreachable`, `not_configured` and `malformed`.
- **`src/app/api/adminsh/provider-check/route.ts` (new).** Admin-only `POST` that
  runs that check and returns the classification, provider metadata (label, free
  tier, usage, limit) and the fingerprint — never the key.
- **`src/app/api/adminsh/system-health/route.ts`.** The AI provider row now
  reports `missing` / `malformed` / `configured` from the parser, including the
  fingerprint, instead of treating any non-empty value as configured. It still
  makes no provider call.
- **`src/app/api/internal/generation-worker/provider-check/route.ts` (new).** The
  same admin check, but executed with the Railway worker's own environment. It is
  now Railway-only: every Vercel process is refused. It reports `present`,
  `state`, the fingerprint, the live `GET /api/v1/key` result and (with
  `?expectFingerprint=`) whether the deployed value matches an operator-provided
  fingerprint. It is in the exact public-path allowlist like the tick and
  authenticates itself with `CRON_SECRET` in constant time; it returns no key.
- **`src/lib/api-access.ts`.** Adds only that exact diagnostic path to the public
  API allowlist; no prefix and no session bypass is introduced.
- **`workers/supervisor.mjs`, `workers/generation-poller.mjs`.** The worker health
  server gains one explicit, exact-path, secret-authenticated `GET /provider-check`
  route that proxies to the loopback diagnostic with the worker's own environment
  (`createHealthServer` accepts `extraRoutes`, and still answers only `/health`
  without it). A **confirmed startup defect** was fixed by removing the mode
  mismatch: the old supervisor passed `runtime` into a client that accepted only
  `local | remote`, so the worker aborted before listening. The client is now
  loopback-only, `MAVLY_WORKER_MODE` accepts only `runtime`, a legacy remote origin
  fails startup, and the remote dispatcher entrypoint is gone.
- **`src/lib/generation/user-errors.ts` (new)** and
  **`src/lib/mavly/run-agent.ts`.** A terminal failure now writes two different
  strings: the technical, bounded summary stays on the run row and in logs, while
  the chat message is an actionable sentence. `provider_auth` says Mavly could not
  authenticate with its provider, that this is a server configuration problem,
  and that no AI request was billed — it does not echo `User not found` or invite
  a pointless retry.

### 3.5 Operator action (required, not performed)

Rotate the Railway worker's `OPENROUTER_API_KEY` from the correct OpenRouter
account, then verify the executing worker with
`/api/internal/generation-worker/provider-check` (see
`docs/runbooks/generation-worker.md`). Compare the reported fingerprint with the
operator-provided expected value and read the live `GET /api/v1/key` status;
Vercel is not an execution host and its answer is not worker evidence. Secrets are
server-only and must not be pasted into this repository.

## 4. GitHub isolation

The generation path has no GitHub dependency. `GITHUB_INTEGRATION_NOT_CONFIGURED`
(HTTP 503) is produced by the GitHub integration configuration and surfaced in the
GitHub workspace modal; it is not an admission, generation or worker failure. No
generation route imports the GitHub service. A missing GitHub App therefore cannot
turn a generation request into a failure, and this work does not touch it.

## 5. Queue capacity: the actual bottleneck

### 5.1 Confirmed cause

Migration `16` made one `project_runs` row one durable job, but admission counted
**every unfinished row** against **2 per user / 8 globally**. `queued` and
`retry_wait` rows are accepted work, not executing jobs, yet they consumed an
execution slot. Consequences:

- the ninth unfinished request in the system was refused, so a 1,000-request spike
  could never be queued;
- the migration-10 resume trigger repeated the same 2/8 limits on re-entering the
  unfinished set;
- `claim_generation_job` had no execution caps of its own, because admission had
  been doing that job by accident;
- the Railway scheduler dispatched exactly **one** tick per 60 s poll, so even four
  allowed in-flight slots could not be used: throughput was capped at roughly one
  new job per minute regardless of how fast jobs finished.

### 5.2 What changed

- **`supabase/migrations/63_generation_queue_capacity.sql` (new, additive).**
  - `create_generation_job` keeps its exact signature and return shape but counts
    the whole unfinished set against **10 per user / 2,000 globally** — the accepted
    backlog.
  - `enforce_active_run_limit` guards entry (or re-entry) into the unfinished set
    against those backlog limits, and still ignores stage changes on an
    already-unfinished row so a claim or heartbeat is never refused.
  - `claim_generation_job` now owns execution concurrency: **2 per user / 8
    globally**, checked under `pg_advisory_xact_lock('mavly:claim_generation_job')`
    so two workers cannot both observe a free slot. FIFO ordering, `FOR UPDATE OF
    r SKIP LOCKED`, the lease token, dead-letter and missing-project paths are
    unchanged.
  - `generation_queue_schema_version()` returns `63` as a capability marker. It is
    deliberately separate from `generation_worker_schema_version()` (32 at the
    time of this audit; migration 71 is the current worker gate): a
    database without `63` keeps the old, smaller admission window and still runs.
- **`workers/generation-poller.mjs`.** The scheduler is now work-conserving. A
  tick that actually processed a job (`completed`, `failed`, `retry`,
  `dead_letter`, `cancelled`, `skipped`) refills its freed slot via `setImmediate`;
  an empty queue, an unavailable worker or an errored tick waits for the normal
  poll interval. The in-flight ceiling (`MAVLY_WORKER_MAX_IN_FLIGHT`, 1–8) is
  unchanged, and the database claim remains the concurrency authority.
- **`src/lib/mavly/api.ts`.** The `RATE_LIMITED` copy now says “queued or running”
  for the per-user backlog and “generation queue is at capacity” for the global
  one, instead of claiming the user already has the maximum number of *running*
  generations.

### 5.3 What this does and does not mean

It means **1,000 requests can be accepted, stored and drained durably** (subject
to the per-user 10-request ceiling). It does **not** mean 1,000 concurrent provider
calls, and no such claim is made. Execution concurrency remains the smaller of:

```
min(worker replicas × MAVLY_WORKER_MAX_IN_FLIGHT, 8 global, provider quota)
```

Throughput is approximately `concurrency ÷ average job duration`. At 8 executing
jobs and an illustrative 3-minute average, that is ~2.7 jobs/minute (~160/hour) and
a 1,000-job backlog drains in ~6 hours; at 15 minutes per job it is ~19 hours.
Those numbers are arithmetic, **not measurements** — no load test was run, and the
real provider quota and job duration are unknown.

Two honest limits remain:

- a **single** user can hold at most 10 unfinished requests, so one user's 1,000
  submissions are still refused at 11 by design;
- the global backlog is bounded at 2,000; beyond that admission refuses rather
  than growing the table without limit.

## 6. Components inspected and left unchanged (already sound)

- **Streaming and timeouts.** SSE is parsed per line with multi-line data joined;
  accumulation is progress-bounded by an idle window plus an absolute cap; a
  cancelled, unknown-reason or prematurely closed stream is a failure even when
  text arrived.
- **Retries.** Failures are classified; authentication and validation are
  non-retryable; retryable provider/transport failures use bounded exponential
  backoff with jitter and `Retry-After`; the run has a provider-attempt ceiling.
- **Leases and fencing.** Claims write a lease token, batch persistence is fenced by
  token + `claimed_at`, renewal runs during long calls, expired leases become
  bounded retries or dead letters, and a stale worker cannot finalize a resumed run.
- **Credits.** Admission and hold are one transaction; settlement/release happen in
  the terminal `project_runs` transaction; the ledger is append-only and
  service-role only. A timeout stays `uncertain` with unknown cost, never zero.
- **Persistence.** Batches are validated before write, per-path SHA-256 hashes make
  a resume skip only unchanged paths, and a completed run leaves a restore point.
- **Preview.** The static preview is served with a sandbox CSP; generated code is
  never executed on a Mavly host.

No concurrency was invented beyond the existing 8-global execution cap, and no
provider call was parallelized outside the bounded worker slots.

## 7. Files changed

New:

- `src/app/api/adminsh/provider-check/route.ts`
- `src/app/api/internal/generation-worker/provider-check/route.ts`
- `src/lib/ai/credentials.ts`
- `src/lib/ai/provider-key-check.ts`
- `src/lib/generation/user-errors.ts`
- `supabase/migrations/63_generation_queue_capacity.sql`
- `tests/provider-credentials.test.ts`
- `tests/provider-worker-diagnostic.test.ts`
- `tests/generation-user-errors.test.ts`
- `tests/generation-queue-capacity-migration.test.ts`
- `tests/generation-scheduler-refill.test.ts`
- `docs/architecture/generation-reliability-audit.md`
- `docs/runbooks/generation-verification.md`

Modified:

- `src/lib/ai/openrouter.ts`
- `src/lib/ai/provider.ts`
- `src/lib/ai/openrouter-images.ts`
- `src/lib/mavly/run-agent.ts`
- `src/lib/mavly/api.ts`
- `src/lib/api-access.ts`
- `src/app/api/adminsh/system-health/route.ts`
- `workers/generation-poller.mjs`
- `workers/supervisor.mjs`
- `tests/api-access.test.ts`, `tests/generation-worker-route.test.ts`
- `AGENTS.md`, `MAVLY_CLEAN_BASELINE.md`
- `docs/ENVIRONMENT_VARIABLES.md`
- `docs/runbooks/generation-worker.md`

## 8. Rollout order

1. Rotate `OPENROUTER_API_KEY` in Vercel **and** the Railway worker service.
2. Deploy the application code (credential parsing, user copy, admin check,
   scheduler refill).
3. Apply `supabase/migrations/63_generation_queue_capacity.sql` after `62`, and
   after `16`/`32`. It is additive, does not delete or rewrite rows, and does not
   change any function signature. It can be applied while the previous app version
   is live.
4. Confirm the admin system-health AI row is `unknown`/configured (not `degraded`),
   then run the explicit provider key check.
5. Watch queue depth, oldest-queued age, stale leases, retry and dead-letter counts.
   Scale worker replicas / in-flight slots only with provider quota headroom.

If migration 63 is not applied, the deployment is not broken: admission keeps the
old 2/8 window and the scheduler refill simply finds an empty claim. Throughput
stays at the old ceiling.

### 8.1 Migration preflight (read-only, human-run)

At the time of this original audit, repository inspection on `main`
(`/Users/ashadali/oldMavly`, HEAD `29fb147`) showed 62 tracked migrations plus
the then-uncommitted `63`. This section is historical and does not include the
subsequently added, un-applied `68_engineering_model_verification.sql`.

⚠️ **A divergent branch exists with colliding version numbers.** The unmerged
`origin/feat/aws-frontend-hosting-staging` carries a different `55`–`66` series
(admin authentication, AWS frontend hosting, platform billing, Cloudflare
generation dispatch, …) that includes `63_vercel_customer_frontend_hosting.sql`
and `64`–`66`. `main`'s `55`–`62` are Railway/customer-infrastructure
migrations, and `AGENTS.md` records the AWS/Cloudflare generation-scheduler work
as removed. So `63` is the correct next version **on this history**, but the two
series must never be merged by number alone; a merge would produce duplicate
`63_*` migrations and a version history that neither database can reconcile.
Nothing from that branch is applied here.

That does **not** prove what the target database has applied — manual SQL-editor
applies are absent from Supabase's history table. Run this before applying `63`:

```sql
-- What does the database itself record?
select version, name, inserted_at
from supabase_migrations.schema_migrations
order by version desc
limit 10;

-- Is the queue capability already installed, and which claim body is live?
select
  to_regprocedure('public.create_generation_job(text,text,text,text,text)') as admission,
  to_regprocedure('public.claim_generation_job(text,integer,text[])') as claim,
  to_regprocedure('public.generation_queue_schema_version()') as queue_marker;

-- At the time of this audit the worker preflight was 32+; migration 71 is now
-- required for the Railway proof-gated claim boundary.
select public.generation_worker_schema_version();
```

If `63` is already recorded, **do not re-run it**. If the functions exist but the
marker does not, treat the schema as hand-modified and reconcile with the human
operator before applying anything. `supabase/diagnostics/migration_reconciliation.sql`
is the broader read-only reconciliation script.

```bash
# Only after the preflight, against a NON-PRODUCTION database:
psql "$NON_PRODUCTION_DATABASE_URL" \
  -f supabase/migrations/63_generation_queue_capacity.sql
```

## 9. Verification status (honest)

- **Tests written, not run.** `npm test` was not executed; the four new test files
  are static/pure assertions (plus injected-`fetch` credential checks) and have not
  been observed passing.
- **No typecheck, lint or build** was run (`npx tsc --noEmit`, `npm run lint`,
  `npm run build` are human-run per `AGENTS.md`).
- **No live OpenRouter call** was made from this repository, so the admin
  provider check and the host-side credential diagnostic are implemented but
  unexercised.
- **Migration sequence:** this audit originally found 62 tracked migrations
  plus the uncommitted `63`; that observation is historical. The worktree now
  also contains the un-applied additive migration 68 for engineering-model
  verification. A separate, unmerged branch uses the same version numbers for
  unrelated migrations (section 8.1). The target database's actual applied
  history was **not** read; no migration has been applied by this audit.
- **Worker startup defect fixed statically.** The supervisor passed `runtime` into
  a function that only accepted `local | remote`, so the worker would have thrown
  before listening. The remote mode and its dispatcher were removed; the tick
  client is loopback-only and the worker identity is explicitly
  `railway-generation-worker`. Static tests pin those properties; the worker
  itself has not been started.
- **No migration applied** to any database. The SQL is statically reviewed against
  migrations 10 and 16; it has not been parsed by Postgres.
- **No real queue**, no Railway container, no 1,000-job load test, and no
  end-to-end generation was exercised.
- **Capacity numbers above are arithmetic**, not measurements.
- Provider and Railway limits are **not established** by this work.

The human developer must run the checks, apply migration 63 in a non-production
database first, and perform the operator credential rotation before relying on
either fix. The exact commands and evidence table are in
`docs/runbooks/generation-verification.md`.

## 10. Remaining blockers and risks

- A rejected or revoked provider key is an **operator action**; code can only make
  it diagnosable and prevent it from looking like a user error.
- The single-key provider dependency means a revoked key stops all generation.
  Per-account key rotation/monitoring is an operational control, not implemented
  here.
- The worker execution host and database are the concurrency authority; adding
  replicas without raising the 8-global cap does not increase throughput.
- The global 2,000 backlog and per-user 10 backlog are fixed SQL constants. They
  are intentionally not environment-tunable, so a caller cannot raise capacity.
- No automated alert exists for `provider_auth`. Operators must watch dead letters
  and the admin provider check.
- A 1,000-request spike from a **single** user remains capped at 10 unfinished
  requests; that is a product decision, not a bug fix.
