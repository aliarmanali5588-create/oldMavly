# Customer hosting runbook (Railway + Cloudflare + private GitHub source)

Use this only after `docs/architecture/hosting-topology.md`'s prerequisites are
met. Nothing in this runbook has been executed against live providers from this
repository.

## 1. Apply the hosting migration

```sql
-- after 53, before enabling Railway publishing
\i supabase/migrations/56_customer_railway_hosting.sql
```

It is additive: new nullable columns and the `railway` provider value. Historical
rows are untouched.

Then apply the lifecycle migration, in this order:

```sql
-- after 56, 59, 60, 62 and 71
\i supabase/migrations/72_customer_hosting_lifecycle.sql
```

It adds `hosting_deployment_attempts`, the provider-operation ledger,
per-domain Railway/DNS/certificate state, the Mavly-owned DNS registry and the
cleanup outbox, plus the fenced RPCs the reconciler uses. It is additive and
non-destructive. It preflights migration 71's
`public.verify_generation_worker_claim(text,text)` and fails with
`MIGRATION_71_REQUIRED` when that private proof is absent.
`select public.hosting_schema_version();` must return `72`.

Apply the forward-only fencing migration only after 75 (and after 72):

```sql
-- after 72, 73, 74 and 75; never rewrite or re-run 72
\i supabase/migrations/76_customer_hosting_fencing_hardening.sql
```

It derives every attempt hostname from the owned project id, clears stale
deployment/domain/DNS/TLS/health evidence when a terminal attempt is reopened for
a retry or rollback, and locks the current deployment mapping before the fenced
result write. `select public.hosting_schema_version();` must then return `76`;
the hosting reconciler and the browser-facing publish, rollback and domain paths
refuse older markers before any provider mutation.

Without migrations 72 and 76, publishing or rolling back a Railway project fails
closed with `HOSTING_SCHEMA_REQUIRED` and custom domains fail with
`DOMAIN_SCHEMA_REQUIRED`.

## 2. Configure the server environment (Vercel only)

| Variable | Notes |
|---|---|
| `MAVLY_RAILWAY_HOSTING_ENABLED=1` | Enables the Railway publish path |
| `RAILWAY_API_TOKEN` | Workspace-scoped control-plane token |
| `RAILWAY_WORKSPACE_ID` | Workspace that will own customer projects |
| `MAVLY_RAILWAY_PROJECTS` | Optional canary restriction: comma-separated Mavly project ids, never `*`; empty/unset = every eligible project |
| `MAVLY_CLOUDFLARE_DNS_ENABLED=1` | Enables DNS writes |
| `CLOUDFLARE_API_TOKEN` | `Zone:DNS:Edit` on the one zone |
| `CLOUDFLARE_ZONE_ID` / `CLOUDFLARE_ZONE_NAME` | The `mavly.xyz` zone |
| `MAVLY_CLOUDFLARE_ALLOWED_ZONES` | Must contain `mavly.xyz` |
| `GITHUB_APP_CLIENT_ID` / `_SECRET` / `GITHUB_OAUTH_REDIRECT_URI` | GitHub App OAuth |
| `MAVLY_INTEGRATION_ENCRYPTION_KEY` | Encrypts the GitHub token |

The Railway token must never be copied into a customer service.

## 3. Configure the managed database path (Vercel only)

For a project whose source uses `/api/app/v1/apps/{projectId}/...`, configure
the managed-backend variables in `docs/ENVIRONMENT_VARIABLES.md`, including the
explicit project cohort, gateway origin, server-only RPC proof, and encryption
key. Apply migrations 30 and 35 before enabling provisioning. Provisioning is
worker-owned and requires the approved Neon plan and configured production
generation worker.

The database, schema, connection, and gateway must all be `ready` before
publishing. The publisher rejects source that references another project's
data API, a mismatched gateway origin, or direct `DATABASE_URL` access. Do not
copy a Neon URI, `DATABASE_URL`, or any platform secret into Railway. The
customer app uses Mavly's HTTPS data API; the Neon credential stays server-side.

## 4. Outside GitHub / Railway / Cloudflare

1. **Railway GitHub App.** Install it on the account that owns the deployment
   repositories and grant it the repositories Mavly creates. Without this,
   Railway cannot read the private source and the publish fails.
2. **GitHub App permission.** `Administration: Read and write` is required to
   create the private repository. Verify in the App settings after any change.
3. **Railway plan.** Confirm the plan's custom-domain limit.
4. **Cloudflare.** Confirm the token cannot read any other zone. DNS-only
   Railway publishing needs `Zone:DNS:Edit`; the opt-in edge router additionally
   needs `Workers Routes:Edit`.

## 5. Smoke test one disposable project

1. Use a disposable project and isolated provider resources. Do not add a
   production customer project to a cohort or use its database.
2. Connect the test owner's GitHub account in Mavly.
3. If the project uses persistent data, confirm its managed backend reports
   `ready` and its data model is present before deploying.
4. Leave `MAVLY_RAILWAY_PROJECTS` unset for a disposable smoke test, or add only the
   disposable project id if a canary restriction is already in use.
5. Publish from the workspace.
6. Expect `deploying` with no live URL. Check:
   - GitHub: a **private** `mavly-app-<hash>` repository exists;
   - `project_deployments.source_commit_sha` equals the repository's HEAD commit;
   - Railway: a project/service exists and the deployment is for that commit;
   - Cloudflare: a CNAME to the Railway target **and** `_railway-verify.<host>`
     TXT exist, both with comment `mavly-tenant`, both unproxied.
7. Poll status until Railway reports `SUCCESS`, all DNS records `VALID`, the
   certificate is `ISSUED`, and an external HTTPS request to the derived
   hostname succeeds (or redirects only within that same HTTPS hostname). Only
   then should the row be `ready` and the URL appear.
8. Open the public application over HTTPS and exercise a real generated
   read/write flow. Confirm the write is visible on a subsequent read through
   the application; do not infer database readiness from a successful Railway
   deployment or root-page response alone.
9. With two disposable test users/projects, verify that Customer A cannot read
   or mutate Customer B's records or credentials.

If any step fails, the request or deployment status records a sanitized error
code and message. Do not hand-edit the row to `ready`.

The public health probe checks reachability only. It does not claim that a
generated API or database write works; those require the real application-level
checks above. The default hostname is derived as `<project-id>.mavly.xyz`; use a
disposable project id and do not point production customer traffic at staging.

## 6. Rollback

`POST /api/vcaas/projects/{projectId}/deployments/rollback` (the existing
authenticated route) rolls the Railway service back to the stored previous
deployment and keeps the hostname. The server refuses an in-flight attempt before
any provider call, reuses the immutable attempt for the target commit, admits the
attempt durably, checkpoints the **new** Railway deployment id returned by the
rollback, and returns `deploying`. No client reports success at that point: the
hosting reconciler must observe Railway `SUCCESS`, every routing record `VALID`,
certificate `ISSUED` and a successful HTTPS probe before it writes `ready`.
A failed rollback terminalizes the attempt with a sanitized code and leaves the
previously recorded provider state intact.

## 7. Takedown

Unpublish removes the Railway custom domain and the two Cloudflare records, and
marks the mapping unpublished. It does **not** delete the repository, the
Railway service or any source. Delete those manually only if the owner asks.

## 8. Do not

- Do not publish from a repository that is not private.
- Do not point a hostname at an origin that is not the recorded deployment.
- Do not mark a row ready without DNS `VALID`, certificate `ISSUED` and a
  successful Mavly HTTPS probe.
- Do not remove a project from the optional canary to "fix" a failure; an
  existing Railway row keeps the Railway contract by design.

## 9. Opt-in exact-host Cloudflare routing

This step is separate from the initial Railway publish and is **off by default**.
Read [the Worker runbook](../../infra/cloudflare/customer-router/README.md)
before enabling it.

1. Apply `supabase/migrations/59_customer_host_routing.sql` after migration 58.
   The route registry is distinct from owner-editable deployment metadata; the
   anonymous resolver returns only an active Railway host mapping.
2. Deploy `infra/cloudflare/customer-router/worker.mjs` as
   `mavly-customer-router` with the Mavly Supabase URL and anon key only. Keep
   `wrangler.jsonc` routes empty.
3. Generate `MAVLY_CUSTOMER_ROUTING_RPC_SECRET` (at least 32 random characters)
   and set it server-side in Vercel. Insert only its SHA-256 digest into the
   singleton `customer_host_route_settings` row.
4. Enable `MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED=1` only after migration,
   Worker deployment and Cloudflare token scopes are confirmed. The publish
   status path verifies the Railway-reported target, ensures the CNAME is
   proxied, creates an exact `<project>.mavly.xyz/*` Worker route, and then
   synchronizes the trusted route mapping.
5. Test one disposable owner-controlled Railway project over HTTPS. Do not add a
   wildcard Worker route: existing shared/legacy tenant hosts must continue to
   follow their current route until individually migrated.

Custom-domain registration and TXT verification use
`POST /api/customer-domains` with `{ "action": "register", "projectId": "...",
"hostname": "www.example.com" }`, followed by the returned TXT record and
`{ "action": "verify", ... }`. Registration is ownership-first: Mavly stores the
`_mavly-verification` challenge and does **not** attach a Railway custom domain
until the customer's TXT proof is verified. Only after Railway returns the exact
CNAME target and `_railway-verify` token does the panel show routing instructions;
a partial provider answer fails closed with `DOMAIN_PROVIDER_INCOMPLETE` instead
of inventing records. `verify` re-proves ownership, and `refresh` re-proves it
again before a hostname may become `live`. A hostname that no longer matches its
Railway custom domain is demoted, not assumed live. While DNS/certificates settle,
the panel calls `{ "action": "poll", "projectId": "..." }`, which re-queries the
provider for the owner's persisted hostnames; one blocked hostname never hides
another's progress. The exact-host Cloudflare Worker is not part of this path.

### Routing rollback

For a single project, first restore the CNAME to DNS-only in the Cloudflare
dashboard and remove only the exact
`<project>.mavly.xyz/*` route assigned to `mavly-customer-router`. Then set
`MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED=0` in Vercel and redeploy. The stored
route row is inert without the Worker route; do not delete or overwrite another
Worker's route. Existing host records and unrelated routes are not changed by
this rollback.

## Reconciler, custom domains and cleanup (migrations 72 and 76)

The Railway worker service runs two independent loops:

| Loop | Route | Claim | Purpose |
|---|---|---|---|
| generation | `/api/internal/generation-worker/tick` | one run | unchanged generation pipeline |
| hosting | `/api/internal/hosting-reconciler/tick` | two attempts + two cleanup jobs | advance deployments and finish teardown |

Both are loopback-only and require `Authorization: Bearer $CRON_SECRET`, a
non-Vercel process and the runtime marker. Hosting claims additionally reuse
migration 71's `MAVLY_GENERATION_WORKER_CLAIM_SECRET` and refuse any worker label
other than `railway-generation-worker`. Migration 76 is a forward-only hardening
after 75: the reconciler tick fails closed unless the hosting schema marker is at
least 76. Expected
logs: `hosting_worker.started`, `hosting_worker.tick_finished` with
`reconcile`/`cleanup` summaries, and `hosting_worker.tick_failed` with a bounded
`reason`. A provider read failure returns the attempt to `retry_wait` with
bounded backoff; it never marks a deployment ready.

`ready` requires ALL of: Railway deployment `SUCCESS`, every routing DNS record
`VALID`, certificate `ISSUED`, and Mavly's own HTTPS probe succeeding. Anything
less stays `deploying`/`verifying_*` and is visible in the workspace phase.
Migration 76 clears stale deployment, domain, DNS, TLS and health evidence when a
terminal attempt is reopened (including a terminal `ready` rollback target),
derives every live URL from the owned project id, and locks the current deployment
mapping before the fenced attempt write so the two rows cannot diverge. The
reconciler additionally rejects a provider deployment whose creation time
predates its own attempt, so evidence from a previous deployment cannot promote a
new attempt to `ready`.

Server-side hosting limits are operational safeguards, not pricing (no plan,
price or credit policy is changed by migration 72):

| Limit | Value | Enforced by |
|---|---|---|
| One attempt per `(project, commit)` | — | unique index + `begin_hosting_attempt` |
| In-flight deployments per owner | 2 other projects | `begin_hosting_attempt` (`53400`) |
| Custom domains per project | 5 | application + `request_customer_custom_domain` (10) |
| Reconcile batch | 2 attempts + 2 cleanup jobs per tick | worker route |
| Attempt deadline / retries | 60 min / 6 | reconciler |
| Cleanup retries | 6, backoff to 30 min | cleanup worker |

**Known ordering residual:** the GitHub commit is created before
`begin_hosting_attempt` because the attempt is keyed by the exact commit SHA. A
capacity or concurrency refusal can therefore leave an unreferenced, immutable
commit in the private repository. Mavly never deploys or reports that commit as
live, and no attempt row exists for it; a durable pre-commit reservation would be
needed to eliminate the side effect entirely.

### Customer-owned domains

The workspace domain panel calls `/api/customer-domains`. Registration first
stores only Mavly's ownership challenge; after the customer proves it, Mavly
attaches the hostname to the project's Railway service and shows the exact
records to add at **their** DNS provider:

- `CNAME <hostname> → <railway target>`
- `TXT _railway-verify.<hostname> = railway-verify=<token>`
- `TXT _mavly-verification.<hostname> = mavly-verification=<token>` (ownership)

Ownership verification needs `MAVLY_CUSTOMER_ROUTING_RPC_SECRET` (≥32 chars) and
migration 59. An apex hostname needs the provider's CNAME flattening/ALIAS
support; DNS forbids a CNAME at the apex. Mavly never writes into the customer's
zone and does not add Cloudflare-for-SaaS.

### Unpublish and deletion

- **Unpublish** removes the Railway custom domain, the Mavly-owned CNAME/TXT and
the optional edge route, and enqueues an idempotent cleanup job. The private
repository, the Railway service and the source are preserved.
- **Project deletion** enqueues a `delete` cleanup job first (snapshotting the
provider ids), takes the hostname offline synchronously, then deletes the project
row. The worker removes the Railway service and project. The GitHub repository is
never deleted.
- A cleanup job that cannot be queued blocks deletion with
`HOSTING_CLEANUP_UNAVAILABLE`, so no untracked live site is left behind.

### Rollback

- Application rollback: deploy the previous build through the durable attempt
  described in section 6. It returns `deploying`, never an instant success.
  Attempts and cleanup jobs are durable; reconciliation resumes from the database,
  not from an open tab.
- Database rollback: migrations 72 and 76 are additive/forward-only. Leaving them
  applied with the previous application version is safe, but a worker that expects
  the 76 fencing guarantees must be paired with migration 76; older workers see
  the marker only through the reconciler route's fail-closed preflight.
