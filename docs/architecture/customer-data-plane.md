# Customer data plane — network boundaries and request flows

**Status: implemented in code; the public-proxy path is not provider-verified.**

The question this document answers: *which process may open a connection to a
customer application database, and over which network?*

## The two networks

| Network | Who is on it | Can reach `*.railway.internal` |
|---|---|---|
| Railway project network | The customer's application service, its worker service, its PostgreSQL service | **Yes** |
| Vercel (Mavly platform) | The dashboard, the platform API, `/api/app/v1/*` | **No** |

A `railway.internal` name is only resolvable inside the project that owns it.
Anything that tries to connect from Vercel would wait for DNS and time out,
which is why the platform refuses instead.

## Flows

### 1. Generated application → its own database (primary)

```
browser ──▶ https://<project>.mavly.xyz (Railway service)
                │
                └─▶ DATABASE_URL (private) ──▶ <db-service>.railway.internal:5432
```

- `DATABASE_URL` is injected into the customer service at publish time when
  `MAVLY_RAILWAY_RUNTIME_ENV_ENABLED` is on and the project has a database.
- The application's own server code (Next.js route handlers, server actions) is
  the data plane. Nothing about it runs on a Mavly host.
- The generated browser code never receives a credential.

### 2. Mavly platform → customer database (public proxy only)

```
/api/app/v1/apps/<id>/data ──▶ railway_data_gateway_context(rpc hash)
                                  │ returns an encrypted reference
                                  ▼
                            decrypt (server-only key)
                                  │ host is not private?
                                  ▼
                            parameterized SQL over TLS
```

- Enabled only when the database was provisioned with
  `MAVLY_RAILWAY_POSTGRES_INGRESS=public_proxy`, the operator acknowledged the
  TCP-proxy behaviour (`MAVLY_RAILWAY_POSTGRES_PUBLIC_INGRESS_ACK`) and a real
  `select 1` succeeded at provisioning time (otherwise the resource stays
  `provider_unverified` and the RPC does not return it).
- Admission uses `consume_customer_gateway_rate` with the same fixed 240/60/20
  per-minute limits as the managed-backend gateway.
- Every value is parameterized; every user-owned row is bound to the session's
  end-user id, never a client-supplied one.

### 3. Mavly platform → private database

**Refused, deliberately.** `resolveRailwayGatewayProject` returns
`data_plane_unreachable` and the route answers `503`. It does not retry, do not
fall back to another provider and does not pretend the app is offline.

## Boundaries

| Rule | Where enforced |
|---|---|
| No credential in a browser payload | `select` grants exclude reference columns; no route maps them |
| No credential in a log or error | `safeInfraError`, `redactConnectionString` |
| No cross-tenant read | proof-hash RPC + `(project_id, user_id)` re-verification in SQL |
| No private host from Vercel | `platformCanReachHost` in `src/lib/app-data/railway-context.ts` |
| Platform data stays separate | customer databases only ever receive generated-app SQL |

## Known gap

Running Mavly's gateway *inside* each customer's Railway project would remove the
need for public ingress entirely. That requires deploying a Mavly data-plane
service into the customer project, which is **not implemented**. Until then,
`private` projects are served by their own application and the platform gateway
says so.
