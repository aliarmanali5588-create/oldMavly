# Phase 2 — INR credit accounting and plan gating

**Status:** authorities and schema implemented in source. **Nothing is executed, nothing is
applied, and no real bill has been converted.** Two of the phase's requirements cannot be
completed in this repository at all; they are named in §9.

## 1. Findings that changed the plan

Three claims in the brief did not survive inspection of the code.

1. **There was no ₹0.30–₹0.35 conversion logic to inspect.** `grep` for the quantum, for any
   USD→INR conversion, and for an exchange-rate source returns nothing. `actual_cost_usd` is
   recorded verbatim as evidence and never becomes a charge; credits were charged as the fixed
   `credit_project_policies.generation_cost_credits`. The single rupee-per-credit number in the
   codebase is the top-up catalogue (`src/lib/credits-config.ts`, ₹199…₹4,999 per pack), which
   is price, not cost. So there was no formula to consolidate: **this phase defines the first
   one**, in one place, and the migration mirrors it in SQL.
2. **There is no subscription or plan authority.** No `plans` table, no `subscriptions` table,
   no billing customer, no plan column on `projects`, and `admin_directory` already reports
   `plan: null`. `PricingSection`'s `free|starter|creator|pro` ids are marketing copy; `/upgrade`
   is an inert "Checkout Not Yet Configured" dialog. Plan-gated access therefore cannot read a
   real plan — it has one documented seam that currently proves `free` for everyone.
3. **Settlement is not cost-based and cannot become cost-based additively.**
   `credit_reservations.status = 'consumed'` requires `consumed_credits = amount_credits`, so
   billing a *smaller* actual amount is a constraint violation, not a code change. Sequential
   partial consumption is new accounting design.

## 2. The accounting authority

`src/lib/credits/accounting.ts` (pure, no I/O, no clock, no environment):

```
credits = 0                          when the bill is <= ₹0
credits = ceil(inr_paise / 35)       otherwise        // ₹0.35 = 35 paise
```

- **Integers only.** Provider amounts are parsed from their decimal string into scaled `bigint`
  (micro-units); every division rounds **up**, so a positive bill can never become zero credits.
- **USD** requires a positive rate plus a source and a capture timestamp; the scaled rate and
  both provenance fields travel on the normalised record, so a historical figure is
  reproducible. A missing rate is `missing_exchange_rate` — never a guessed rate, never zero.
- **INR** is taken as-is. A rate supplied for an INR bill is *ignored and reported as `null`*,
  so nothing can multiply an Indian bill by ~88.
- Unsupported currency → `invalid_currency` (no coercion). Unparseable amount →
  `invalid_amount` (no zero). Zero cost → **0 credits** and needs no rate.

`supabase/migrations/87_inr_cost_accounting.sql` mirrors it in SQL
(`credit_cost_quantum_paise()` = 35, `credits_for_inr_paise()` = the same ceiling) for the same
reason the ledger is in SQL: the database must not be able to disagree with the application
about money. Both sides are pinned by `tests/inr-credit-accounting.test.ts`.

## 3. What is persisted

Additive columns on `ai_usage_attempts` (no table, no constraint and no policy is removed):

| Column | Meaning |
|---|---|
| `provider_currency` | What the provider actually billed (`USD`/`INR`) |
| `provider_cost_amount` | That amount, verbatim in its own currency |
| `actual_cost_inr_paise` | The actual bill normalised to paise |
| `credits_equivalent` | What that rupee figure is worth under ₹0.35 |
| `fx_rate_micros` | INR per USD × 1e6, captured with the row |
| `fx_source`, `fx_captured_at` | Provenance, so the figure can be audited |

`public.record_run_inr_billing(run_id, rate, source, captured_at)` is service-role only and
**write-once**: a row that already carries `actual_cost_inr_paise` is counted, never rewritten,
so moving the exchange rate cannot restate history. A USD row with no rate writes nothing and
returns `missing_exchange_rate`; an unknown cost stays `pendingAttempts`.

⚠️ **`credits_equivalent` is evidence, not a charge.** It is not read by settlement. Naming it
"billed" would have been a lie.

## 4. Plan gate

`src/lib/credits/entitlement.ts` is the single decision, and it fails closed:

| Plan + state | Balance | Recharge | Spend |
|---|---|---|---|
| free (or absent, or unrecognised) | hidden | no | no |
| starter / pro / agency + **active** | visible | yes | yes |
| starter / pro + pending, past_due, cancelled, expired | hidden | no | no |
| creator (any state) | hidden | no | no — not an approved credit tier |
| unknown status | hidden | no | no |

Enforcement is **server-side**: `GET /api/vcaas/credits` removes `balance`, `reserved` and
`available` from the payload for a gated caller and adds a `planGate` block. The browser never
receives the number, so a client that ignores `planGate` still learns nothing. No request
field, cookie, header, query parameter or user-metadata value can supply a plan; the only input
is `currentPlanAuthority()`.

`currentPlanAuthority()` returns `{ plan: "free", status: "none", source: "unavailable" }`.
**That means every account is gated in this build.**

## 5. UI

- `CreditsIndicator` renders **nothing** when the gate closes (hidden, not "—").
- `/credit-topup` renders `CreditUpgradeBanner` ("Unlock AI Credits with a Paid Plan", Explore
  Starter / Explore Pro) **instead of** the package grid; the grid is only rendered on the
  entitled branch. Anonymous, loading, locked and failed reads all take the banner branch, so a
  transient state cannot flash a purchase control.
- `InsufficientCreditsModal` keeps its single-listener design and now chooses its CTA from the
  server gate: free → **Explore plans**, paid → **Recharge credits**. Until the gate answers it
  shows the upgrade CTA, which is the safe branch.

## 6. What is unchanged

`credit_accounts`, `credit_ledger` (append-only), `credit_reservations`,
`create_generation_job_with_credits`, `settle_generation_reservation`,
`release_generation_reservation`, refunds, usage metering, `credit_project_policies`, pricing,
AI model selection, provider routing, the generation worker and the signup grant from Phase 1
are all untouched. Migration 87 contains no statement that reads or writes a credit balance
(asserted by test).

## 7. Security review

- No client can raise its own entitlement: the plan is server-derived, and the gated payload
  omits the numbers rather than hiding them.
- `record_run_inr_billing` is `service_role` only, `SECURITY DEFINER`, empty `search_path`,
  fully qualified names, and asserts `auth.role()`.
- Cost provenance is write-once, so a rate change cannot rewrite a historical charge.
- No secret, rate, account id or provider credential is added to any browser payload.

## 8. Tests

`tests/inr-credit-accounting.test.ts` — the brief's conversion table (`₹0.10/0.30/0.35` → 1,
`₹0.36/0.70` → 2, `₹0.71/1.05` → 3, `₹1.06` → 4), zero cost, missing rate, invalid currency,
double-conversion refusal, decimal determinism, the SQL mirror, write-once provenance and the
service-role boundary.

`tests/credit-entitlement.test.ts` — free/unrecognised/Creator lock, paid unlock, pending,
past_due, cancelled and expired refusal, unparseable status, the single plan source, and
server-side stripping rather than UI-only hiding.

**Not run.** `AGENTS.md` forbids agents from running `npm test`, `tsc`, lint or build.

## 9. What this phase does NOT deliver

1. **Actual-cost settlement.** Credits are still charged as the fixed reservation price.
   Billing `credits_equivalent` requires a non-additive change to
   `credit_reservations_status_consistent` and an approved maximum-exposure policy (what to do
   when the actual bill exceeds the reservation). Both are financial decisions that change every
   customer's bill, and neither can be verified from a repository with no runnable database.
2. **A real plan source.** Without one, the gate locks every account, so credit balances and
   top-up packages are hidden product-wide. This is the brief's rule applied truthfully, and it
   contradicts Phase 1's "dashboard displays 10" until a subscription store exists.
3. **Recharge.** No payment provider is implemented, by instruction.
4. **A wired caller for `record_run_inr_billing`.** Nothing invokes it yet, because the only
   honest caller is the settlement step in (1). It is prepared schema, not live accounting.

## 10. Rollout

1. Apply `87_inr_cost_accounting.sql` after 85 (additive; safe while the current app runs).
2. `select public.inr_accounting_schema_version(); -- 87`
3. `select public.credits_for_inr_paise(36); -- 2`
4. Plan gate is active immediately on deploy. Do not deploy it until the owner has confirmed
   that hiding credit balances for every account is intended, or has supplied a plan source.
