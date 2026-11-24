# Customer migration status

**Overall: 0 customers migrated. 0 verified. 0 blocked per customer because no
customer could be inventoried.**

Capability status since the last revision:

| Capability | Status |
|---|---|
| Generation worker executes on Railway | code complete, **not deployed** |
| Customer runtime env injection (`NODE_ENV`/`PORT`/`MAVLY_APP_ORIGIN`) | **implemented, opt-in, not live-verified** |
| Railway PostgreSQL provisioning | **not implemented** — provider capability unverified |
| Neon → Railway data migration | **not started** |
| Customer worker services | **not implemented** — no generated-app worker contract |
| Customer-owned custom domains | **not implemented** |
| `<project>.mavly.xyz` domains | implemented, not live-verified |
| Legacy provider retirement | **not started** — requires Gate 5 |

This page is the single source of truth for migration progress. It must not claim
a customer is migrated until that customer's row is backed by provider evidence
and a completed acceptance checklist.

## Gate tracker

| Gate | Requirement | State |
|---|---|---|
| 1 | Complete production inventory (`PRODUCTION_INFRASTRUCTURE_INVENTORY.md`) | **BLOCKED** — no provider credentials |
| 2 | Backups, Railway capacity, credentials, database readiness verified | **BLOCKED** — no provider access; Railway PostgreSQL unimplemented |
| 3 | Railway hosting + database infrastructure implemented and tested | **PARTIAL** — publishing and opt-in runtime env injection exist; PostgreSQL provisioning, worker services and custom domains do not; nothing live-tested |
| 4 | Generation worker migrated with single-consumer guarantees | **IMPLEMENTED, NOT DEPLOYED** — code + runbook complete; no Railway deploy or live tick |
| 5 | Customers migrated individually before DNS cutover | **NOT STARTED** |
| 6 | Legacy Vercel customer hosting / Neon dependencies retired | **NOT STARTED** — must not begin before Gate 5 |
| 7 | End-to-end verification | **NOT STARTED** |

## Per-customer status

| Project id | Provider now | Target | DB | Domain | Cutover | Verification | Notes |
|---|---|---|---|---|---|---|---|
| *(none collected)* | — | Railway | Railway PostgreSQL (unimplemented) | Cloudflare → Railway | — | — | — |

Statuses allowed: `NOT_STARTED`, `INVENTORIED`, `BLOCKED`, `DEPLOYED`,
`VERIFIED`, `ROLLED_BACK`. Only `VERIFIED` means the customer is migrated, and it
requires every item in the checklist below.

## Per-customer acceptance checklist

- [ ] Inventory row complete and evidence-linked.
- [ ] Source repository private, owned by the customer's account, exact commit SHA
      recorded.
- [ ] Database backup taken **and restore verified** into a scratch instance.
- [ ] Railway service deploys that exact commit and reports SUCCESS.
- [ ] Frontend homepage loads over HTTPS with the expected content.
- [ ] Application routes resolve (no 404 regression).
- [ ] Assets load.
- [ ] APIs/backend respond as before.
- [ ] Authentication works.
- [ ] Database reads **and writes** work through the expected path.
- [ ] Workers/scheduled jobs execute (if the app has them).
- [ ] Cloudflare CNAME and TXT are VALID; certificate ISSUED.
- [ ] Public HTTPS reachable on the final hostname.
- [ ] No cross-tenant access: another project's data/endpoints refuse.
- [ ] Previous deployment and previous database retained for the rollback window.
- [ ] Rollback rehearsed (or explicitly accepted as untested by the operator).

## Blocked production operations

These require credentials and/or provider access that this environment does not
have. They were **not** performed and must not be reported as done:

1. Read-only inventory of Railway, Vercel, Neon, Cloudflare, GitHub and Supabase.
2. Creating Railway PostgreSQL instances.
3. Dumping/restoring any customer database.
4. Injecting `DATABASE_URL` into a customer Railway service.
5. Migrating any customer deployment or DNS record.
6. Retiring customer Vercel hosting flags/credentials from provider dashboards.
7. Removing Neon credentials from provider dashboards.
8. Decommissioning any Neon database.
9. Deploying the new generation worker and running a live tick.
10. Any production build/deploy of Mavly itself.

## Unverified production conditions

- Whether any customer is currently on Vercel static, Phase 5 full-stack, shared
  tenant hosting, Railway, or none.
- Whether Railway's GitHub App is installed on each repository owner.
- Whether the Cloudflare zone/token can write the required records.
- Whether any Railway plan limit blocks custom domains or replicas.
- Whether Neon Agent Plan approval (and therefore managed backends) is active.
- Whether the existing generation worker is running, paused, or mid-drain.
- Whether any DNS cutover would collide with a wildcard record.

## Rollback and recovery status

| Area | Rollback available? |
|---|---|
| Generation worker | **Operational only** — restart or scale the single Railway service; no Vercel/AWS/Render execution fallback exists, and leases/checkpoints recover on resume |
| Customer hosting | Yes per project — previous Railway deployment id is stored; a Vercel/shared row is not modified by a failed Railway attempt |
| Customer database | **Not yet applicable** — no migration performed; no provider change exists |
| Mavly platform | Unchanged — still Vercel + Supabase |

## Legacy retirement rules

- Do not remove the customer Vercel publish path while any project still has an
  active Vercel deployment or rollback record inside its retention window.
- Do not remove Neon provisioning while any `project_managed_backends` row points
  at Neon.
- Do not delete any Neon database, Railway service, repository or DNS record as
  part of this migration without a verified backup and an explicit operator
  decision.

## Final acceptance checklist (from the approved target)

| Component | Target | Current codebase |
|---|---|---|
| Mavly frontend / dashboard / admin / platform APIs | Vercel | Vercel ✓ |
| Customer frontend / backend / APIs / workers | Railway | Publish path ✓; worker lifecycle ✗; env injection ✗ |
| Customer PostgreSQL | Railway | Neon only ✗ |
| Customer subdomains / custom domains | Cloudflare → Railway | Subdomains ✓; custom domains ✗ |
| Mavly generation worker | Railway | Runtime mode implemented ✓; not deployed |
| Mavly platform database / queue | Supabase | ✓ |
| Customer database provisioning | Railway | ✗ |
| AWS dependency | None | ✓ none |
| Customer Vercel hosting | None active | Preserved but disabled; retirement pending Gate 5 |
| Customer Neon database dependency | None | ✗ still the only provider |
