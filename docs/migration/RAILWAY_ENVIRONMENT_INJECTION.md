# Railway customer environment injection

**Status: implemented, opt-in, not live-verified.** Enabled only by
`MAVLY_RAILWAY_RUNTIME_ENV_ENABLED`. Off, publish behaves exactly as before.

## What is implemented

| Capability | State | Where |
|---|---|---|
| Read service variable **names** (values discarded inside the client) | Yes | `listServiceVariableNames` in `src/lib/hosting/railway/client.ts` |
| Create/update service variables (merge, never replace-all) | Yes | `upsertServiceVariables` |
| Delete one variable by name | Yes | `deleteServiceVariable` |
| Inject `NODE_ENV`, `PORT`, `MAVLY_APP_ORIGIN` at publish | Yes, behind the flag | `service.ts` → `runtime-env-sync.ts` |
| Verify the provider retained every planned name | Yes — a second read, not the mutation boolean | `runtime-env-sync.ts` |
| Refuse platform credentials as customer variables | Yes (reserved names + prefixes) | `runtime-env.ts` |
| `DATABASE_URL` injection | Not used by the standard customer publisher; direct database source is refused in favor of the Mavly data gateway | `service.ts` |
| Customer project-secret values | **Not read** — write-only by design | see below |
| Per-service configuration version history | **Not implemented** | — |

The API operations follow Railway's published *Manage Variables with the Public
API* documentation (`variables`, `variableCollectionUpsert`, `variableDelete`).
No mutation was invented, and `replace` is never sent, so a sync cannot delete an
unrelated customer variable.

## Variables

Injected by default:

| Name | Value | Why |
|---|---|---|
| `NODE_ENV` | `production` | A customer service is only ever a production runtime |
| `PORT` | `3000` | The port the generated app must listen on |
| `MAVLY_APP_ORIGIN` | `https://<project>.mavly.xyz` | The app's own public origin |

The low-level planner still validates a database URL for isolated callers, but
the standard customer publish path never supplies one. A project that requires
direct `DATABASE_URL` access is refused; customer application data must use the
managed backend through Mavly's authenticated data gateway.

Never injected (refused even if supplied):

`RAILWAY_*`, `SUPABASE_*`, `NEXT_PUBLIC_SUPABASE_*`, `OPENROUTER_API_KEY`,
`CLOUDFLARE_*`, `CRON_SECRET`, `VERCEL_*`, `E2B_*`, `NEON_*`, every `MAVLY_*`
name, and every Mavly encryption/RPC secret.

## Why project secrets are not injected here

Project secrets are **write-only**: the authenticated role cannot select
`value_ciphertext`, and there is no "read value" API
(`src/lib/hosting/secret-sync.ts`). The only moment a plaintext exists on the
server is the save request. Therefore the correct Railway design is **save-time
write-through**, exactly like the Phase 5 Vercel path — not a batch read at
publish.

Doing that needs two things this change does not add:

1. a Railway env-sync state record (per secret: `awaiting_project` / `synced` /
   `failed` / `revoked`), so a value saved before the service exists can be
   reported truthfully instead of silently lost;
2. the Railway publish path to expose its service id at save time (it already
   persists `railway_service_id` on `project_deployments`, so the join exists).

Until then, a generated app on Railway has **no** access to saved project
secrets. The UI must not claim otherwise.

## Behaviour when enabled

```text
publish
  → service exists (created this attempt or a prior one)
  → plan NODE_ENV / PORT / MAVLY_APP_ORIGIN
  → read existing variable NAMES
  → upsert only the missing names
  → read NAMES again
  → every planned name present?
       yes → deploy the exact commit
       no  → record the publish as an error; previous deployment stays live
```

Fail-closed is deliberate: a service that cannot be proved configured is not
reported as deployed. `variableCollectionUpsert` returning `true` is **not**
treated as proof.

## Security properties

- Values are sent once to Railway and never logged, stored, returned by a route
  or included in an error. Failures report names and a provider failure code.
- The client wrapper discards every returned value immediately; only sorted
  names leave `listServiceVariableNames`.
- The reserved-name rule is a deny list **plus** prefix rules, so a future
  platform variable is covered without editing the list.
- The planner accepts an https origin only; query strings, paths, credentials and
  whitespace are refused.
- Any database URL accepted by the low-level planner must be
  `postgres://`/`postgresql://` with host, database, username and password, and
  cannot contain control characters. This does not make direct database access a
  supported customer publishing path.

## Verification status

- Pure planner rules have unit tests (`tests/railway-runtime-env.test.ts`) and
  were **not executed** while producing this change (`AGENTS.md` forbids
  agent-run checks).
- No live Railway call was made. The GraphQL documents match the published docs
  but have not been exercised against the account.
- No customer service has been published with injection enabled.

## Enablement checklist

1. Apply no new migration — this path adds no database object.
2. Set `MAVLY_RAILWAY_RUNTIME_ENV_ENABLED=true` on Vercel **after** one manual
   test publish with it off.
3. Publish one internal-cohort project; confirm Railway shows the three
   variables and the app still starts.
4. Confirm the publish log contains no value, only the fact that names were
   verified.
5. Roll back by unsetting the flag; existing variables remain on the service and
   must be reviewed manually.
