/**
 * ═══ IMAGE COST IN INR — MEASURED, NEVER GUESSED ════════════════════════════
 *
 * Mavly's accounting currency is INR and the one authority for a rupee bill is
 * `src/lib/credits/accounting.ts` (₹0.35 = one credit, `normalizeProviderCost`).
 * This module is the image path's thin, pure adapter onto it: it turns a
 * provider-reported USD `usage.cost` into reproducible paise, carrying the rate,
 * its source and its capture time so a historical figure never changes when the
 * rate moves.
 *
 * ⚠️ WHAT THIS MODULE DOES NOT DO: it does not write the credit ledger, reserve
 * credits, or price an image. Mavly's credit foundation prices a generation RUN;
 * there is no approved image credit price, so charging per image would be a new
 * billing policy invented by code. Image spend is recorded as PROVIDER COST (and
 * its INR equivalent) as evidence. Turning that into a customer debit requires a
 * product decision and a migration, not a default.
 *
 * ⚠️ NO INVENTED EXCHANGE RATE. A USD bill needs an operator-supplied rate, its
 * source and its capture timestamp (`MAVLY_USD_INR_RATE`,
 * `MAVLY_USD_INR_RATE_SOURCE`, `MAVLY_USD_INR_RATE_CAPTURED_AT`). When they are
 * missing the answer is `missing_exchange_rate` and the INR figure is UNKNOWN —
 * never zero, never an assumed rate.
 *
 * ⚠️ NO CLOCK. `Date.now()` is not read here; the capture time is configuration,
 * so the same inputs always produce the same figure.
 *
 * Pure: the caller passes the environment.
 */

import {
  normalizeProviderCost,
  type AccountingFailureCode,
  type NormalizedCost,
} from "@/lib/credits/accounting";

export interface ImageCostConfig {
  /** INR per USD, scaled by 1e6. `null` when unset/unreadable. */
  fxRateMicros: bigint | null;
  fxSource: string;
  fxCapturedAt: string;
  /** True only when a positive rate, a source and a timestamp are all present. */
  fxConfigured: boolean;
  /** A truthful, secret-free explanation when `fxConfigured` is false. */
  problem: string | null;
}

/**
 * Read the operator's exchange-rate configuration.
 *
 * The rate is a decimal INR-per-USD string ("88.50"), parsed with the same
 * decimal parser the accounting module uses, so 88.5 and 88.50 agree.
 */
export function imageCostConfig(env: NodeJS.ProcessEnv = process.env): ImageCostConfig {
  const rawRate = (env.MAVLY_USD_INR_RATE ?? "").trim();
  const fxSource = (env.MAVLY_USD_INR_RATE_SOURCE ?? "").trim() || "operator:MAVLY_USD_INR_RATE";
  const fxCapturedAt = (env.MAVLY_USD_INR_RATE_CAPTURED_AT ?? "").trim();

  let fxRateMicros: bigint | null = null;
  if (rawRate) {
    // INR per USD as a decimal, scaled to 1e-6 — the same scale the accounting
    // module carries provider amounts at, so no float is ever involved.
    const [whole, fraction = ""] = rawRate.split(".");
    if (/^\d+$/.test(whole || "") && /^\d*$/.test(fraction) && fraction.length <= 6) {
      const micros = BigInt(whole || "0") * 1_000_000n + BigInt(fraction.padEnd(6, "0") || "0");
      if (micros > 0n) fxRateMicros = micros;
    }
  }

  if (fxRateMicros === null) {
    return {
      fxRateMicros: null,
      fxSource,
      fxCapturedAt,
      fxConfigured: false,
      problem: "No valid INR-per-USD rate is configured (MAVLY_USD_INR_RATE).",
    };
  }
  if (!fxCapturedAt) {
    return {
      fxRateMicros,
      fxSource,
      fxCapturedAt,
      fxConfigured: false,
      problem: "The INR exchange rate has no capture timestamp (MAVLY_USD_INR_RATE_CAPTURED_AT).",
    };
  }
  return { fxRateMicros, fxSource, fxCapturedAt, fxConfigured: true, problem: null };
}

export type ImageCostResult =
  | { ok: true; cost: NormalizedCost }
  | { ok: false; code: AccountingFailureCode; error: string };

/**
 * Normalize one provider-reported USD image cost into INR.
 *
 * A `null` provider cost is not passed here: "the provider did not say" is
 * handled by the caller as unknown, not as a zero bill.
 */
export function imageCostInInr(
  providerCostUsd: number,
  config: ImageCostConfig,
): ImageCostResult {
  if (!Number.isFinite(providerCostUsd) || providerCostUsd < 0) {
    return { ok: false, code: "invalid_amount", error: "The provider cost is not a valid amount." };
  }
  const normalized = normalizeProviderCost({
    amount: providerCostUsd,
    currency: "USD",
    fxRateMicros: config.fxRateMicros,
    fxSource: config.fxSource,
    fxCapturedAt: config.fxCapturedAt,
  });
  if ("code" in normalized) {
    return { ok: false, code: normalized.code, error: normalized.error };
  }
  return { ok: true, cost: normalized.data };
}

export interface ImageCostSummary {
  /** Sum of provider-reported USD costs, or null when any attempt was unknown. */
  providerCostUsd: number | null;
  /** Sum of the same costs in paise, or null when any figure is unknown. */
  inrPaise: bigint | null;
  /** Credits the INR total represents under the ₹0.35 quantum, or null. */
  credits: bigint | null;
  /** True only when every included attempt had a provider cost AND a usable rate. */
  fullyKnown: boolean;
  /** Why the INR figure is unknown, when it is. */
  reason: string | null;
}

/**
 * Roll up per-attempt provider costs. A single unknown attempt makes the total
 * unknown: a partial sum presented as the run's cost would understate spend.
 */
export function summarizeImageCost(
  attempts: readonly (number | null)[],
  config: ImageCostConfig,
): ImageCostSummary {
  if (attempts.length === 0) {
    return { providerCostUsd: 0, inrPaise: 0n, credits: 0n, fullyKnown: true, reason: null };
  }
  if (attempts.some((value) => value === null || !Number.isFinite(value))) {
    return {
      providerCostUsd: null,
      inrPaise: null,
      credits: null,
      fullyKnown: false,
      reason: "At least one image attempt has no provider-reported cost.",
    };
  }
  if (!config.fxConfigured) {
    return {
      providerCostUsd: Math.round(
        attempts.reduce((sum, value) => sum + (value ?? 0), 0) * 1_000_000,
      ) / 1_000_000,
      inrPaise: null,
      credits: null,
      fullyKnown: false,
      reason: config.problem,
    };
  }
  let usd = 0;
  let paise = 0n;
  let credits = 0n;
  for (const value of attempts) {
    const converted = imageCostInInr(value ?? 0, config);
    if ("error" in converted) {
      return {
        providerCostUsd: null,
        inrPaise: null,
        credits: null,
        fullyKnown: false,
        reason: converted.error,
      };
    }
    usd += value ?? 0;
    paise += converted.cost.inrPaise;
    credits += converted.cost.credits;
  }
  return {
    providerCostUsd: Math.round(usd * 1_000_000) / 1_000_000,
    inrPaise: paise,
    credits,
    fullyKnown: true,
    reason: null,
  };
}
