# Railway customer domains and DNS

**Status: Railway subdomains and opt-in exact-host Cloudflare routing are
implemented in source but not live-verified. Customer-owned domains can be
registered and TXT-verified; Cloudflare ingress/routing is still a blocker.**
No domain was attached, verified or cut over while producing this change.

## Implemented: `<project>.mavly.xyz`

| Step | Behaviour |
|---|---|
| Hostname derivation | Server-derived from the owned, routable project id; reserved labels refused (`src/lib/mavly-hostname.ts`, `src/lib/cloudflare/dns.ts`) |
| Railway attachment | `customDomainAvailable` → `customDomainCreate` |
| Routing record | Railway-returned CNAME target, comment `mavly-tenant`; DNS-only by default and proxied only with the separate routing flag |
| Ownership record | TXT `_railway-verify.<hostname>` = `railway-verify=<token>` |
| Conflict handling | Re-pointing an existing CNAME to a different target is refused; a foreign record is reported, never overwritten or deleted |
| Unpublish | Deletes only records carrying Mavly's comment; repository, service and database are untouched |
| Readiness | Railway deployment `SUCCESS` **and** every DNS record `VALID` **and** certificate `ISSUED`; edge route is separately synchronized when opted in |

The readiness rule is strict about provider state but does **not** yet perform a
public HTTPS request. A certificate being issued is not proof that the correct
application answers.

## Customer-owned custom domains: verification only

A customer domain (`www.customer.com`, `customer.com`) can be registered and
owner-verified, but cannot yet serve traffic. The minimum owner-verification
path is implemented; the ingress and Railway attachment requirements below
remain blockers:

1. **Registry and ownership proof are implemented** by migration 59 and the
   authenticated `POST /api/customer-domains` API. The migration and
   `MAVLY_CUSTOMER_ROUTING_RPC_SECRET` must be configured; the edge-routing
   feature flag can remain off. A registration returns
   `_mavly-verification.<hostname>` TXT with value
   `mavly-verification=<token>`; `action=verify` checks it through a fixed
   Cloudflare DNS-over-HTTPS endpoint. Removal deletes the owner-scoped mapping,
   not DNS records in the customer's zone.
2. **Cloudflare ingress and origin routing are NOT implemented.** The current
   Worker intentionally rejects non-`mavly.xyz` hosts. A custom hostname is
   reported as verified but `awaiting_cloudflare_custom_hostname_ingress`; it is
   not live and must not be shown as deployed. The exact Cloudflare for SaaS or
   delegated-zone configuration and target must be established from the real
   account before this can change.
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
5. **Provider attachment and safe origin routing.** Railway attachment,
   certificate verification, and an HTTPS test tied to the correct app are
   still required. Do not fetch a customer-controlled URL from the Worker; that
   would create an SSRF/open-proxy path. The current deployment row's Railway
   identifiers are owner-writable metadata, so the authenticated domain API
   must not use them to call Railway. A future attachment flow needs a
   server-owned, provider-verified project/service binding before it can create
   Railway domains or publish an origin mapping.
6. **Punycode/length/reserved-name validation** and rejection of
   `mavly.xyz`, `*.mavly.xyz`, IP literals and single-label hosts.
7. **A public HTTPS probe** that resolves the host, refuses private addresses,
   does not follow cross-host redirects, and compares a project-specific marker
   before the domain is called `ready`.
8. **Safe updates and removal**, authorized by ownership, that never delete a
   record Mavly did not create and never move a hostname between projects
   silently.

## Required READY rule (target)

A hostname is `ready` only when **all** are true:

1. Railway reports the custom domain attached and verified.
2. Every required DNS record is present with the expected value.
3. The certificate is `ISSUED`.
4. A public `https://` request succeeds with a `2xx`/`3xx`.
5. The response comes from the project's own app (project marker present).

For `<project>.mavly.xyz`, provider checks cover items 1–3. The edge mapping
adds a database-backed exact hostname lookup, but a live HTTPS response has not
been verified.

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
- The custom-domain registration/verification API and storage are implemented;
  no UI is provided, custom-host ingress is not configured, and no customer
  custom domain is live.
