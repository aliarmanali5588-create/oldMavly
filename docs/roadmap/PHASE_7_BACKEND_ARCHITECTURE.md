# Phase 7 — Backend Provisioning and Integration Architecture

This is a design contract over the existing implementation, not a new architecture or a claim that unavailable features are live. Static source audit only.

## 1. Unified backend provisioning lifecycle

```plantuml
@startuml
state "Not configured" as NotConfigured
state "Provisioning" as Provisioning
state "Ready" as Ready
state "Failed" as Failed
state "Recovery" as Recovery
state "Deprovisioning" as Deprovisioning

[*] --> NotConfigured
NotConfigured --> Provisioning : owner request + enrollment + config
Provisioning --> Ready : resource + connection + schema + gateway verified
Provisioning --> Failed : bounded failure
Failed --> Recovery : owner/worker retry with same idempotency key
Recovery --> Ready : verification succeeds
Recovery --> Failed : attempt ceiling or permanent error
Ready --> Deprovisioning : owner deprovision
Ready --> Recovery : health/connection check fails
Deprovisioning --> NotConfigured : provider termination confirmed
@enduml
```

Idempotency and ownership rules:
- One registry row per project incarnation; owner-scoped reads, service-role-only writes.
- Repeated provisioning requests must resolve to the existing row, never create a second paid resource.
- `provisioned` means only "a provider resource exists and Mavly connected once"; it is not `ready`.
- `ready` requires verified connection, verified schema and configured gateway.
- Failure keeps existing resources and rows for retry; no destructive rollback.
- Every write is fenced by owner and lifecycle state; no browser can supply a provider credential.

## 2. Database integration contract

Existing implementation to preserve:
- `src/lib/managed-backend/model.ts` validates a bounded `dataModel` with closed identifier/type allowlists.
- `src/lib/managed-backend/migrations.ts` compiles additive, idempotent steps only.
- `src/lib/managed-backend/runner.ts` applies under advisory lock and reads the schema back.
- `src/lib/app-data/gateway.ts` maps validated resource names to Mavly-authored parameterized SQL.
- `src/lib/app-data/query.ts` binds `owner_id` for user-owned tables.
- Connection URI ciphertext is bound to `(user, project, registry)`.

Rules:
1. No arbitrary SQL from browser code.
2. No credential in project files, model context, browser responses or logs.
3. One project cannot access another project's database.
4. Schema changes are additive; `required` is a gateway input rule, not a NOT NULL rewrite of populated tables.
5. Missing provider credential or migration fails closed.

## 3. Generated application backend contract

Preserve existing public routes:
- `/api/app/v1/apps/{projectId}/data/{resource}` and `/{id}` for CRUD.
- `/api/app/v1/apps/{projectId}/auth/*` for end-user signup/login/logout/session.
- `/api/app/v1/apps/{projectId}/jobs/*` where enabled.

Contract requirements:
- Project id identifies a ready backend; end-user session authorizes user-owned rows.
- Server-only RPC proof, not a Mavly browser session, authorizes gateway calls.
- CORS origin derived from project id.
- Durable rate limits fail closed.
- Errors are stable, redacted and never echo internal exceptions.
- Request tracing uses existing ids; no secret values in logs.

## 4. Integration architecture

Do not add many providers. The smallest reliable foundation is the existing registry pattern:
- Integration registry with per-project connection state and metadata only in owner-facing APIs.
- Connection lifecycle: disconnected → authorizing → connected → revoked/failed.
- Credential handling: server-side encryption, write-only values, AAD binding where available.
- Authorization scopes: explicit, minimal, stored as metadata and checked server-side.
- Revocation: owner-triggered, idempotent, no silent credential retention.
- Per-project permissions: owner scope plus project-scoped RPCs; never global browser access.
- Error handling: classify retryable vs permanent; no unbounded retries.
- Audit logging: structured events with ids and reasons, never secrets.

Existing GitHub App integration is the reference implementation. Customer-owned Supabase OAuth remains retired and unsupported.

## 5. Project isolation and security

- Preserve RLS and owner checks in every new path.
- Preserve server-only secret parsing and no secret exposure through `/api/config` or status routes.
- Generated code executes only in isolated provider sandboxes, never on Mavly hosts.
- Preview sandboxes use disposable source copies and never write back to `project_files`.
- No new direct database access from browser code.

## 6. Implementation sequence for unavailable capabilities

1. Railway PostgreSQL as managed-backend provider: implement provider adapter, migration extending the constraint, and live verification. Not done here.
2. Published generated server runtime for the data API: requires a hosting runtime; not done here.
3. Password reset for generated-app end users: requires an email transport; not done here.
4. Customer-owned infrastructure UI: backend exists; UI can be added only after live verification of migration 62 and credentials.

No migration file was created in Phase 7. No unavailable capability was presented as live.
