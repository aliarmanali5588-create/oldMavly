# Mavly customer router

This Cloudflare Worker routes only an exact, database-authorized
`<project>.mavly.xyz` hostname to the Railway origin stored by the trusted
Railway publish path. It has no Vercel, AWS, shared-hosting, or other fallback.

## Trust and routing boundaries

- `wrangler.jsonc` intentionally has `routes: []`. Deploying the script does not
  intercept existing tenant traffic.
- Mavly attaches one exact `hostname/*` Worker route only after Railway reports
  the deployment, DNS and certificate ready. An existing route assigned to a
  different Worker is a hard conflict.
- Per-project CNAME records become proxied only when
  `MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED` is enabled. With the flag off,
  existing proxy state is preserved and new records remain DNS-only.
- Every request resolves the exact hostname through the narrowly scoped
  `resolve_customer_host_route` RPC. The RPC returns only an active Railway
  mapping. Unknown, inactive, unpublished, deleted and lookup-failure cases do
  not fall through to another provider.
- The Worker builds the upstream URL from the protected route's Railway origin,
  never from request input. The upstream URL hostname is the Railway
  `*.up.railway.app` host, so the subrequest bypasses the tenant's proxied
  hostname and cannot re-enter this Worker route. The HTTP `Host` header and
  `x-forwarded-host` are set from the validated original tenant hostname so
  Railway and the application can select the right tenant. TLS validates the
  Railway origin host; the tenant host is not used as the upstream TLS SNI.
  Path, query, method and body are preserved. Forwarding headers are replaced
  with edge-derived values.
- Upstream redirects are fetched manually, never followed with customer
  cookies or authorization headers. Redirects back to this project's Railway
  origin are rewritten to the public tenant hostname; redirects to a different
  Railway origin are refused. Upstream and downstream responses are marked
  `no-store`.
- Customer-owned domains can be registered and TXT-verified through
  `POST /api/customer-domains`, but are deliberately not routed. Cloudflare
  custom-hostname/SaaS ingress and a safe origin-preserving path must be
  separately configured before that capability can be enabled. Do not remove
  the Worker hostname restriction or point it at a customer-supplied URL.

## Operator prerequisites

1. Apply `supabase/migrations/59_customer_host_routing.sql` after migration 58.
2. Generate a random secret of at least 32 characters. Put the raw value only in
   Vercel as `MAVLY_CUSTOMER_ROUTING_RPC_SECRET`; compute its SHA-256 digest
   locally (for example, pipe the environment value to `shasum -a 256`) and
   insert the digest (not the raw value) into the singleton
   `customer_host_route_settings` row. Do not print or commit the raw value.
3. Configure the Vercel server with:
   - `MAVLY_CLOUDFLARE_DNS_ENABLED=1`
   - `MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED=1` only after the remaining
     prerequisites are met
   - the existing scoped Cloudflare zone/token settings
4. The Cloudflare token needs `Zone:DNS:Edit` and `Workers Routes:Edit` on the
   `mavly.xyz` zone. The Vercel app uses the token only for exact routes and
   Mavly-owned DNS records.
5. In the Cloudflare Worker environment, configure `SUPABASE_URL` and
   `SUPABASE_ANON_KEY` with Mavly's public Supabase URL and anon key. The Worker
   must never receive the service-role key, Railway API token, or RPC secret.

Deploying the Worker is a separate, human-authorized action:

```sh
cd infra/cloudflare/customer-router
npx wrangler secret put SUPABASE_URL
npx wrangler secret put SUPABASE_ANON_KEY
npx wrangler deploy
```

The CLI prompts for values; do not put them in command arguments or shell
history. Deployment does not add a route because the checked-in route list is
empty. The Mavly publish/status path adds exact routes for eligible Railway
projects. Do not add `*.mavly.xyz/*`: that would intercept existing shared
tenant hosts that are not in the Railway route registry.

## Controlled acceptance

Use one disposable owner-controlled project on a deployment with Railway
publishing enabled (leave the optional canary unset or add only that test id).
Before enabling the feature, verify the Worker script is deployed, the Supabase
resolver is available with the anon key, the route-proof hash is provisioned,
and the Cloudflare token can manage both DNS and Worker routes. Then:

1. Publish the project and wait for Railway `SUCCESS`, DNS `VALID`, certificate
   `ISSUED` and Mavly's HTTPS probe to succeed.
2. Confirm the per-project CNAME targets the exact value returned by Railway
   and is proxied; confirm the exact Worker route names
   `<project>.mavly.xyz/*` and the script is `mavly-customer-router`.
3. Confirm an HTTPS request to that host reaches the correct project, preserves
   path/query and `Host`, and does not cache tenant responses.
4. Confirm an unknown, unpublished and deleted host returns a non-cacheable
   404, and a resolver outage returns a non-cacheable 503.
5. Unpublish and confirm the exact Worker route and Mavly-owned DNS records are
   removed. A failed cleanup must remain visible as an error.

No live Worker deployment, DNS mutation, route creation, domain probe, or
customer acceptance has been performed as part of this implementation.

## Human-run Worker tests

The repository's `AGENTS.md` prohibits agents from running automated tests.
The human developer should run the focused test before deploying:

```sh
node --import ./tests/register.mjs --test tests/customer-router.test.ts
```

This Node test suite stubs `fetch`; it checks request construction and failure
handling but is not a Cloudflare runtime test. Before production rollout, use a
disposable Railway service and exact Worker route to verify in Cloudflare that
the outbound TLS connection validates the Railway origin certificate while
Railway receives the original project hostname in the HTTP `Host` header. Keep
the existing `routes: []` configuration and attach only the disposable
`<project>.mavly.xyz/*` route for this acceptance.
