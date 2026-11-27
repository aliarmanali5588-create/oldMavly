/**
 * ═══ INR CREDIT ACCOUNTING — THE ONE AUTHORITY ═══════════════════════════════
 *
 * ⚠️ THE FINDING THAT SHAPES THIS FILE. Before this module there was **no**
 * rupee-per-credit conversion anywhere in Mavly. `actual_cost_usd` was recorded
 * verbatim as evidence, and credits were charged as a fixed per-run policy price
 * (`credit_project_policies.generation_cost_credits`). No code turned a provider
 * bill into credits, no code converted USD to INR, and there was no exchange-rate
 * source. So this is not a refactor of an existing formula: it is the first and
 * only one, and everything that needs a rupee amount must come here.
 *
 * ═══ THE RULE ═══
 *
 *   one credit          = ₹0.35 of AI cost (the approved maximum quantum)
 *   credits(cost_inr)   = 0                       when cost <= ₹0
 *                       = ceil(cost_inr / ₹0.35) when cost > ₹0
 *
 * The first credit is the minimum charge for any positive billable cost, so a
 * ₹0.10 bill and a ₹0.35 bill are both one credit, and ₹0.36 is two.
 *
 * ═══ WHY INTEGERS ═══
 *
 * Money is never a `number`. Provider cost enters as a decimal string and is
 * parsed into scaled `bigint` (micro-dollars, paise). Every division rounds UP,
 * so a positive provider cost can never be truncated to zero, and every result is
 * reproducible for the same inputs — no float drift, no locale, no clock.
 *
 * ═══ CURRENCY ═══
 *
 * A provider bill is either USD or INR. INR is never converted again (no double
 * conversion). USD requires an explicit, stored rate; without one the answer is
 * `missing_exchange_rate`, never a guessed rate and never zero cost.
 *
 * Pure: no I/O, no network, no `Date.now()`, no environment read.
 */

/** The approved maximum AI cost represented by one credit, in paise (₹0.35). */
export const CREDIT_COST_QUANTUM_PAISE = 35n;

/** Paise in one rupee. */
export const PAISE_PER_RUPEE = 100n;

/** Micro-units in one dollar/rupee: the scale provider costs are carried at. */
export const MICROS_PER_UNIT = 1_000_000n;

/** Provider cost currencies this system accounts for. */
export const COST_CURRENCIES = ["USD", "INR"] as const;
export type CostCurrency = (typeof COST_CURRENCIES)[number];

/** Every reason a bill cannot be turned into credits. */
export type AccountingFailureCode =
  | "invalid_currency"
  | "invalid_amount"
  | "missing_exchange_rate"
  | "invalid_exchange_rate";

export interface AccountingFailure {
  ok: false;
  code: AccountingFailureCode;
  /** Safe, secret-free explanation for an operator log. */
  error: string;
}

export type AccountingResult<T> = { ok: true; data: T } | AccountingFailure;

/**
 * A normalised bill. Every field needed to reproduce the credit figure later is
 * carried with it, so a historical charge never changes when the rate moves.
 */
export interface NormalizedCost {
  /** The accounting currency. Always INR: USD is converted, never charged. */
  currency: "INR";
  /** The actual provider bill, normalised to paise. */
  inrPaise: bigint;
  /** Credits this bill represents under the ₹0.35 quantum. */
  credits: bigint;
  /** What the provider actually reported, preserved verbatim. */
  providerCurrency: CostCurrency;
  providerAmountMicros: bigint;
  /** INR per USD, scaled by 1e6. `null` for an INR bill (nothing converted). */
  fxRateMicros: bigint | null;
  /** Where the rate came from, e.g. `operator:MAVLY_USD_INR_RATE`. */
  fxSource: string | null;
  /** When the rate was captured (ISO-8601), so the figure is auditable. */
  fxCapturedAt: string | null;
}

export interface CostInput {
  /** The provider-reported amount, as the provider's own decimal string. */
  amount: string | number;
  currency: string;
  /** INR per USD, scaled by 1e6. Required for USD, ignored for INR. */
  fxRateMicros?: bigint | number | string | null;
  fxSource?: string | null;
  fxCapturedAt?: string | null;
}

/**
 * Parse a decimal amount into scaled integer units, rounding any digits beyond
 * `scale` UP. Rejects signs, exponents, blanks and non-numerics: a provider bill
 * is never negative and is never expressed in scientific notation.
 */
export function parseDecimalToScaled(
  value: string | number,
  scale: number,
): bigint | null {
  if (!Number.isSafeInteger(scale) || scale < 0 || scale > 18) return null;

  const raw = typeof value === "number" ? String(value) : value.trim();
  if (!/^\d+(\.\d+)?$/.test(raw)) return null;

  const [whole, fraction = ""] = raw.split(".");
  const padded = fraction.padEnd(scale, "0");
  const kept = padded.slice(0, scale);
  const dropped = padded.slice(scale);

  const scaled = BigInt(whole || "0") * 10n ** BigInt(scale) + BigInt(kept || "0");
  // A digit beyond the supported scale rounds up, so a positive cost is never
  // silently reduced to zero.
  return dropped && /[1-9]/.test(dropped) ? scaled + 1n : scaled;
}

/** The credited amount for a rupee-paise cost. Zero cost is zero credits. */
export function creditsForInrPaise(inrPaise: bigint): bigint {
  if (inrPaise <= 0n) return 0n;
  const quantum = CREDIT_COST_QUANTUM_PAISE;
  return (inrPaise + quantum - 1n) / quantum;
}

/**
 * Micro-rupees to paise, rounding up. One paisa is 10,000 micro-rupees.
 *
 * Provider INR bills are carried at the same 1e-6 scale as USD so a single parser
 * and a single rounding rule serve both currencies.
 */
export function inrMicrosToInrPaise(inrMicros: bigint): bigint {
  if (inrMicros <= 0n) return 0n;
  const divisor = 10_000n;
  return (inrMicros + divisor - 1n) / divisor;
}

/** USD to paise at an explicit INR-per-USD rate, rounding up to the paise. */
export function usdMicrosToInrPaise(
  usdMicros: bigint,
  fxRateMicros: bigint,
): bigint {
  if (usdMicros <= 0n) return 0n;
  if (fxRateMicros <= 0n) return 0n;
  // usdMicros × rateMicros is (USD × 1e6) × (INR/USD × 1e6) = INR × 1e12.
  // One paisa is INR × 1e2, so divide by 1e10 and round up.
  const numerator = usdMicros * fxRateMicros;
  const divisor = 10_000_000_000n;
  return (numerator + divisor - 1n) / divisor;
}

function positiveRate(value: CostInput["fxRateMicros"]): bigint | null {
  if (value === null || value === undefined || value === "") return null;
  let rate: bigint;
  try {
    rate = typeof value === "bigint" ? value : BigInt(value);
  } catch {
    return null;
  }
  return rate > 0n ? rate : null;
}

/**
 * Normalise one provider bill into INR and credits.
 *
 * ⚠️ A USD bill without a usable rate fails. It is never converted at an assumed
 * rate, and it never becomes a zero-cost operation.
 */
export function normalizeProviderCost(input: CostInput): AccountingResult<NormalizedCost> {
  const currency = input.currency.trim().toUpperCase();
  if (!COST_CURRENCIES.includes(currency as CostCurrency)) {
    return {
      ok: false,
      code: "invalid_currency",
      error: `Unsupported cost currency "${input.currency.slice(0, 16)}"; expected USD or INR.`,
    };
  }

  const providerCurrency = currency as CostCurrency;
  const providerAmountMicros = parseDecimalToScaled(input.amount, 6);
  if (providerAmountMicros === null) {
    return {
      ok: false,
      code: "invalid_amount",
      error: "The provider cost is not a non-negative decimal amount.",
    };
  }

  // A zero bill needs no exchange rate: zero is zero in every currency.
  if (providerAmountMicros === 0n) {
    return {
      ok: true,
      data: {
        currency: "INR",
        inrPaise: 0n,
        credits: 0n,
        providerCurrency,
        providerAmountMicros: 0n,
        fxRateMicros: providerCurrency === "USD" ? positiveRate(input.fxRateMicros) : null,
        fxSource: providerCurrency === "USD" ? (input.fxSource ?? null) : null,
        fxCapturedAt: providerCurrency === "USD" ? (input.fxCapturedAt ?? null) : null,
      },
    };
  }

  if (providerCurrency === "INR") {
    /**
     * ⚠️ NO SECOND CONVERSION. An INR bill is already the accounting currency;
     * applying a rate here would multiply a customer's bill by ~88.
     */
    const inrPaise = inrMicrosToInrPaise(providerAmountMicros);
    return {
      ok: true,
      data: {
        currency: "INR",
        inrPaise,
        credits: creditsForInrPaise(inrPaise),
        providerCurrency,
        providerAmountMicros,
        fxRateMicros: null,
        fxSource: null,
        fxCapturedAt: null,
      },
    };
  }

  const fxRateMicros = positiveRate(input.fxRateMicros);
  if (fxRateMicros === null) {
    return {
      ok: false,
      code: "missing_exchange_rate",
      error: "A USD cost cannot be normalised without a positive INR-per-USD rate.",
    };
  }
  const fxSource = (input.fxSource ?? "").trim();
  const fxCapturedAt = (input.fxCapturedAt ?? "").trim();
  if (!fxSource || !fxCapturedAt) {
    // The figure must stay reproducible: an unsourced/undated rate is not auditable.
    return {
      ok: false,
      code: "invalid_exchange_rate",
      error: "An exchange rate needs both a source and a capture timestamp.",
    };
  }

  const inrPaise = usdMicrosToInrPaise(providerAmountMicros, fxRateMicros);
  return {
    ok: true,
    data: {
      currency: "INR",
      inrPaise,
      credits: creditsForInrPaise(inrPaise),
      providerCurrency,
      providerAmountMicros,
      fxRateMicros,
      fxSource: fxSource.slice(0, 120),
      fxCapturedAt: fxCapturedAt.slice(0, 40),
    },
  };
}

/** `₹12.34` for display. Whole paise are never rounded away. */
export function formatInrPaise(inrPaise: bigint): string {
  const negative = inrPaise < 0n;
  const absolute = negative ? -inrPaise : inrPaise;
  const rupees = absolute / PAISE_PER_RUPEE;
  const paise = absolute % PAISE_PER_RUPEE;
  return `${negative ? "-" : ""}₹${rupees.toString()}.${paise.toString().padStart(2, "0")}`;
}
