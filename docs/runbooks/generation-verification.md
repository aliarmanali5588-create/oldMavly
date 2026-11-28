# Generation verification runbook (human-run)

This is the executable companion to
`docs/architecture/generation-reliability-audit.md`. It is written for the human
developer because `AGENTS.md` reserves every automated check, migration and live
probe for them. Nothing in this file has been executed by an agent.

Use a **disposable non-production** Supabase project (and, if possible, a separate
Vercel preview/production-like target). Never run the synthetic queue or the load
checks against production.

## 0. Preconditions

- [ ] `OPENROUTER_API_KEY` configured independently in each runtime that needs it;
      the Railway credential is authoritative for production source generation.
- [ ] A disposable non-production database with migrations through `68` applied.
- [ ] A mock or low-cost model configuration for the synthetic queue run (do not
      point 1,000 synthetic jobs at a paid model).
- [ ] The new build deployed to a non-production host; the Railway worker running
      the same commit. Confirm its authenticated provider-check diagnostic reports
      exact `deepseek/deepseek-v4.1-flash` model-list availability.

## 1. Automated gates

```bash
npm test
npx tsc --noEmit
npx tsc --noEmit --noUnusedLocals --noUnusedParameters
npm run lint
npm run build
```

New test files that must be present and passing:

- `tests/provider-credentials.test.ts`
- `tests/provider-worker-diagnostic.test.ts`
- `tests/generation-user-errors.test.ts`
- `tests/generation-queue-capacity-migration.test.ts`
- `tests/generation-scheduler-refill.test.ts`
- updated `tests/api-access.test.ts`, `tests/generation-worker-route.test.ts`

Record the exact command and result. Do not treat “no output” as a pass.

## 2. Migration 63 preflight and apply

Read-only first:

```sql
select version, name, inserted_at
from supabase_migrations.schema_migrations
order by version desc
limit 10;

select
  to_regprocedure('public.create_generation_job(text,text,text,text,text)') as admission,
  to_regprocedure('public.claim_generation_job(text,integer,text[])') as claim,
  to_regprocedure('public.generation_queue_schema_version()') as queue_marker;

select public.generation_worker_schema_version();
```

Expected before applying: no `63` row, `queue_marker` is `null`. The worker marker
must still be `32` (or higher). If `63` is already recorded, **do not re-run**.

Apply to the disposable database:

```bash
psql "$NON_PRODUCTION_DATABASE_URL" \
  -f supabase/migrations/63_generation_queue_capacity.sql
```

⚠️ `origin/feat/aws-frontend-hosting-staging` is an **unmerged** branch whose
`55`–`66` migrations are unrelated and reuse the same version numbers (`63` is
`63_vercel_customer_frontend_hosting.sql` there). Never merge it by version
number, and never apply a file from it while `main`'s `63` is present. Migration
68 in this worktree is a separate, additive model-verification migration; do not
apply it to production without the normal approval.

Post-apply:

```sql
select public.generation_queue_schema_version();   -- 63
select public.generation_worker_schema_version();  -- 71 or newer for Railway claims
```

If the functions exist but the marker does not, the schema was hand-modified;
stop and reconcile before applying anything.

## 3. Host-side provider authentication

The admin health page runs on Vercel. It does not prove the Railway worker’s key,
and the internal worker diagnostic now refuses every Vercel process. After the
new build is deployed, call the diagnostic **only on the Railway worker**.

A route under `src/app/api/` is served by the Next.js process, not by the
worker’s own HTTP server. Two registrations exist and either proves the worker:

- the supervisor registers the exact `GET /provider-check` path next to
  `/health` and proxies it to the loopback route with the worker’s own
  environment;
- the loopback Next app serves
  `/api/internal/generation-worker/provider-check` directly.

Both require `Authorization: Bearer $CRON_SECRET` (constant-time comparison) and
return no key material.

### Railway worker

From the worker’s public/health port:

```bash
curl -sS -H "Authorization: Bearer $CRON_SECRET" \
  "https://<railway-worker-host>/provider-check?expectFingerprint=sha256:564d9db6458f"
```

or from inside the service:

```bash
curl -sS -H "Authorization: Bearer $CRON_SECRET" \
  "http://127.0.0.1:${PORT:-8080}/provider-check?expectFingerprint=sha256:564d9db6458f"

curl -sS -H "Authorization: Bearer $CRON_SECRET" \
  "http://127.0.0.1:${MAVLY_WORKER_INTERNAL_PORT:-3100}/api/internal/generation-worker/provider-check?expectFingerprint=sha256:564d9db6458f"
```

`sha256:564d9db6458f` is the operator-provided value associated with the
investigated `User not found` report; substitute another separately verified
fingerprint for a different incident. `/provider-check` returns
`503 NEXT_NOT_READY` until the loopback app has answered. It returns
`401 UNAUTHORIZED` from every Vercel process, including Vercel Production.

Check:

- `data.runtime.kind` = `railway`, with a non-null `data.runtime.identity`;
- `data.credential.present` = `true`;
- `data.credential.state` = `configured`;
- `data.credential.fingerprint` = `sha256:564d9db6458f` and
  `data.fingerprintMatches` = `true`;
- `data.check.status` = `valid`;
- `data.modelAccess.status` shows the exact `deepseek/deepseek-v4.1-flash` model
  available on the Railway account.

A matching fingerprint only proves the **same value** is deployed. It does not
prove authentication or paid completions; only `check.status = valid` proves the
non-billable key check passed.

Read `data.check` and `data.modelAccess` together — they answer different
questions and their combination names the actual problem:

| `check.status` | `modelAccess.status` | `modelAccess.httpStatus` | Meaning |
| --- | --- | --- | --- |
| `valid` | `available` | `200` | Ready. This is the only combination that authorizes a controlled generation. |
| `valid` | `unauthorized` | `403` | The key authenticates but is not permitted to list this account's models. Do not rotate the key; fix its scope/permission. |
| `valid` | `unavailable` | `200` | The key works but this account's catalog does not contain `deepseek/deepseek-v4.1-flash`. |
| `unauthorized` | `unauthorized` | `401` | The runtime's credential is missing, invalid, revoked or belongs to another account. Rotate `OPENROUTER_API_KEY` on the Railway service. |
| `rate_limited` | `rate_limited` | `429` | A provider limit, not a credential problem. Retry later. |
| `unreachable` | `unreachable` | `null` | OpenRouter could not be reached. A network/egress problem, not a key problem. |

The worker's own `generation.worker_unavailable` event carries the same
information when it fails before a claim:

```json
{
  "event": "generation.worker_unavailable",
  "reason": "engineering_model_unverified",
  "providerStatus": "unauthorized",
  "providerHttpStatus": 401
}
```

`providerHttpStatus` is what separates `401` (rotate the credential) from `403`
(fix its permission). Neither is fixed by redeploying the unchanged value.

If `data.check.status` is `unauthorized` with `httpStatus` `401`, the key is still
rejected. Do not run the controlled generation.

## 4. One controlled real generation

Only after section 3 reports `valid` on the executing host.

1. Sign in with a disposable non-production account.
2. Create a **website** project and submit one small prompt.
3. Record the `project_runs` row: it must move `queued → validating →
   generating → completed`, `status = done`.
4. Confirm the Railway worker logs one claim/tick for this run.
5. Confirm `project_files` contains a non-empty source tree and
   `preview.html` passes the preview-document check.
6. Open the workspace preview and confirm it renders; the preview must not be a
   blank success.
7. Confirm the credit account/ledger: reservation taken at admission, settled on
   completion, no double charge on resume.
8. Confirm one restore point/snapshot exists for the completed run.

Repeat with 2–3 representative prompts (landing page, dashboard, catalog). Record
success/failure and the reason for each.

**A 200 from OpenRouter is not success.** The generated website must load from
the saved preview and the files must be persisted.

## 5. Synthetic queue matrix

Use the disposable database and a mock/cheap model. Record each result.

| Test | Expected |
|---|---|
| One user creates 10 unfinished jobs | 10 accepted |
| Same user submits the 11th | `rate_limited`, scope `user`, clear 429 copy |
| 100 users × 10 jobs | 1,000 accepted, no rows lost |
| Global backlog at 2,000 | 2,001st refused with scope `global` |
| 20 ready worker jobs | at most 8 rows in `validating/generating/retrying` |
| One user with 5 ready jobs | at most 2 of that user’s rows executing |
| FIFO | oldest `enqueued_at` claimed first |
| Duplicate `clientRequestId` | same project/run, no second job or charge |
| Worker restart mid-run | lease expires, run recovers, checkpoints reused |
| Resume a failed run | no duplicate job, no double charge |
| Drain to empty | every accepted run reaches a terminal stage |

Useful invariant query while the queue is under load:

```sql
select count(*) as executing
from public.project_runs
where finished_at is null
  and stage in ('validating', 'generating', 'retrying');

select p.user_id, count(*) as executing
from public.project_runs r
join public.projects p on p.project_id = r.project_id
where r.finished_at is null
  and r.stage in ('validating', 'generating', 'retrying')
group by p.user_id
order by executing desc
limit 5;
```

Assert the first is **never > 8** and every row of the second is **never > 2**.
Poll during the run; one snapshot is not proof.

### Notes for 1,000 synthetic jobs

The per-user backlog is 10, so 1,000 queued jobs require at least **100 distinct
users**. This is intentional. A single user submitting 1,000 jobs is refused at
the 11th and that is not a bug.

Do not run 1,000 paid provider calls. Point the synthetic cohort at a mock or
disable the provider call at the generation boundary while keeping admission,
claim, lease, checkpoint and settlement real.

## 6. Evidence to return

Fill this in from actual command output, not from expectation:

```
npm test:                         <pass/fail + counts>
npx tsc --noEmit:                 <pass/fail>
noUnusedLocals/Parameters:        <pass/fail>
npm run lint:                     <pass/fail>
npm run build:                    <pass/fail + warnings>
migration 63 preflight:           <recorded / not recorded>
migration 63 apply (non-prod):    <pass/fail>
Railway fingerprint:              <sha256:…>
Vercel fingerprint:               <sha256:…>
Railway check.status:             <valid/…>
Vercel check.status:              <valid/…>
controlled generation 1:          <pass/fail + reason>
controlled generation 2:          <pass/fail + reason>
controlled generation 3:          <pass/fail + reason>
max observed executing (global):  <number>
max observed executing (user):    <number>
1,000-job admission:              <accepted / refused at>
duplicate submission:             <same run? yes/no>
worker restart recovery:          <pass/fail>
queue drain:                      <pass/fail + duration>
credit settlement:                <pass/fail + evidence>
worker boot (logs):               <generation_worker.started / error>
GET /health:                      <200 healthy>
GET /provider-check:              <200 + data.check.status>
```

Until that table is filled from real output, the honest status is **implemented
and statically reviewed, not verified**.
