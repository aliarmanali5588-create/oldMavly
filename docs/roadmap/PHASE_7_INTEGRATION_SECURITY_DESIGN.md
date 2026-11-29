# Phase 7 — Integration Security Design

Static design contract. No integration provider was added, no secret value was read, and no live authorization flow was exercised.

## Registry and lifecycle

```plantuml
@startuml
state "Disconnected" as Disconnected
state "Authorizing" as Authorizing
state "Connected" as Connected
state "Failed" as Failed
state "Revoked" as Revoked

[*] --> Disconnected
Disconnected --> Authorizing : owner starts OAuth / install
Authorizing --> Connected : callback verified + scopes stored
Authorizing --> Failed : invalid state, denied scope, provider error
Failed --> Authorizing : bounded owner retry
Connected --> Revoked : owner revokes or provider token invalid
Connected --> Failed : refresh/authorization failure
Revoked --> Authorizing : owner reconnects
@enduml
```

## Rules

1. Owner-scoped registry rows; owner reads metadata only.
2. Credentials encrypted server-side; values never returned by owner-facing APIs.
3. Scopes stored as metadata and checked at call time, not only at connect time.
4. Revocation is idempotent and removes usable credentials; historical audit rows may remain.
5. Per-project permissions are explicit; no global browser token can act across projects.
6. Errors are classified and redacted; no token, code, key or full URL in logs.
7. Audit events use existing structured event fields and include project/integration ids and reason codes.
8. Retry only transient provider failures within an existing ceiling; no retry storms.

## Existing reference points

- GitHub App user-to-server tokens: connect, push, import (`MAVLY_CLEAN_BASELINE.md:56`).
- Project secrets: write-only AES-256-GCM with AAD binding (`src/lib/project-secrets/*`).
- Backend provider registry: owner-select-only rows, all writes through fenced RPCs (`39_backend_providers.sql:391-408`, `48_backend_selection_authority.sql:431-435`).
- Customer infrastructure: service-role-only fenced RPCs, owner-readable metadata only (`62_customer_infrastructure_corrections.sql:246-248,315-317,447-462`).

## Explicitly unsupported

- Customer-owned Supabase account/project OAuth connection is retired (`AGENTS.md:13,537-539`).
- No new hosted builder backend or model provider may be added.
- No integration may expose database credentials or arbitrary SQL to browser code.
