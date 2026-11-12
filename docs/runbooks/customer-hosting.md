# Customer hosting runbook (Railway + Cloudflare + private GitHub source)

Use this only after `docs/architecture/hosting-topology.md`'s prerequisites are
met. Nothing in this runbook has been executed against live providers from this
repository.

## 1. Apply the hosting migration

```sql
-- after 53, before enabling the cohort
\i supabase/migrations/56_customer_railway_hosting.sql
```

It is additive: new nullable columns and the `railway` provider value. Historical
rows are untouched.

## 2. Configure the server environment (Vercel only)

| Variable | Notes |
|---|---|
| `MAVLY_RAILWAY_HOSTING_ENABLED=1` | Enables the Railway publish path |
| `RAILWAY_API_TOKEN` | Workspace-scoped control-plane token |
| `RAILWAY_WORKSPACE_ID` | Workspace that will own customer projects |
| `MAVLY_RAILWAY_PROJECTS` | Explicit Mavly project ids, comma-separated, never `*` |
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
4. Add only the disposable project id to `MAVLY_RAILWAY_PROJECTS`.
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
deployment and keeps the hostname.

## 7. Takedown

Unpublish removes the Railway custom domain and the two Cloudflare records, and
marks the mapping unpublished. It does **not** delete the repository, the
Railway service or any source. Delete those manually only if the owner asks.

## 8. Do not

- Do not publish from a repository that is not private.
- Do not point a hostname at an origin that is not the recorded deployment.
- Do not mark a row ready without DNS `VALID` and certificate `ISSUED`.
- Do not remove a project from the cohort to "fix" a failure; an existing
  Railway row keeps the Railway contract by design.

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
`{ "action": "verify", ... }`. The verification response explicitly says
`awaiting_cloudflare_custom_hostname_ingress`: a verified custom hostname is not
live. Do not point it at a guessed CNAME or remove the Worker host restriction.
Cloudflare for SaaS/custom-host ingress is an external prerequisite and no
account-specific target is assumed here.

### Routing rollback

For a single project, first restore the CNAME to DNS-only in the Cloudflare
dashboard and remove only the exact
`<project>.mavly.xyz/*` route assigned to `mavly-customer-router`. Then set
`MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED=0` in Vercel and redeploy. The stored
route row is inert without the Worker route; do not delete or overwrite another
Worker's route. Existing host records and unrelated routes are not changed by
this rollback.
