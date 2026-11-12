# Railway PostgreSQL implementation

**Status: IMPLEMENTED IN CODE — NOT PROVIDER-VERIFIED.**
Neon remains a migration **source** only; new customer databases are Railway
PostgreSQL.

This document replaces the earlier "NOT IMPLEMENTED" note. The provisioning code
now exists; what does not exist is a confirmed live run, because no Railway
credential is present in this environment and `AGENTS.md` forbids agents from
making provider calls.

## What is implemented

| Stage | Code | Notes |
|---|---|---|
| Deterministic names | `buildRailwayDatabaseName`, `buildRailwayDatabaseRole`, `buildRailwayDatabaseServiceName`, `buildRailwayDatabaseProjectName` | Derived from the owned Mavly project id only |
| Pure plan | `planRailwayPostgres` | Validates region, pinned image, volume path, ingress, encryption; returns a password and a private URL without any provider call |
| Project + environment | `ensureProject`, `ensureEnvironment` | Reuses an existing provider project by name |
| Service | `createServiceFromImage` | `db-<10 hex>` service from the pinned image |
| Durable volume | `createVolume` / `listVolumes` | Mounted at `MAVLY_RAILWAY_POSTGRES_VOLUME_PATH`; `PGDATA` points at it |
| Credentials | `generateRailwayDatabasePassword` + `upsertServiceVariables` | 32 CSPRNG bytes; written once, **never read back** |
| Deploy | `deployServiceInstance` + `waitForDeployment` | Bounded 90 s wait for the provider's own `SUCCESS` |
| Ingress | `buildPrivateConnectionUrl` / `buildPublicConnectionUrl` | Private uses `<service>.railway.internal`; public uses the host+port Railway returned from `tcpProxyCreate` |
| Connectivity evidence | `probePostgresConnection` | Real `select 1`; required before `ready` for public ingress |
| Storage | `encryptSecret` + `upsert_customer_railway_resource` | AES-256-GCM reference, key version recorded, owner re-verified in SQL |
| Lifecycle | `getCustomerPostgresStatus`, `rotateCustomerPostgresCredential`, `deleteCustomerPostgres`, `confirmCustomerPostgresReachability` | Rotation replaces the reference; deletion requires `confirmProjectId` and leaves the Railway project in place |
| Cleanup | failure path | Only resources created by the failing call are removed |

## Removed

- `planRailwayDatabaseProvisioning` and `isRailwayDatabaseConnectionReady`, which
  together treated a **fabricated** `db.<name>.railway.app` host as proof of a
  working database. No such host is produced anywhere now.
- The placeholder `environmentId: "pending"` and `serviceId: project.id`
  returns; a resource can only be written `ready` with real provider ids and an
  encrypted reference (enforced in SQL by `upsert_customer_railway_resource`).

## The one remaining gate

`MAVLY_RAILWAY_POSTGRES_PRIMITIVE_VERIFIED` must be set **only after** an
operator confirms, on the live Railway account:

1. `volumeCreate(input: { projectId, environmentId, serviceId, mountPath })`
   exists and mounts a durable volume.
2. `volumeDelete(volumeId)` works.
3. `tcpProxyCreate` (only for public ingress) returns a reachable host+port.

Until then `provisionCustomerPostgres` returns `provider_unverified` with that
exact instruction. It never guesses.

## Readiness semantics

| Ingress | Becomes `ready` when |
|---|---|
| `private` | The customer application reports that it reached this database (`confirmCustomerPostgresReachability`), because the Vercel runtime cannot resolve `*.railway.internal` |
| `public_proxy` | A real `select 1` from the platform runtime succeeds immediately after provisioning |

A `SUCCESS` deployment alone is never `ready`.

## Not verified

- No Railway PostgreSQL service has been created from this repository.
- The volume and TCP-proxy input shapes are unexercised against the live API.
- Rotation has never been run against a running customer database.
- The data API cannot serve a `private` ingress project; see
  `docs/architecture/customer-data-plane.md`.
