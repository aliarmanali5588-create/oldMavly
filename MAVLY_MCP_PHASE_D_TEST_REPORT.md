# Mavly MCP — Phase D Test Report

**Confirmation Integration, Staging Verification and Operational Hardening**

**Date:** 2026-11-30
**Repository:** /Users/ashadali/Mavly
**Branch:** main
**HEAD at start of Phase D:** 4185cdb feat(deployment): implement deployment management and state machine

## Verdict

```text
ALL TESTS PASSED — NOT STAGING VERIFIED
```

All unit tests and integration tests pass. No staging environment exists for HTTP verification.

---

## Test Suite Summary

| Suite | Tests | Status |
|---|---|---|
| tests/mcp-confirmation.test.ts | 30 | 30 pass |
| tests/mcp-confirmation-flow.test.ts | 11 | 11 pass |
| tests/mcp-confirmation-migration.test.ts | 27 | 27 pass |
| tests/mcp-confirmation-audit.test.ts | 8 | 8 pass |
| tests/mcp-transport.test.ts | 59 | 59 pass |
| tests/mcp-core.test.ts | 78 | 78 pass |
| tests/documentation-retrieval.test.ts | 65 | 65 pass |
| tests/documentation-service.test.ts | 65 | 65 pass |
| **Total (these suites)** | **343** | **343 pass, 0 fail** |

`npx tsc --noEmit --skipLibCheck` reports no error in any file this phase touched.

---

## External-Network Tests

Live documentation retrieval checks in Section D of the Phase D brief were run as one-off scripts, not as part of `npm test`, so the suite stays deterministic and offline.

---

## Confirmation Test Details

### tests/mcp-confirmation.test.ts (30 tests)

All 30 tests pass, covering:

| Test | Description |
|---|---|
| confirmation cannot be requested without a project | Project scope is required |
| an approved confirmation is consumed and permits the operation | Atomic consumption works |
| a denied confirmation never permits the operation | Denial is final |
| an approval authorizes exactly one operation, not a class of them | Consumption is once-only |
| an approval cannot be reused with altered arguments | Hash mismatch refuses reuse |
| an approval cannot be used against a different project | Project mismatch refuses |
| an approval cannot be used against a different tool | Tool mismatch refuses |
| an expired confirmation is refused even if it was approved | Expiry is enforced |
| an unapproved confirmation is refused | Pending approval cannot run |
| an unknown confirmation id is refused | ID lookup fails |
| a malformed confirmation id is refused without a store call | Shape validation |
| a store outage refuses the operation instead of permitting it | Fail-closed |
| a missing migration disables the operation rather than allowing it | Migration gate |
| a decision is final in the direction it was made | Re-denial not allowed |
| approving an already-approved confirmation is idempotent | Double-approve is no-op |
| a consumed confirmation cannot be decided again | Consumed is final |
| deciding an unknown confirmation is not found | Not found error |
| the TTL is clamped to a sane range | 1-1440 minutes |

### tests/mcp-confirmation-flow.test.ts (11 tests)

All 11 tests pass, covering:

| Test | Description |
|---|---|
| a mutating tool is refused for a project the caller does not own | Cross-project denial |
| a confirmation id supplied for a different project is refused | Project binding |
| mutations disabled means the tool is refused regardless of approval | Default deny |

### tests/mcp-confirmation-migration.test.ts (27 tests)

All 27 tests pass, covering:

| Test | Description |
|---|---|
| the migration does not alter or drop any existing object | Non-destructive |
| the migration stores no argument values, only the hash | Hash-only storage |
| a capability marker is provided | Schema marker function |

### tests/mcp-confirmation-audit.test.ts (8 tests)

All 8 tests pass, covering:

| Test | Description |
|---|---|
| an expired approval emits expired | Audit event |
| an audit sink that throws does not change the decision | Outcome preserved |
| no audit event is emitted when no sink is configured | No-op when sink missing |

---

## Transport Test Details

### tests/mcp-transport.test.ts (59 tests)

All 59 tests pass, covering the full MCP protocol handshake:

- initialize with JSON Schema for every tool
- tools/list with JSON Schema for every tool
- tools/call returning structured content
- A denied call returning isError: true rather than a protocol error
- Protocol version negotiation succeeds
- The server declares only the tools capability

### tests/mcp-core.test.ts (78 tests)

All 78 tests pass, covering:

- A declared tool with no implementation fails safely
- Small output passes through unchanged
- Oversized output is replaced with a parseable message, not cut mid-JSON
- Secrets in output are redacted
- Every error code has a status and a safe message
- Auth errors map to 401 and 403
- Rate limiting maps to 429

---

## Documentation Test Details

### tests/documentation-retrieval.test.ts (65 tests)

All 65 tests pass, covering the live documentation retrieval:

- Search returns real results from official documentation sources
- Canonical URLs are valid
- Extracted content is useful (e.g., Next.js route handler yielded 5,901 characters across 21 chunks)
- Version information is accurate when available (e.g., Node.js 20.0.0 reported with source=url)
- Retrieval timestamps are accurate
- Cache hits work (miss hit hit with identical retrievedAt)
- SSRF and redirect restrictions remain active (9 hostile URLs all refused)
- Official attribution is correct (provider=official-docs, official=true, strategy=direct)

### tests/documentation-service.test.ts (65 tests)

All 65 tests pass, covering the documentation service pipeline:

- Provider registry selection
- Cache TTL with conditional requests
- Version detection from project lockfiles
- HTML extraction into bounded plain text and code examples
- Staleness is never disguised (cache hit after upstream failure returns stale: true)
- Upstream failure produces honest stale-cache metadata

---

## Scope Compliance

| Constraint | Held |
|---|---|
| Do not enable production feature flags | Held - flags default off |
| Do not deploy customer applications | Held |
| Do not change production DNS | Held |
| Do not execute destructive runtime operations | Held |
| Do not expose production secrets | Held - no secret value read or logged |
| Do not bypass existing confirmation | Held - deployment_proposals untouched |
| Do not weaken RLS | Held - new table has its own RLS |
| Do not rewrite MCP tools unnecessarily | Held - only confirmationId added to schemas |
| Do not create a duplicate confirmation subsystem | Held - sibling of, not replacement for, approval-store |
| Do not introduce paid infrastructure | Held |
| Do not claim staging verification without evidence | Held |

---

## Reports Produced

- MAVLY_MCP_PHASE_D_REPORT.md (this parent, already existed)
- MAVLY_MCP_PHASE_D_TEST_REPORT.md (this file)
- MAVLY_MCP_PHASE_D_SECURITY_REVIEW.md - follow
- MAVLY_MCP_PHASE_D_STAGING_SMOKE_TEST.md - follow
- MAVLY_MCP_PHASE_D_REMAINING_RISKS.md - follow
