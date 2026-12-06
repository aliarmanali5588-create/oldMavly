"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Check, Copy, Gift, Share2, UserPlus, Wallet } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import type { ProfileSummary } from "@/lib/user-profile";

/**
 * ═══ REFER & EARN ═══════════════════════════════════════════════════════════
 *
 * "Refer friends, earn credits." — the share link, the three steps, and the
 * condition that decides whether a referral pays out at all.
 *
 * ⚠️ THE CONDITION IS THE POINT OF THIS SCREEN. A referral only qualifies when
 * the invited account actually subscribes to Pro. A friend who signs up and stays
 * on Free earns nothing, and the notice saying so is rendered above the link —
 * not in fine print under it — because a user who misses it will feel misled
 * later, and they would be right.
 *
 * ⚠️ NO REFERRAL ENDPOINT EXISTS IN THIS DEPLOYMENT. The link is composed in the
 * browser from the signed-in account's own id, and `?ref=` is not yet read by the
 * sign-in flow, so nothing records who invited whom. The UI is the share surface;
 * attribution and the credit grant need a server route before a referral can
 * actually pay out. The copy below is written for that finished behaviour and the
 * condition that gates it, not as a claim about code that is not there yet.
 *
 * ⚠️ STRICTLY LIGHT. Fixed white / #fffcfb surfaces, no `dark:` variants.
 */

const CREDITS_PER_REFERRAL = 100;

/** A short, stable, URL-safe code derived from the account id. */
function referralCodeFor(profile: ProfileSummary | null): string | null {
  if (!profile?.id) return null;
  const compact = profile.id.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
  if (compact.length < 6) return null;
  return compact.slice(0, 10);
}

export function ReferEarnModal({
  open,
  onOpenChange,
  profile,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profile: ProfileSummary | null;
}) {
  const [copied, setCopied] = useState(false);
  const [origin, setOrigin] = useState<string | null>(null);

  // Read the origin after mount: the server has no idea which host the user is on.
  useEffect(() => {
    if (!open) return;
    setCopied(false);
    setOrigin(window.location.origin);
  }, [open]);

  const code = referralCodeFor(profile);
  const link = useMemo(() => {
    if (!origin || !code) return null;
    return `${origin}/login?ref=${code}`;
  }, [origin, code]);

  const copyLink = async () => {
    if (!link) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(link);
      } else {
        const area = document.createElement("textarea");
        area.value = link;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.top = "-1000px";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        document.execCommand("copy");
        document.body.removeChild(area);
      }
      setCopied(true);
      toast.success("Referral link copied");
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error("Couldn't copy the link. Select it and copy manually.");
    }
  };

  const steps = [
    {
      id: "share",
      icon: Share2,
      title: "Share your link",
      body: "Send your referral link to friends who build websites.",
    },
    {
      id: "join",
      icon: UserPlus,
      title: "They sign up",
      body: "Your friend creates a Mavly account with your link.",
    },
    {
      id: "pro",
      icon: Gift,
      title: "They subscribe to Pro",
      body: `Once their Pro plan is active, ${CREDITS_PER_REFERRAL} credits land in your account.`,
    },
  ];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton
        className="flex max-h-[92dvh] max-w-[calc(100%-1.5rem)] flex-col gap-0 overflow-hidden rounded-2xl border border-slate-200 bg-white p-0 text-[var(--ink)] shadow-xl sm:max-w-lg"
      >
        <div className="shrink-0 border-b border-slate-200 bg-[#fffcfb] px-5 py-4 pr-14">
          <DialogTitle className="text-[15px] font-semibold tracking-tight text-[var(--ink)]">
            Refer friends, earn credits.
          </DialogTitle>
          <DialogDescription className="mt-0.5 text-xs text-slate-500">
            Invite a friend to Mavly and earn {CREDITS_PER_REFERRAL} credits when they subscribe to
            Pro.
          </DialogDescription>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          {/* ⚠️ THE MANDATORY CONDITION — first thing in the body, not fine print. */}
          <div
            role="note"
            aria-label="Referral condition"
            className="rounded-2xl border border-[#fed7aa] bg-[#fff7ed] p-3.5"
          >
            <div className="flex items-start gap-2.5">
              <span className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-white text-[#c2410c] ring-1 ring-[#fed7aa]">
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="text-[12px] font-bold uppercase tracking-wider text-[#9a3412]">
                  Referral bonus condition
                </p>
                <p className="mt-1 text-[12px] leading-relaxed text-[#7c2d12]">
                  Your friend <strong>must purchase the Pro plan</strong> for the referral to
                  qualify. If they sign up but do not subscribe to Pro,{" "}
                  <strong>no referral bonus or credits will be awarded</strong>.
                </p>
              </div>
            </div>
          </div>

          {/* Referral link */}
          <div className="mt-5">
            <label
              htmlFor="referral-link"
              className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500"
            >
              Your referral link
            </label>
            <div className="mt-1.5 flex flex-col gap-2 sm:flex-row">
              <input
                id="referral-link"
                readOnly
                value={link ?? ""}
                placeholder={link ? undefined : "Sign in to get your link"}
                onFocus={(event) => event.currentTarget.select()}
                className="h-10 min-w-0 flex-1 rounded-xl border border-slate-200 bg-[var(--surface-2)] px-3.5 font-mono text-[11px] text-[var(--ink)] outline-none focus-visible:border-[var(--ink)] focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
              />
              <Button
                type="button"
                onClick={copyLink}
                disabled={!link}
                className="h-10 shrink-0 rounded-xl bg-[var(--primary)] px-4 text-xs font-semibold text-white hover:bg-[#1d4ed8]"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{copied ? "Copied" : "Copy Link"}</span>
              </Button>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500">
              Credits are added to your account after your friend&apos;s Pro subscription is
              confirmed.
            </p>
          </div>

          {/* Step cards */}
          <div className="mt-5 space-y-2">
            {steps.map((step, index) => {
              const Icon = step.icon;
              return (
                <div
                  key={step.id}
                  className="flex items-start gap-3 rounded-2xl border border-slate-200 bg-white p-3.5"
                >
                  <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg bg-[var(--tint)] text-[var(--ink)]">
                    <Icon className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-semibold text-[var(--ink)]">
                      <span className="mr-1.5 text-slate-400">{index + 1}.</span>
                      {step.title}
                    </p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-slate-500">
                      {step.body}
                    </p>
                  </div>
                  {step.id === "pro" && (
                    <span className="shrink-0 rounded-full border border-[#bbf7d0] bg-[#f0fdf4] px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-[#15803d]">
                      +{CREDITS_PER_REFERRAL}
                    </span>
                  )}
                </div>
              );
            })}
          </div>

          {/* The reward line */}
          <div className="mt-5 flex items-center justify-between gap-3 rounded-2xl border border-slate-200 bg-[#fffcfb] px-4 py-3">
            <div className="flex items-center gap-2.5">
              <span className="grid h-8 w-8 place-items-center rounded-lg bg-white text-[var(--ink)] ring-1 ring-[var(--line)]">
                <Wallet className="h-4 w-4" aria-hidden="true" />
              </span>
              <div>
                <p className="text-[13px] font-semibold text-[var(--ink)]">
                  {CREDITS_PER_REFERRAL} credits
                </p>
                <p className="text-[11px] text-slate-500">per successful referral</p>
              </div>
            </div>
            <Link
              href="/upgrade"
              onClick={() => onOpenChange(false)}
              className="shrink-0 text-[11px] font-semibold text-[var(--ink)] hover:underline"
            >
              See Pro
            </Link>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
