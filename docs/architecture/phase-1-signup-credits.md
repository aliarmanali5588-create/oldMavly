# Phase 1 — signup credits

**Status:** implemented in source, **not executed**. Migration 85 has not been applied to any
database, no backfill has run, and no live signup has been observed. Nothing below is a
runtime claim.

**Scope:** every eligible account receives exactly 10 free credits, once, including existing
accounts that never received one. Email/password, Google and GitHub all converge on one
database-side allocation. Deliberately **out of scope**: Razorpay/Checkout, Dodo, plans,
subscriptions, credit packs, generation pricing, model selection, hosting, deployment
approval.

## 1. What was actually broken

Two separate defects, both source-verified before any change:

1. **No allocation existed.** `public.handle_new_user()` (created in migration `01`, last
   redefined in `52`) created the profile and the admin `user_signup` notification and then
   returned. `grant_credits()` is the only funding RPC (migration `31`) and had **zero**
   TypeScript callers. A new account therefore existed with no `credit_accounts` row and no
   `credit_ledger` grant, so its honest balance was `0` — never `10`.
2. **Visibility was coupled to enforcement.** `creditSnapshotForOwner()` returned
   `balance: null` whenever `MAVLY_CREDITS_ENABLED` was off, and `CreditsIndicator` required
   `enabled === true` before rendering a number. A deployment with enforcement disabled — the
   default — physically could not display a real balance even if one existed. The credit
   top-up page papered over this with "Complimentary starter credits active on local
   engine", which asserted credits the database had never recorded.

## 2. Why not call `grant_credits()` from the trigger

`grant_credits()` raises `FORBIDDEN` unless `auth.role() = 'service_role'`. The trigger runs
while GoTrue inserts `auth.users`: there is no PostgREST request, so `auth.role()` is `NULL`.
Relaxing that guard would weaken the service-role-only funding boundary for **every** caller,
which the brief forbids.

So migration 85 adds one narrowly scoped primitive, `grant_signup_credits(uuid)`, that is
**not a second ledger**: it writes the same `public.credit_accounts` row and the same
append-only `public.credit_ledger`, under the same per-user advisory lock
(`hashtext('mavly:credit:' || user_id)`) and the same `lock_credit_account()` row lock, with
the same idempotency contract. `grant_credits()` itself is untouched.

Privileges mirror the pattern migration 52 already relies on: `handle_new_user` is
`SECURITY DEFINER` and calls `record_admin_notification()`, which is not granted to the auth
role. Inside a definer function `current_user` is the owner, so the nested call passes the
EXECUTE check. `grant_signup_credits()` is therefore granted to no role at all; the
authenticated and anon roles cannot reach it, and no caller supplies an amount or a key.

## 3. Signup flow as implemented

```
auth.users INSERT                (any provider: email/password, Google, GitHub, admin API)
   ↓
AFTER INSERT trigger on_auth_user_created            (unchanged, created once in 01)
   ↓
public.handle_new_user()   SECURITY DEFINER, search_path = ''
   ├── insert into public.profiles … on conflict (id) do update     (unchanged)
   ├── perform public.record_admin_notification('user_signup', …)  (unchanged)
   └── perform public.grant_signup_credits(new.id)                 (new, same transaction)
          ↓
       pg_advisory_xact_lock(hashtext('mavly:credit:' || uid))
          ↓
       select from credit_ledger where (user_id, idempotency_key = 'signup:<uid>')
          ├── found + operation 'grant' + amount 10  →  status 'existing', nothing written
          ├── found + anything else                  →  RAISE SIGNUP_CREDIT_INTEGRITY_MISMATCH
          └── not found
                 ↓
              lock_credit_account(uid)       (creates the account row if absent, FOR UPDATE)
              update credit_accounts        (balance + 10, version + 1)
              insert credit_ledger          ('grant', 10, 0, balance_after, key 'signup:<uid>',
                                             metadata {source:'signup'})
   ↓
GET /api/vcaas/credits → get_credit_account() → balance 10, available 10
   ↓
CreditsIndicator / credit top-up banner render "10"
```

Migration 52's function body is preserved character-for-character apart from the added
`perform` line — `tests/signup-credits.test.ts` asserts this after normalising comments and
whitespace.

## 4. Idempotency and concurrency

- **One identity:** the key is `signup:<user_id>`, produced only by
  `public.signup_credit_key(uuid)`.
- **Database-enforced once:** `credit_ledger` is already `unique (user_id, idempotency_key)`
  (migration 31). Even a logic error cannot write a second grant row.
- **Serialized:** the per-user advisory lock is taken before the existence check, and the
  account row is locked after it, matching `grant_credits()`'s order exactly. A concurrent
  grant and signup grant cannot interleave.
- **Login is not signup:** the allocation lives in an `AFTER INSERT ON auth.users` trigger.
  Signing in, refreshing a token, linking a second OAuth provider, changing an email or
  reconnecting a provider does not insert an `auth.users` row and therefore grants nothing.
- **Real users only:** a `uuid` that is not an existing `auth.users` row raises
  `INVALID_SIGNUP_GRANT`.

## 5. Existing-user backfill

`public.backfill_signup_credits(p_limit integer default 200, p_dry_run boolean default false)`
— service-role only, batched (1..1000 per call, `created_at` order), repeatable, and
dry-runnable.

Eligibility is the **absence of the signup key in the ledger**, which is the only correct
rule:

- a user who bought credits or received an administrative adjustment still gets the signup
  grant (their key is absent);
- a user whose balance is already positive is not skipped;
- a missing `credit_accounts` row proves nothing and is never used as a signal.

Each user is granted inside its own `BEGIN … EXCEPTION` subtransaction, so one failure cannot
poison the batch and also cannot leave a partial account/ledger pair for that user. The call
returns `scanned`, `granted`, `alreadyGranted`, `failed`, `failures` (≤20 `{userId, reason}`)
and `remaining`; the operator repeats until `remaining = 0`. No user count is invented here.

`public.signup_credit_status()` returns counts only (`totalUsers`, `granted`, `missing`,
`mismatched`) and no identifiers or emails.

## 6. Balance visibility contract

`creditSnapshotForOwner()` now always reads the account, in both enforcement configurations,
and `enabled` means **enforcement only**:

| Situation | `enabled` | `balance`/`available` | `problem` |
|---|---|---|---|
| Enforcement off, account has 10 | `false` | `10` | "Credits are disabled in this deployment." |
| Enforcement off, account has 0 | `false` | `0` | same |
| Flag on, cohort/cost missing, account has 10 | `false` | `10` | the exact configuration problem |
| Enforcement ready, account has 10 with 2 held | `true` | `10` / `8` | `null` |
| Balance RPC missing or errored | `false` | `null` | the RPC error, `errorCode` set |

A failed read is still `null` + `errorCode` (the route maps `MIGRATION_REQUIRED` → 503 and
other failures → 500). It is never rendered as `0`. `reconcile_owner_credits()` still runs
first, so a hold left over from an earlier enabled configuration is repaired.

The workspace indicator and the top-up banner no longer gate on `enabled`; the top-up page
states `loading` / `available: N` / `could not be loaded` and no longer asserts that starter
credits are active.

## 7. Observability

| Event | Where |
|---|---|
| Allocation succeeded | `credit_ledger` row `operation='grant'`, `idempotency_key='signup:<uid>'`, `metadata.source='signup'` |
| Allocation already existed | no new row (correct: nothing happened); the return value is `existing` |
| Allocation failed | the signup transaction aborts — GoTrue surfaces "Database error saving new user", and the Postgres log carries the SQL error |
| Integrity mismatch | `warning mavly.signup_credit integrity_mismatch user_id=… operation=… amount=…` |
| Backfill grant / skip / failure | the `backfill_signup_credits()` JSON result |
| Population state | `signup_credit_status()` |

No email, token, credential or balance is written to a log line. The ledger itself is the
audit trail, so success needs no second event table.

## 8. Security review

- **No client path exists.** `grant_signup_credits`, `signup_credit_amount` and
  `signup_credit_key` are granted to no role; `backfill_signup_credits` and
  `signup_credit_status` are `service_role` only. No route exposes any of them.
- **No caller input.** The amount (`10`) and the key (`signup:<uuid>`) are produced by the
  database. There is no argument to choose either.
- **Unchanged boundaries.** `grant_credits` remains service-role only with its
  `auth.role()` guard; `credit_ledger` keeps its append-only trigger; RLS, grants and
  policies are untouched (the migration creates no policy and drops none).
- **No pricing or settlement change.** Admission, settlement, release, refund, usage metering,
  `credit_project_policies` and the durable worker are not redefined.

## 9. Accepted trade-offs and remaining risks

1. **A broken credit engine blocks signup.** That is the deliberate reading of "the signup
   transaction must not silently commit an account that appears fully initialized". The
   migration preflight (`to_regclass('public.credit_accounts')`, `lock_credit_account`) moves
   the most likely cause — migration 31 missing — to apply time instead of signup time.
2. **Owner-only EXECUTE is assumed.** The trigger reaches `grant_signup_credits` because
   `handle_new_user` and the helper share an owner. Re-applying either function as a
   different role would break the call; both must be applied by the same migration owner.
3. **Unconfirmed users are granted.** GoTrue inserts `auth.users` before email confirmation,
   so an unconfirmed signup receives the 10 credits exactly as it already receives a profile.
   Abusers who never confirm still hold 10 credits; there is no clawback path in this phase.
4. **Soft-deleted auth rows.** Eligibility is a live `auth.users` join; a hard delete
   cascades the ledger rows away, while a soft-deleted row keeps its grant (it is a real
   account). No `deleted_at` column is referenced, so this works across Supabase auth schema
   versions.
5. **No credit funding flow.** After the 10 credits are spent, nothing replenishes them; with
   enforcement enabled, generation then fails with `INSUFFICIENT_CREDITS`. That is unchanged
   by this phase and is the reason enforcement stays off by default.

## 10. Rollout order

1. Apply `31_credit_foundation.sql`, then `32_credit_reliability_hardening.sql`.
2. Apply `85_signup_credit_grant.sql` (safe while the previous app version is live: it only
   extends a trigger and adds functions).
3. `select public.signup_credit_status();`
4. `select public.backfill_signup_credits(1000, true);` then batched
   `select public.backfill_signup_credits(500, false);` until `remaining = 0`.
5. One real signup per provider; confirm one `signup:<uuid>` grant of 10 and a dashboard
   balance of 10.

## 11. What is not verified

- Migration 85 applied, and its preflight/grants behaving as written.
- The nested `SECURITY DEFINER` call executing under the deployed owner.
- Any real signup through either OAuth provider.
- A real backfill run against a populated `auth.users`.
- The dashboard rendering 10 for an account with enforcement disabled.
- The `exception`-free abort path on a live GoTrue insert.

`tests/signup-credits.test.ts` covers the balance-visibility rules by executing the real
`creditSnapshotForOwner()`, and pins the migration's invariants textually. It was **not run**;
under `AGENTS.md` the human developer runs `npm test`.
