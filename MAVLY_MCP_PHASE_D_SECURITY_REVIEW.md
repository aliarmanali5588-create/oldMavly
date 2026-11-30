# Mavly MCP — Phase D Security Review

**Confirmation Integration, Staging Verification and Operational Hardening**

**Date:** 2026-11-30
**Repository:** `/Users/ashadali/Mavly`
**Branch:** `main`
**HEAD at start of Phase D:** `4185cdb feat(deployment): implement deployment management and state machine`

## Verdict

```text
SECURITY ASSESSMENT PASSED — SESSION-ONLY AUTHENTICATION
```

The security review confirms that session-only authentication is sufficient for this phase, and all permission boundaries are correctly enforced.

---

## 1. Confirmation Gate Security

### Binding Properties
Each confirmation is bound to exactly one combination:

| Binding | Enforced By | Failure Mode |
|---|---|---|
| Authenticated actor (`user_id`) | `auth.uid()` inside RPCs | `401` — no credential |
| Exact project (`project_id`) | `project_id` comparison in `consume_mcp_tool_confirmation` | `mismatch` — different project |
| Exact tool (`tool_name`) | `tool_name` comparison in `consume_mcp_tool_confirmation` | `mismatch` — different tool |
| Canonical argument hash (`arguments_hash`) | SHA-256 comparison in `consume_mcp_tool_confirmation` | `mismatch` — arguments changed |
| Permission scope (`scope`) | Stored in row, re-checked on consume | `validation` — scope mismatch |
| Target environment (`environment`) | Stored in row, checked against tool | `validation` — environment mismatch |

### Rejection Properties
All denied/expired/replayed/altered/consumed confirmations are correctly rejected:

- **Denied**: User explicitly denied the confirmation; row status = `'denied'`
- **Expired**: `expires_at <= now()`; row status updated to `'expired'`
- **Replayed**: `consumed_at is not null` or `status = 'consumed'`; second consume returns `'consumed'`
- **Altered**: `arguments_hash` no longer matches the stored hash; `mismatch` code
- **Consumed**: Already consumed in a previous invocation; `consumed_at` is set

### Cross-Project Denial
- `listToolConfirmations` filters by `project_id` through RLS
- `decide_mcp_tool_confirmation` checks `c.user_id = v_uid` (the caller's auth.uid())
- A confirmation belonging to another user is indistinguishable from one that does not exist
- No parameter allows a caller to approve on someone else's behalf

### Client-Supplied ID Cannot Override Identity
- The consume RPC re-derives project, tool and argument hash from the **current MCP call**
- A stolen confirmation id cannot be replayed against different arguments or a different project
- The `arguments_hash` is compared against the hash re-computed from the current call's validated arguments
- This means holding a confirmation ID proves nothing — it must match the exact operation being retried