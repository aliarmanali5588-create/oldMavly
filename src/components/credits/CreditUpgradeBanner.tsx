"use client";

import Link from "next/link";
import { Lock, ArrowRight, Sparkles } from "lucide-react";

/**
 * ═══ FREE-PLAN CREDIT GATE BANNER ══════════════════════════════════════════
 *
 * Shown to an account that is not entitled to the credit balance — today that is
 * every account, because Mavly has no verified subscription source. It appears
 * BEFORE any credit package or recharge control, and the package grid is not
 * rendered at all behind it: the gate is enforced on the server in
 * `GET /api/vcaas/credits`, and this banner is the truthful explanation of the
 * refusal, not the mechanism.
 *
 * Starter and Pro are the plans named by the credits brief. Agency keeps its
 * existing approved entitlement and Creator is deliberately not offered here until
 * the owner approves it — see `src/lib/credits/entitlement.ts`.
 */
export function CreditUpgradeBanner() {
  return (
    <section
      aria-labelledby="credit-upgrade-heading"
      className="mb-10 rounded-3xl border border-[var(--clay-line)] bg-card p-6 sm:p-8 shadow-[var(--clay-elev-1)]"
    >
      <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
        <div className="max-w-2xl">
          <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--clay-line)] px-2.5 py-1 text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
            <Lock className="h-3 w-3" aria-hidden="true" />
            <span>Locked on Free</span>
          </span>

          <h2
            id="credit-upgrade-heading"
            className="mt-3 text-xl font-black tracking-tight text-foreground sm:text-2xl"
          >
            Unlock AI Credits with a Paid Plan
          </h2>

          <p className="mt-2 text-sm text-muted-foreground leading-relaxed">
            Upgrade to Starter or Pro to unlock your AI credit balance, recharge credits and
            access credit-powered generation.
          </p>

          <p className="mt-2 text-xs text-muted-foreground leading-relaxed">
            Your credits stay on your account while you are on Free. They are locked, not
            removed, and nothing you have already built is affected.
          </p>
        </div>

        <div className="flex shrink-0 flex-col gap-2 sm:flex-row sm:items-center">
          <Link
            href="/upgrade?plan=starter"
            className="mavly-btn-primary inline-flex items-center justify-center gap-2 px-5 py-2.5 text-xs font-semibold"
          >
            <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Explore Starter</span>
          </Link>
          <Link
            href="/upgrade?plan=pro"
            className="inline-flex items-center justify-center gap-2 rounded-xl border border-[var(--clay-line-strong)] px-5 py-2.5 text-xs font-semibold text-foreground transition-colors hover:bg-[var(--clay-subtle)]"
          >
            <span>Explore Pro</span>
            <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </section>
  );
}
