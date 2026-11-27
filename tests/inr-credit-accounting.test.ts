/**
 * ═══ INR CREDIT ACCOUNTING ═══════════════════════════════════════════════════
 *
 * ⚠️ READ THE RESULT, NOT JUST THE NAME. These tests execute
 * `src/lib/credits/accounting.ts` — the ₹0.35 authority — against the exact table
 * in the Phase 2 brief. They do not touch a database, a provider or a ledger, and
 * they do not prove that any run was billed.
 *
 * The contextual SQL mirror is pinned separately: `public.credit_cost_quantum_paise()`
 * must be 35 and `public.credits_for_inr_paise()` must be the same ceiling, or the
 * TypeScript and the database would disagree about money.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import {
  CREDIT_COST_QUANTUM_PAISE,
  creditsForInrPaise,
  formatInrPaise,
  inrMicrosToInrPaise,
  normalizeProviderCost,
  parseDecimalToScaled,
  usdMicrosToInrPaise,
} from "../src/lib/credits/accounting";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const MIGRATION = read("supabase/migrations/87_inr_cost_accounting.sql");

/** ₹88.50 per USD, scaled by 1e6. */
const RATE = 88_500_000n;
const FX = {
  fxRateMicros: RATE,
  fxSource: "operator:test",
  fxCapturedAt: "2026-11-27T00:00:00.000Z",
};

/** Credits for a rupee bill, via the public path. */
function creditsForInr(rupees: string): bigint {
  const result = normalizeProviderCost({ amount: rupees, currency: "INR" });
  assert.equal(result.ok, true, `INR ${rupees} should normalise`);
  if (!result.ok) throw new Error("unreachable");
  return result.data.credits;
}

// ── The quantum table from the brief ──────────────────────────────────────

test("₹0.35 is one credit and the quantum is the approved maximum", () => {
  assert.equal(CREDIT_COST_QUANTUM_PAISE, 35n);
  assert.equal(creditsForInrPaise(35n), 1n);
  assert.equal(creditsForInrPaise(34n), 1n);
});

test("the brief's conversion table holds exactly", () => {
  const table: Array<[string, bigint]> = [
    ["0.10", 1n],
    ["0.30", 1n],
    ["0.35", 1n],
    ["0.36", 2n],
    ["0.70", 2n],
    ["0.71", 3n],
    ["1.05", 3n],
    ["1.06", 4n],
  ];
  for (const [rupees, expected] of table) {
    assert.equal(creditsForInr(rupees), expected, `₹${rupees}`);
  }
});

test("a positive bill never rounds down to zero credits", () => {
  for (const rupees of ["0.000001", "0.001", "0.01"]) {
    assert.equal(creditsForInr(rupees), 1n, `₹${rupees}`);
  }
});

test("a zero-cost operation consumes zero credits", () => {
  assert.equal(creditsForInr("0"), 0n);
  assert.equal(creditsForInrPaise(0n), 0n);
  assert.equal(creditsForInrPaise(-5n), 0n, "a negative bill is never a credit");

  const zero = normalizeProviderCost({ amount: "0", currency: "INR" });
  assert.equal(zero.ok && zero.data.credits, 0n);
  // Even without a rate: zero is zero in every currency.
  const zeroUsd = normalizeProviderCost({ amount: "0.00", currency: "USD" });
  assert.equal(zeroUsd.ok && zeroUsd.data.credits, 0n);
});

// ── Currency normalisation ────────────────────────────────────────────────

test("a USD bill normalises to INR before credits are computed", () => {
  // $0.004 × ₹88.50 = ₹0.354 = 35.4 paise, which rounds UP to 36 paise = 2 credits.
  const result = normalizeProviderCost({ amount: "0.004", currency: "USD", ...FX });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.data.currency, "INR");
  assert.equal(result.data.providerCurrency, "USD");
  assert.equal(result.data.providerAmountMicros, 4000n);
  assert.equal(result.data.inrPaise, 36n);
  assert.equal(result.data.credits, 2n);
  // Provenance travels with the figure, so it can be reproduced later.
  assert.equal(result.data.fxRateMicros, RATE);
  assert.equal(result.data.fxSource, "operator:test");
  assert.equal(result.data.fxCapturedAt, "2026-11-27T00:00:00.000Z");
});

test("an INR bill is never converted twice", () => {
  const result = normalizeProviderCost({
    amount: "0.32",
    currency: "INR",
    // A rate is present in the input precisely to prove it is ignored.
    ...FX,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.data.credits, 1n, "₹0.32 is one credit, not ₹28.16 worth");
  assert.equal(result.data.inrPaise, 32n);
  assert.equal(result.data.fxRateMicros, null, "converting INR would multiply the bill");
  assert.equal(result.data.fxSource, null);
});

test("currency identification is explicit and case-insensitive", () => {
  const lower = normalizeProviderCost({ amount: "0.35", currency: " inr " });
  assert.equal(lower.ok, true);
  assert.equal(lower.ok && lower.data.providerCurrency, "INR");

  const upper = normalizeProviderCost({ amount: "0.35", currency: "usd", ...FX });
  assert.equal(upper.ok, true);
  assert.equal(upper.ok && upper.data.providerCurrency, "USD");
});

test("an unsupported currency is rejected, never coerced", () => {
  for (const currency of ["EUR", "GBP", "", "INVALID", "₹"]) {
    const result = normalizeProviderCost({ amount: "0.35", currency, ...FX });
    assert.equal(result.ok, false, currency);
    assert.equal(result.ok === false && result.code, "invalid_currency");
  }
});

test("a missing exchange rate is never a zero-cost bill", () => {
  const missing = normalizeProviderCost({ amount: "0.004", currency: "USD" });
  assert.equal(missing.ok, false);
  assert.equal(missing.ok === false && missing.code, "missing_exchange_rate");

  // A rate of zero or a negative rate is just as unusable as no rate.
  for (const rate of [0n, -1n]) {
    const result = normalizeProviderCost({
      amount: "0.004",
      currency: "USD",
      ...FX,
      fxRateMicros: rate,
    });
    assert.equal(result.ok === false && result.code, "missing_exchange_rate");
  }
});

test("a rate without provenance is refused", () => {
  const noSource = normalizeProviderCost({
    amount: "0.004",
    currency: "USD",
    fxRateMicros: RATE,
    fxCapturedAt: FX.fxCapturedAt,
  });
  assert.equal(noSource.ok === false && noSource.code, "invalid_exchange_rate");

  const noTimestamp = normalizeProviderCost({
    amount: "0.004",
    currency: "USD",
    fxRateMicros: RATE,
    fxSource: FX.fxSource,
  });
  assert.equal(noTimestamp.ok === false && noTimestamp.code, "invalid_exchange_rate");
});

test("an invalid amount is rejected, not billed as zero", () => {
  for (const amount of ["", " ", "-1", "abc", "1e-7", "0.0.4"]) {
    const result = normalizeProviderCost({ amount, currency: "INR" });
    assert.equal(result.ok, false, JSON.stringify(amount));
    assert.equal(result.ok === false && result.code, "invalid_amount");
  }
});

// ── Arithmetic determinism ────────────────────────────────────────────────

test("decimal parsing and rounding are deterministic", () => {
  assert.equal(parseDecimalToScaled("0.35", 6), 350_000n);
  assert.equal(parseDecimalToScaled("1", 6), 1_000_000n);
  // A digit beyond the supported scale rounds UP, never to zero.
  assert.equal(parseDecimalToScaled("0.0000004", 6), 1n);
  assert.equal(parseDecimalToScaled("0.0000000", 6), 0n);
  assert.equal(parseDecimalToScaled("-0.1", 6), null);
  assert.equal(parseDecimalToScaled("1e6", 6), null);

  // Repeating the same conversion yields the same integer, bit for bit.
  const first = normalizeProviderCost({ amount: "0.123456", currency: "USD", ...FX });
  const second = normalizeProviderCost({ amount: "0.123456", currency: "USD", ...FX });
  assert.deepEqual(first, second);
});

test("USD micro-dollars and INR micro-rupees convert with ceiling only", () => {
  // ₹1 = 1,000,000 micro-rupees = 100 paise.
  assert.equal(inrMicrosToInrPaise(1_000_000n), 100n);
  assert.equal(inrMicrosToInrPaise(1n), 1n, "any positive fraction is at least one paisa");
  assert.equal(inrMicrosToInrPaise(0n), 0n);

  // $1 at ₹88.50 = ₹88.50 = 8850 paise.
  assert.equal(usdMicrosToInrPaise(1_000_000n, RATE), 8_850n);
  assert.equal(usdMicrosToInrPaise(0n, RATE), 0n);
});

test("INR figures format without dropping paise", () => {
  assert.equal(formatInrPaise(36n), "₹0.36");
  assert.equal(formatInrPaise(8_850n), "₹88.50");
  assert.equal(formatInrPaise(0n), "₹0.00");
  assert.equal(formatInrPaise(5n), "₹0.05");
});

// ── The SQL mirror must agree with the TypeScript authority ────────────────

test("the database defines the same quantum and the same ceiling", () => {
  assert.match(MIGRATION, /credit_cost_quantum_paise\(\)/);
  assert.ok(
    MIGRATION.includes("select 35::bigint;"),
    "the SQL quantum must be 35 paise",
  );
  assert.ok(
    MIGRATION.includes("credit_cost_quantum_paise() - 1"),
    "the SQL conversion must round up, like the TypeScript",
  );
  assert.equal(
    (MIGRATION.match(/select 35::bigint/g) ?? []).length,
    1,
    "the quantum must not be duplicated",
  );
});

test("cost provenance is recorded and never rewritten", () => {
  for (const column of [
    "provider_currency",
    "provider_cost_amount",
    "actual_cost_inr_paise",
    "credits_equivalent",
    "fx_rate_micros",
    "fx_source",
    "fx_captured_at",
  ]) {
    assert.ok(MIGRATION.includes(`add column if not exists ${column}`), column);
  }
  // Write-once: an existing rupee figure is counted, never updated.
  assert.ok(MIGRATION.includes("if v_row.actual_cost_inr_paise is not null then"));
  assert.ok(MIGRATION.includes("and a.actual_cost_inr_paise is null"));
});

test("the INR recorder is service-role only and moves no credits", () => {
  assert.ok(
    MIGRATION.includes(
      "revoke all on function public.record_run_inr_billing(uuid, bigint, text, timestamptz)\n  from public, anon, authenticated;",
    ),
  );
  assert.ok(
    MIGRATION.includes(
      "grant execute on function public.record_run_inr_billing(uuid, bigint, text, timestamptz)\n  to service_role;",
    ),
  );
  // Behavioural, not textual: the migration may *mention* the ledger in a comment,
  // but it must contain no statement that reads or writes it.
  assert.equal(
    /(insert\s+into|update|delete\s+from)\s+public\.(credit_ledger|credit_accounts|credit_reservations)/i.test(
      MIGRATION,
    ),
    false,
    "the accounting layer must not move a credit balance",
  );
  assert.equal(
    /create or replace function public\.(settle|release|refund)_/i.test(MIGRATION),
    false,
    "settlement stays with its existing owner",
  );
  assert.ok(MIGRATION.includes("if auth.role() is distinct from 'service_role' then"));
});

test("an unnormalisable cost is never recorded as zero", () => {
  assert.ok(MIGRATION.includes("'missing_exchange_rate'"));
  assert.ok(MIGRATION.includes("v_missing_rate := v_missing_rate + 1"));
  assert.ok(MIGRATION.includes("v_pending := v_pending + 1"));
});
