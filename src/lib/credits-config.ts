/**
 * ═══ CREDIT PACKS — COMPATIBILITY RE-EXPORT ═════════════════════════════════
 *
 * The canonical pack catalogue now lives beside the plans in
 * `src/lib/pricing-config.ts`, so a pricing page, an upgrade page and the
 * credit top-up screen can never drift apart.
 *
 * This module stays as the thin import surface the existing credit UI uses;
 * it defines no numbers of its own.
 */

import { CREDIT_PACKS, type CreditPack } from "@/lib/pricing-config";

export type CreditPackage = CreditPack;

export const PROVISIONAL_CREDIT_PACKAGES: CreditPack[] = CREDIT_PACKS;
