/**
 * ═══ PLAN ENTITLEMENT — THE ONE CREDIT-ACCESS DECISION ══════════════════════
 *
 * ⚠️ THE FINDING THAT SHAPES THIS FILE. Mavly has **no subscription store**. There
 * is no `plans` table, no `subscriptions` table, no billing customer, and no
 * server-side plan column: `public.projects` has no plan, `admin_directory` reports
 * `plan: null`, and `/upgrade` is an inert "Checkout Not Yet Configured" dialog.
 * `PricingSection` is marketing copy; its `free|starter|creator|pro` ids are not
 * persisted anywhere.
 *
 * So this module does not read a plan — it *is* the one place a plan will be read
 * from once a verified source exists. `currentPlanAuthority()` is deliberately the
 * single seam: today it can only prove `free`, and every gate below fails closed
 * from that. Nothing in the UI or in a request body may supply a plan or a status;
 * a client that claims "pro" changes nothing.
 *
 * ═══ THE RULE ═══
 *
 *   free     → no balance visibility, no recharge, no credit spending
 *   starter  → all three, when the subscription is genuinely ACTIVE
 *   pro      → all three, when the subscription is genuinely ACTIVE
 *   agency   → preserved: treated as an unlocked paid tier (no new behaviour is
 *              invented for it)
 *   creator  → NOT unlocked. The credits brief names only Starter and Pro, and no
 *              Creator subscription state exists to verify. Fail closed, and let the
 *              owner approve it explicitly if that is the intent.
 *   anything else → treated as free, with an `unrecognized_plan` reason
 *
 * `pending`, `past_due`, `cancelled` and `expired` never unlock anything: an
 * unpaid or ended subscription is not an entitlement.
 *
 * Pure: no I/O, no clock, no environment. The plan comes in as an argument and is
 * only ever produced by the server.
 */

/** Plans the pricing surface knows about. */
export const PLAN_IDS = ["free", "starter", "creator", "pro", "agency"] as const;
export type PlanId = (typeof PLAN_IDS)[number];

/** The only plans that unlock credit access. */
export const CREDIT_UNLOCKED_PLANS: readonly PlanId[] = ["starter", "pro", "agency"];

/** Subscription states this gate distinguishes. */
export const SUBSCRIPTION_STATUSES = [
  "none",
  "active",
  "pending",
  "past_due",
  "cancelled",
  "expired",
] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** Why credit access is closed. Machine-readable; the copy lives in the UI. */
export type CreditGateReason =
  | "free_plan"
  | "unrecognized_plan"
  | "subscription_pending"
  | "subscription_past_due"
  | "subscription_cancelled"
  | "subscription_expired";

export interface CreditEntitlement {
  plan: PlanId;
  status: SubscriptionStatus;
  /** The server proved an active paid subscription. */
  active: boolean;
  canViewCreditBalance: boolean;
  canRechargeCredits: boolean;
  canSpendCredits: boolean;
  /** The upgrade experience is the correct answer for this caller. */
  requiresUpgrade: boolean;
  reason: CreditGateReason | null;
}

const LOCKED: Omit<CreditEntitlement, "plan" | "status" | "reason"> = {
  active: false,
  canViewCreditBalance: false,
  canRechargeCredits: false,
  canSpendCredits: false,
  requiresUpgrade: true,
};

const UNLOCKED: Omit<CreditEntitlement, "plan" | "status" | "reason"> = {
  active: true,
  canViewCreditBalance: true,
  canRechargeCredits: true,
  canSpendCredits: true,
  requiresUpgrade: false,
};

function isPlanId(value: string): value is PlanId {
  return (PLAN_IDS as readonly string[]).includes(value);
}

function isStatus(value: string): value is SubscriptionStatus {
  return (SUBSCRIPTION_STATUSES as readonly string[]).includes(value);
}

/**
 * Decide credit access for one account.
 *
 * ⚠️ FAIL CLOSED. An unknown plan, an unknown status, a missing status and a
 * non-active subscription all resolve to locked. There is no branch in which a
 * missing piece of evidence unlocks a balance, a recharge or a spend.
 */
export function creditEntitlementFor(
  plan: string | null | undefined,
  status: string | null | undefined,
): CreditEntitlement {
  const rawPlan = (plan ?? "").trim().toLowerCase();
  const rawStatus = (status ?? "").trim().toLowerCase();

  if (!rawPlan) {
    return {
      plan: "free",
      status: "none",
      ...LOCKED,
      reason: "free_plan",
    };
  }
  if (!isPlanId(rawPlan)) {
    return {
      plan: "free",
      status: isStatus(rawStatus) ? rawStatus : "none",
      ...LOCKED,
      reason: "unrecognized_plan",
    };
  }

  const resolvedPlan = rawPlan;
  // A status that cannot be parsed is not an active subscription.
  const resolvedStatus: SubscriptionStatus = isStatus(rawStatus) ? rawStatus : "none";

  if (resolvedPlan === "free") {
    return { plan: resolvedPlan, status: resolvedStatus, ...LOCKED, reason: "free_plan" };
  }

  if (!CREDIT_UNLOCKED_PLANS.includes(resolvedPlan)) {
    // `creator`: a real plan id with no approved credit entitlement.
    return {
      plan: resolvedPlan,
      status: resolvedStatus,
      ...LOCKED,
      reason: "free_plan",
    };
  }

  if (resolvedStatus !== "active") {
    return {
      plan: resolvedPlan,
      status: resolvedStatus,
      ...LOCKED,
      reason:
        resolvedStatus === "past_due"
          ? "subscription_past_due"
          : resolvedStatus === "cancelled"
            ? "subscription_cancelled"
            : resolvedStatus === "expired"
              ? "subscription_expired"
              : // `none` and `pending`: the payment has not been proven.
                "subscription_pending",
    };
  }

  return { plan: resolvedPlan, status: resolvedStatus, ...UNLOCKED, reason: null };
}

/**
 * Where the plan comes from. **One seam, and today it can only prove `free`.**
 *
 * ⚠️ DO NOT ADD A CLIENT-SUPPLIED PLAN HERE, and do not read a plan from user
 * metadata, a cookie, a query parameter or local storage. When a verified
 * subscription source exists, it replaces this function's body and nothing else:
 * the entitlement rules above and every caller stay unchanged.
 *
 * `source: "unavailable"` is reported to the caller so no surface can claim a plan
 * it did not verify.
 */
export const PLAN_SOURCE_UNAVAILABLE = "unavailable" as const;

export interface PlanAuthority {
  plan: PlanId;
  status: SubscriptionStatus;
  source: typeof PLAN_SOURCE_UNAVAILABLE;
}

export function currentPlanAuthority(): PlanAuthority {
  /**
   * No subscription table, no billing customer and no verified payment exist in
   * this build, so the only truthful answer is the free plan.
   */
  return { plan: "free", status: "none", source: PLAN_SOURCE_UNAVAILABLE };
}
