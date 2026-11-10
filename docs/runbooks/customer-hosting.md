# Customer hosting runbook (Railway + Cloudflare + private GitHub source)

Use this only after `docs/architecture/hosting-topology.md`'s prerequisites are
met. Nothing in this runbook has been executed against live providers from this
repository.

## 1. Apply the migration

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

## 3. Outside GitHub / Railway / Cloudflare

1. **Railway GitHub App.** Install it on the account that owns the deployment
   repositories and grant it the repositories Mavly creates. Without this,
   Railway cannot read the private source and the publish fails.
2. **GitHub App permission.** `Administration: Read and write` is required to
   create the private repository. Verify in the App settings after any change.
3. **Railway plan.** Confirm the plan's custom-domain limit.
4. **Cloudflare.** Confirm the token cannot read any other zone.

## 4. Smoke test one project

1. Connect the test owner's GitHub account in Mavly.
2. Add the project id to `MAVLY_RAILWAY_PROJECTS`.
3. Publish from the workspace.
4. Expect `deploying` with no live URL. Check:
   - GitHub: a **private** `mavly-app-<hash>` repository exists;
   - `project_deployments.source_commit_sha` equals the repository's HEAD commit;
   - Railway: a project/service exists and the deployment is for that commit;
   - Cloudflare: a CNAME to the Railway target **and** `_railway-verify.<host>`
     TXT exist, both with comment `mavly-tenant`, both unproxied.
5. Poll status until Railway reports `SUCCESS`, all DNS records `VALID` and
   `certificateStatus = ISSUED`. Only then should the row be `ready` and the URL
   appear.

If any step fails, the row records the provider message in `error_message` and
`error_code`. Do not hand-edit the row to `ready`.

## 5. Rollback

`POST /api/vcaas/projects/{projectId}/deployments/rollback` (the existing
authenticated route) rolls the Railway service back to the stored previous
deployment and keeps the hostname.

## 6. Takedown

Unpublish removes the Railway custom domain and the two Cloudflare records, and
marks the mapping unpublished. It does **not** delete the repository, the
Railway service or any source. Delete those manually only if the owner asks.

## 7. Do not

- Do not publish from a repository that is not private.
- Do not point a hostname at an origin that is not the recorded deployment.
- Do not mark a row ready without DNS `VALID` and certificate `ISSUED`.
- Do not remove a project from the cohort to "fix" a failure; an existing
  Railway row keeps the Railway contract by design.
