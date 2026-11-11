# Railway customer domains and DNS

**Status: subdomains implemented; customer-owned custom domains NOT implemented.**
No domain was attached, verified or cut over while producing this change.

## Implemented: `<project>.mavly.xyz`

| Step | Behaviour |
|---|---|
| Hostname derivation | Server-derived from the owned, routable project id; reserved labels refused (`src/lib/mavly-hostname.ts`, `src/lib/cloudflare/dns.ts`) |
| Railway attachment | `customDomainAvailable` → `customDomainCreate` |
| Routing record | CNAME, DNS-only (not proxied), comment `mavly-tenant` |
| Ownership record | TXT `_railway-verify.<hostname>` = `railway-verify=<token>` |
| Conflict handling | Re-pointing an existing CNAME to a different target is refused; a foreign record is reported, never overwritten or deleted |
| Unpublish | Deletes only records carrying Mavly's comment; repository, service and database are untouched |
| Readiness | Railway deployment `SUCCESS` **and** every DNS record `VALID` **and** certificate `ISSUED` |

The readiness rule is strict about provider state but does **not** yet perform a
public HTTPS request. A certificate being issued is not proof that the correct
application answers.

## Not implemented: customer-owned custom domains

A customer domain (`www.customer.com`, `customer.com`) needs all of the
following, none of which exists today:

1. **A domain registry** — `(project_id, hostname)` with a uniqueness constraint,
   ownership, verification state, provider domain id and timestamps. Without it a
   hostname could be claimed by two projects.
2. **Ownership proof** — a TXT challenge at the customer's domain, created by the
   customer (or by Mavly if the zone is delegated). A request asking to attach a
   hostname is not proof of ownership.
3. **A DNS-write path the customer actually controls.** Mavly's Cloudflare token
   is scoped to Mavly's own zone. Mavly **cannot** create records in a zone it
   does not host. Two supported models are possible and must be chosen
   explicitly:
   - the customer delegates the domain (or a subdomain) to Mavly's Cloudflare
     account; or
   - the customer creates the CNAME/TXT themselves from instructions Mavly shows.
4. **Apex handling.** An apex (`customer.com`) cannot use a normal CNAME outside
   Cloudflare. With Cloudflare-managed DNS, a flattened CNAME is supported; the
   Cloudflare record writer must be extended to allow an apex record and to
   choose flattening, and it must never touch a zone outside the allowlist.
5. **Punycode/length/reserved-name validation** and rejection of
   `mavly.xyz`, `*.mavly.xyz`, IP literals and single-label hosts.
6. **A public HTTPS probe** that resolves the host, refuses private addresses,
   does not follow cross-host redirects, and compares a project-specific marker
   before the domain is called `ready`.
7. **Safe updates and removal**, authorized by ownership, that never delete a
   record Mavly did not create and never move a hostname between projects
   silently.

## Required READY rule (target)

A hostname is `ready` only when **all** are true:

1. Railway reports the custom domain attached and verified.
2. Every required DNS record is present with the expected value.
3. The certificate is `ISSUED`.
4. A public `https://` request succeeds with a `2xx`/`3xx`.
5. The response comes from the project's own app (project marker present).

Today only 1–3 are checked, and only for `<project>.mavly.xyz`.

## Migration rules

- The previous deployment and its DNS stay live until the new Railway hostname
  passes the full READY rule.
- No global DNS cutover. One hostname at a time.
- A failed cutover restores the previous DNS target; the pre-change records are
  recorded before the change.
- Never delete a provider domain or DNS record as part of an unrelated operation.

## Verification status

- No Cloudflare or Railway domain API call was made.
- The CNAME/TXT logic and the conflict rules are covered only by static
  inspection; tests were not run (`AGENTS.md`).
- Custom domains have no code, no storage and no UI, so nothing may present them
  as available.
