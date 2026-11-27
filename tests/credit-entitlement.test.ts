/**
 * ═══ PLAN ENTITLEMENT ════════════════════════════════════════════════════════
 *
 * `src/lib/credits/entitlement.ts` is executed here: the fail-closed rules are the
 * tested behaviour, not a description of it.
 *
 * ⚠️ NOTHING IN THIS FILE PROVES ANY ACCOUNT IS (OR IS NOT) PAID. Mavly has no
 * subscription store, so `currentPlanAuthority()` can only answer `free`; the
 * paid-plan branches below are exercised by supplying a plan the way a future
 * verified source would.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

import {
  CREDIT_UNLOCKED_PLANS,
  creditEntitlementFor,
  currentPlanAuthority,
} from "../src/lib/credits/entitlement";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const API = read("src/lib/mavly/api.ts");
const INDICATOR = read("src/components/workspace/CreditsIndicator.tsx");
const TOPUP = read("src/app/credit-topup/credit-topup-client.tsx");
const MODAL = read("src/components/workspace/InsufficientCreditsModal.tsx");

// ── Free plan ─────────────────────────────────────────────────────────────

test("a free account can see nothing, spend nothing and recharge nothing", () => {
  for (const plan of ["free", "", null, undefined]) {
    const entitlement = creditEntitlementFor(plan, "none");
    assert.equal(entitlement.plan, "free");
    assert.equal(entitlement.active, false);
    assert.equal(entitlement.canViewCreditBalance, false);
    assert.equal(entitlement.canRechargeCredits, false);
    assert.equal(entitlement.canSpendCredits, false);
    assert.equal(entitlement.requiresUpgrade, true);
    assert.equal(entitlement.reason, "free_plan");
  }
});

test("an unrecognised plan is treated as free, not as its own paid tier", () => {
  const entitlement = creditEntitlementFor("platinum", "active");
  assert.equal(entitlement.plan, "free");
  assert.equal(entitlement.requiresUpgrade, true);
  assert.equal(entitlement.reason, "unrecognized_plan");
  assert.equal(entitlement.canViewCreditBalance, false);
});

test("Creator is not an approved credit tier", () => {
  const entitlement = creditEntitlementFor("creator", "active");
  assert.equal(entitlement.requiresUpgrade, true);
  assert.equal(entitlement.canViewCreditBalance, false);
  assert.equal((CREDIT_UNLOCKED_PLANS as readonly string[]).includes("creator"), false);
});

// ── Paid plans ────────────────────────────────────────────────────────────

test("Starter and Pro unlock credit access only while genuinely active", () => {
  for (const plan of ["starter", "pro"]) {
    const entitlement = creditEntitlementFor(plan, "active");
    assert.equal(entitlement.plan, plan);
    assert.equal(entitlement.active, true);
    assert.equal(entitlement.canViewCreditBalance, true);
    assert.equal(entitlement.canRechargeCredits, true);
    assert.equal(entitlement.canSpendCredits, true);
    assert.equal(entitlement.requiresUpgrade, false);
    assert.equal(entitlement.reason, null);
  }
});

test("Agency keeps its existing approved entitlement", () => {
  const entitlement = creditEntitlementFor("agency", "active");
  assert.equal(entitlement.active, true);
  assert.equal(entitlement.canViewCreditBalance, true);
});

test("case and whitespace in the stored plan do not change the decision", () => {
  const entitlement = creditEntitlementFor("  STARTER ", " ACTIVE ");
  assert.equal(entitlement.plan, "starter");
  assert.equal(entitlement.status, "active");
  assert.equal(entitlement.canViewCreditBalance, true);
});

// ── Unpaid states ─────────────────────────────────────────────────────────

test("pending, failed, cancelled and expired subscriptions unlock nothing", () => {
  const cases: Array<[string, string]> = [
    ["pending", "subscription_pending"],
    ["none", "subscription_pending"],
    ["past_due", "subscription_past_due"],
    ["cancelled", "subscription_cancelled"],
    ["expired", "subscription_expired"],
  ];

  for (const [status, reason] of cases) {
    for (const plan of ["starter", "pro", "agency"]) {
      const entitlement = creditEntitlementFor(plan, status);
      assert.equal(entitlement.active, false, `${plan}/${status}`);
      assert.equal(entitlement.canViewCreditBalance, false);
      assert.equal(entitlement.canRechargeCredits, false);
      assert.equal(entitlement.canSpendCredits, false);
      assert.equal(entitlement.requiresUpgrade, true);
      assert.equal(entitlement.reason, reason, `${plan}/${status}`);
    }
  }
});

test("an unparseable subscription status is not an active subscription", () => {
  for (const status of ["", null, undefined, "ACTIVE!", "trialing"]) {
    const entitlement = creditEntitlementFor("pro", status);
    assert.equal(entitlement.status, "none");
    assert.equal(entitlement.active, false);
    assert.equal(entitlement.canViewCreditBalance, false);
  }
});

// ── The single plan source ────────────────────────────────────────────────

test("the plan authority proves only the free plan, and says so", () => {
  const authority = currentPlanAuthority();
  assert.equal(authority.plan, "free");
  assert.equal(authority.status, "none");
  assert.equal(authority.source, "unavailable");
});

// ── Server-side enforcement, not frontend-only ────────────────────────────

test("the credits route removes a gated balance from the payload", () => {
  // Applied in the handler, before the window is written.
  assert.ok(API.includes("currentPlanAuthority()"));
  assert.ok(API.includes("creditEntitlementFor(authority.plan, authority.status)"));
  assert.ok(API.includes("planGate: publicPlanGate(entitlement, authority.source)"));
  // The numbers are stripped, not merely ignored by the client.
  assert.ok(API.includes("balance: null, reserved: null, available: null"));
  assert.equal(
    /entitlement\.canViewCreditBalance\s*\n?\s*\?\s*\{\}\s*\n?\s*:\s*\{\s*balance: null/.test(API),
    true,
  );
});

test("no request field, cookie or header can supply a plan", () => {
  // The only plan input is the authority function's return value.
  assert.equal(/plan\s*:\s*(stringOf|record|body|query)/i.test(API), false);
  assert.equal(/planGate\s*=\s*recordOf/i.test(API), false);
  assert.equal(/\.plan\s*=\s*(?:stringOf|String)\(/.test(API), false);
});

test("the workspace indicator renders nothing instead of a dash when gated", () => {
  assert.ok(INDICATOR.includes("if (!explicit && gateHidden) return null;"));
  assert.ok(INDICATOR.includes("canViewCreditBalance === false"));
});

test("the top-up page shows the upgrade banner instead of the packages", () => {
  assert.ok(TOPUP.includes("CreditUpgradeBanner"));
  assert.ok(TOPUP.includes("packagesLocked"));
  assert.ok(TOPUP.includes('balanceState.status !== "known" || !balanceState.canRecharge'));
  // The grid is only rendered on the entitled branch of the conditional.
  assert.ok(TOPUP.indexOf("packagesLocked ? (") < TOPUP.indexOf("PROVISIONAL_CREDIT_PACKAGES.map"));
});

test("the insufficient-credits dialog offers upgrade to Free and recharge to paid", () => {
  assert.ok(MODAL.includes("Explore plans"));
  assert.ok(MODAL.includes("Recharge credits"));
  assert.ok(MODAL.includes("canRecharge = gate !== null && !gate.requiresUpgrade"));
  // Until the gate answers, the CTA stays on the safe (upgrade) branch.
  assert.ok(MODAL.includes("requested.current"));
});
