# Railway customer domains and DNS

**Status: Railway subdomains and customer-owned domains are implemented in source
but not live-verified.** Customer domains attach directly to the project's own
Railway service; no Cloudflare-for-SaaS/custom-host ingress is implied. The exact
Cloudflare Worker remains opt-in and off by default. No domain was attached,
verified or cut over while producing this change.

## Implemented: `<project>.mavly.xyz`

| Step | Behaviour |
|---|---|
| Hostname derivation | Server-derived from the owned, routable project id; reserved labels refused (`src/lib/mavly-hostname.ts`, `src/lib/cloudflare/dns.ts`) |
| Railway attachment | `customDomainAvailable` → `customDomainCreate` |
| Routing record | Railway-returned CNAME target, comment `mavly-tenant`; DNS-only by default and proxied only with the separate routing flag |
| Ownership record | TXT `_railway-verify.<hostname>` = `railway-verify=<token>` |
| Conflict handling | Re-pointing an existing CNAME to a different target is refused; a foreign record is reported, never overwritten or deleted |
| Unpublish | Deletes only records carrying Mavly's comment; repository, service and database are untouched |
| Readiness | Railway deployment `SUCCESS` **and** every DNS record `VALID` **and** certificate `ISSUED` **and** Mavly's own HTTPS probe succeeding; the opt-in edge route is synchronized separately |

A certificate being issued is not proof that the correct application answers, so
a root response alone never promotes a row to `ready`.

## Customer-owned custom domains

A customer domain (`www.customer.com`, `customer.com`) can be registered,
owner-verified and attached directly to the project's own Railway service:

1. **Registry and ownership proof.** Migration 59 and the authenticated
   `POST /api/customer-domains` API store the
   `_mavly-verification.<hostname>` TXT with value
   `mavly-verification=<token>`. Registration is ownership-first: Mavly does not
   attach a Railway custom domain until `action=verify` re-proves the customer's
   TXT through a fixed Cloudflare DNS-over-HTTPS endpoint. Removal deletes the
   owner-scoped mapping, not records in the customer's zone.
2. **Exact provider instructions.** Mavly does not write the customer's zone.
   Once Railway returns both the CNAME target and `_railway-verify` token, the
   panel shows the exact CNAME and TXT records for the customer to add. A
   partial provider answer fails closed with `DOMAIN_PROVIDER_INCOMPLETE`; no
   target is guessed. `refresh` re-proves ownership before a hostname may become
   `live`, and a Railway hostname mismatch demotes a previously live row.
3. **Railway origin routing.** The hostname is attached to the deployment row's
   server-recorded Railway service, never to a browser-supplied service. Railway
   DNS and certificate state are read from the provider and checked by the
   hosting reconciler; the opt-in exact-host Worker is not part of this path.
4. **Apex handling.** An apex (`customer.com`) cannot use a normal CNAME. The
   panel says so and suggests `www.<hostname>`; serving the apex itself needs the
   customer's provider-specific ALIAS/flattening support.
5. **Validation.** Hosts are normalized and bounded, and `mavly.xyz`,
   `*.mavly.xyz`, IP literals, ports, paths and single-label hosts are refused.
6. **Public HTTPS probe.** The reconciler resolves and probes the host, refuses
   private addresses and cross-host redirects, and never marks a domain live
   before that probe succeeds.
7. **Safe updates and removal.** Writes are owner-checked, never delete a record
   Mavly did not create, and never move a hostname between projects silently.
   The domain panel polls the provider through the authenticated `poll` action
   while DNS or certificates are still settling.

## Required READY rule (target)

A hostname is `ready` only when **all** are true:

1. Railway reports the custom domain attached and verified.
2. Every required DNS record is present with the expected value.
3. The certificate is `ISSUED`.
4. A public `https://` request succeeds with a `2xx`/`3xx`.
5. The response comes from the project's own app (project marker present).

For `<project>.mavly.xyz`, the reconciler checks all four facts. The opt-in edge
mapping adds a database-backed exact hostname lookup; it is not required for the
direct Railway route.

## Migration rules

- The previous deployment and its DNS stay live until the new Railway hostname
  passes the full READY rule.
- No global DNS cutover. One hostname at a time.
- A failed cutover restores the previous DNS target; the pre-change records are
  recorded before the change.
- Never delete a provider domain or DNS record as part of an unrelated operation.

## Verification status

- No Cloudflare or Railway domain API call was made.
- The CNAME/TXT logic, conflict rules and forward-only migration-76 fencing are
  covered by static inspection and pure tests; automated checks were not run
  (`AGENTS.md`).
- The custom-domain registration/verification API, storage and workspace panel
  are implemented; no Cloudflare-for-SaaS ingress is assumed, and no customer
  custom domain has been verified live.
