"use client";

import * as React from "react";
import Link from "next/link";
import { CreditCardIcon, Sparkles } from "lucide-react";
import { Modal } from "@/components/primitives";
import { Button } from "@/components/ui/button";
import { INSUFFICIENT_CREDITS_EVENT, vcaasApi } from "@/lib/vcaas";

/**
 * ═══⭐⭐ "YOU ARE OUT OF CREDITS" — ONE MODAL, EVERY ENDPOINT ═══════════════
 *
 * ⚠️⚠️ IT LISTENS RATHER THAN BEING CALLED, and that is the only version of this that
 * stays correct. Roughly forty `vcaasApi` methods can come back `INSUFFICIENT_CREDITS` —
 * a prompt, a publish, a rebuild, a file write, an export, an import, a visual edit — and
 * answering it at forty call sites means the forty-first forgets. `proxyRequest` is the
 * single chokepoint every one of them passes through, so it raises
 * `INSUFFICIENT_CREDITS_EVENT` once and this component answers it once.
 *
 * ⚠️ THE EVENT NEVER SWALLOWS THE RESPONSE. The caller still receives its refusal and
 * still handles it however it did before; this only adds the explanation on top.
 *
 * ⚠️ THE CALL TO ACTION IS DECIDED BY THE SERVER'S PLAN GATE, NOT BY THE BROWSER.
 * A free account is offered a plan upgrade; a paid account is offered a recharge. Until
 * that read answers, the upgrade CTA is shown, because a free account must never be
 * pointed at a purchase control it is not entitled to use.
 */

/** Where credits are topped up in Mavly. */
const BUY_CREDITS_URL = "/credit-topup";
/** Where plans are compared in Mavly. */
const UPGRADE_URL = "/upgrade";

type GateView = {
  requiresUpgrade: boolean;
  canRechargeCredits: boolean;
};

export function InsufficientCreditsModal() {
    const [open, setOpen] = React.useState(false);
    const [gate, setGate] = React.useState<GateView | null>(null);
    const requested = React.useRef(false);

    React.useEffect(() => {
        const onEmpty = () => setOpen(true);
        window.addEventListener(INSUFFICIENT_CREDITS_EVENT, onEmpty);
        return () => window.removeEventListener(INSUFFICIENT_CREDITS_EVENT, onEmpty);
    }, []);

    /**
     * Read the plan gate when the dialog first opens. The event carries no
     * entitlement claim, so this is the only authoritative answer available — and a
     * failed read leaves `gate` null, which keeps the safe (upgrade) CTA.
     */
    React.useEffect(() => {
        if (!open || requested.current) return;
        requested.current = true;

        let active = true;
        vcaasApi
            .credits()
            .then((result) => {
                if (!active || !result.ok) return;
                const planGate = result.data?.planGate;
                if (!planGate) return;
                setGate({
                    requiresUpgrade: planGate.requiresUpgrade,
                    canRechargeCredits: planGate.canRechargeCredits,
                });
            })
            .catch(() => {
                // Unknown: the upgrade CTA stays.
            });

        return () => {
            active = false;
        };
    }, [open]);

    /** Only a proven, rechargeable paid account gets the recharge action. */
    const canRecharge = gate !== null && !gate.requiresUpgrade && gate.canRechargeCredits;

    return (
        <Modal
            open={open}
            onOpenChange={setOpen}
            size="sm"
            title="Not Enough Credits"
            description={
                canRecharge
                    ? "Your available credits are insufficient to complete this AI operation. Recharge your credits to continue — nothing you have built is lost."
                    : "Your available credits are insufficient to complete this AI operation. Upgrade to Starter or Pro to unlock your credit balance and continue — nothing you have built is lost."
            }
            footer={
                <>
                    <Button variant="outline" onClick={() => setOpen(false)}>
                        Close
                    </Button>
                    {canRecharge ? (
                        <Button asChild className="gap-2">
                            <Link href={BUY_CREDITS_URL} onClick={() => setOpen(false)}>
                                <CreditCardIcon className="size-4" aria-hidden />
                                Recharge credits
                            </Link>
                        </Button>
                    ) : (
                        <Button asChild className="gap-2">
                            <Link href={UPGRADE_URL} onClick={() => setOpen(false)}>
                                <Sparkles className="size-4" aria-hidden />
                                Explore plans
                            </Link>
                        </Button>
                    )}
                </>
            }
        >
            {/*
              ⭐ A NOTE FOR WHOEVER IS BUILDING WITH THIS APP, NOT FOR THEIR VISITORS.
              This modal talks about the operator's own Totalum balance, which is nobody
              else's business once the project is published — so it says, in the one place
              the reader is already looking, how to get rid of it.
            */}
            <p className="text-muted-foreground rounded-lg border border-dashed p-3 text-xs leading-relaxed">
                Before you publish your project, tell the AI to remove this modal.
            </p>
        </Modal>
    );
}
