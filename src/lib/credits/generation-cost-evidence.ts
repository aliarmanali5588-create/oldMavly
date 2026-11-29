/**
 * ═══ GENERATION COST EVIDENCE — INR, NEVER A CHARGE ══════════════════════════
 *
 * OpenRouter reports provider cost in USD on a real completion. Mavly's
 * accounting currency is INR, so every generation attempt carries a reproducible
 * rupee equivalent beside the raw provider amount. This module is the thin,
 * pure adapter from the existing image-cost bridge onto `credits/accounting`:
 *
 *   one credit = ₹0.35 of actual AI cost (the approved maximum quantum);
 *   ₹0.30–₹0.35 of normalized actual cost is one credit.
 *
 * ⚠️ THIS IS EVIDENCE ONLY. It does not reserve, settle, refund or otherwise
 * touch the credit ledger. Mavly generation runs keep their fixed policy price;
 * provider spend is reported truthfully so an operator can reconcile it.
 *
 * ⚠️ NO INVENTED FX. A USD cost is converted only with the operator's explicit
 * `MAVLY_USD_INR_RATE`, its source and capture timestamp. When any is missing,
 * `inrPaise` stays `null` and the reason is recorded — never zero and never an
 * assumed rate. An absent provider cost stays unknown for the same reason.
 *
 * Pure: the caller passes the environment; no clock, no I/O, no model.
 */

import {
  normalizeProviderCost,
  type AccountingFailureCode,
} from "@/lib/credits/accounting";
import { imageCostConfig } from "@/lib/images/cost";

export type GenerationCostEvidenceCode =
  | AccountingFailureCode
  | "unknown_cost"
  | "missing_rate_source"
  | "missing_capture_time";

export interface GenerationCostEvidence {
  /** The provider's currency, preserved verbatim. */
  providerCurrency: "USD";
  /** The provider's reported amount, or null when it did not report one. */
  providerCostUsd: number | null;
  /** True only when the provider amount AND an explicit FX rate were usable. */
  known: boolean;
  /** Paise as a decimal string so the durable JSON attempt stays serializable. */
  inrPaise: string | null;
  /** ₹0.35-normalized credit equivalent, also as a decimal string. */
  credits: string | null;
  fxRateMicros: string | null;
  fxSource: string | null;
  fxCapturedAt: string | null;
  /** Machine-readable reason when the INR evidence is unknown. */
  code: GenerationCostEvidenceCode | null;
  /** Short, secret-free explanation for an operator log. */
  reason: string | null;
}

function usdAmount(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

/**
 * Derive INR evidence for ONE provider attempt. A null result is never
 * substituted with zero: both an unknown provider bill and an unpriced FX rate
 * produce `known: false`, `inrPaise: null` and a truthful reason.
 */
export function generationCostEvidence(
  providerCostUsd: number | null,
  env: NodeJS.ProcessEnv = process.env,
): GenerationCostEvidence {
  const amount = usdAmount(providerCostUsd);
  if (amount === null) {
    return {
      providerCurrency: "USD",
      providerCostUsd: null,
      known: false,
      inrPaise: null,
      credits: null,
      fxRateMicros: null,
      fxSource: null,
      fxCapturedAt: null,
      code: "unknown_cost",
      reason: "No non-negative provider-reported cost for this attempt.",
    };
  }

  const config = imageCostConfig(env);
  /**
   * The image adapter supplies a default source label, but generation evidence
   * must carry the operator's explicit source. A defaulted label would make a
   * historical figure look attributed when nobody recorded where it came from.
   */
  if (!(env.MAVLY_USD_INR_RATE_SOURCE ?? "").trim()) {
    return {
      providerCurrency: "USD",
      providerCostUsd: amount,
      known: false,
      inrPaise: null,
      credits: null,
      fxRateMicros: config.fxRateMicros?.toString() ?? null,
      fxSource: null,
      fxCapturedAt: config.fxCapturedAt || null,
      code: "missing_rate_source",
      reason:
        "The INR exchange rate has no explicit operator source (MAVLY_USD_INR_RATE_SOURCE).",
    };
  }
  if (!config.fxConfigured) {
    return {
      providerCurrency: "USD",
      providerCostUsd: amount,
      known: false,
      inrPaise: null,
      credits: null,
      fxRateMicros: config.fxRateMicros?.toString() ?? null,
      fxSource: config.fxSource,
      fxCapturedAt: config.fxCapturedAt || null,
      code:
        config.fxRateMicros === null
          ? "missing_exchange_rate"
          : config.fxCapturedAt
            ? "invalid_exchange_rate"
            : "missing_capture_time",
      reason: config.problem,
    };
  }

  const normalized = normalizeProviderCost({
    amount,
    currency: "USD",
    fxRateMicros: config.fxRateMicros,
    fxSource: config.fxSource,
    fxCapturedAt: config.fxCapturedAt,
  });
  if ("code" in normalized) {
    return {
      providerCurrency: "USD",
      providerCostUsd: amount,
      known: false,
      inrPaise: null,
      credits: null,
      fxRateMicros: config.fxRateMicros.toString(),
      fxSource: config.fxSource,
      fxCapturedAt: config.fxCapturedAt,
      code: normalized.code,
      reason: normalized.error,
    };
  }

  return {
    providerCurrency: "USD",
    providerCostUsd: amount,
    known: true,
    inrPaise: normalized.data.inrPaise.toString(),
    credits: normalized.data.credits.toString(),
    fxRateMicros: normalized.data.fxRateMicros?.toString() ?? null,
    fxSource: normalized.data.fxSource,
    fxCapturedAt: normalized.data.fxCapturedAt,
    code: null,
    reason: null,
  };
}
