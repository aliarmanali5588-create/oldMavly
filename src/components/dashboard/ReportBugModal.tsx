"use client";

import { useEffect, useState } from "react";
import { Bug, Mail, Send } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import type { ProfileSummary } from "@/lib/user-profile";

/**
 * ═══ REPORT A BUG ═══════════════════════════════════════════════════════════
 *
 * A short report form that hands the description to the support inbox through
 * the user's own mail client.
 *
 * ⚠️ NO BUG ENDPOINT EXISTS, AND THIS DOES NOT PRETEND ONE DOES. There is no
 * ticket API in this deployment, so the form composes a `mailto:` with the details
 * already filled in and says so on the button. A "submitted" toast over a request
 * that never left the browser would be a lie the user pays for later.
 *
 * ⚠️ STRICTLY LIGHT. Fixed white / #fffcfb surfaces, no `dark:` variants.
 */

const SUPPORT_EMAIL = "support@mavly.xyz";

export function ReportBugModal({
  open,
  onOpenChange,
  profile,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profile: ProfileSummary | null;
}) {
  const [summary, setSummary] = useState("");
  const [details, setDetails] = useState("");

  useEffect(() => {
    if (!open) return;
    setSummary("");
    setDetails("");
  }, [open]);

  const canSend = summary.trim().length > 0 && details.trim().length > 0;

  const send = () => {
    if (!canSend) return;

    const page = typeof window !== "undefined" ? window.location.href : "";
    const body = [
      details.trim(),
      "",
      "— — —",
      `Page: ${page}`,
      profile?.email ? `Account: ${profile.email}` : null,
      `Browser: ${typeof navigator !== "undefined" ? navigator.userAgent : "unknown"}`,
    ]
      .filter(Boolean)
      .join("\n");

    const href = `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(
      `Bug report: ${summary.trim()}`,
    )}&body=${encodeURIComponent(body)}`;

    window.location.href = href;
    toast.success("Opening your email app with the report filled in");
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton
        className="flex max-h-[92dvh] max-w-[calc(100%-1.5rem)] flex-col gap-0 overflow-hidden rounded-2xl border border-slate-200 bg-white p-0 text-[var(--ink)] shadow-xl sm:max-w-lg"
      >
        <div className="shrink-0 border-b border-slate-200 bg-[#fffcfb] px-5 py-4 pr-14">
          <DialogTitle className="flex items-center gap-2 text-[15px] font-semibold tracking-tight text-[var(--ink)]">
            <span className="grid h-7 w-7 place-items-center rounded-lg bg-[var(--tint)] text-[var(--ink)]">
              <Bug className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            Report a bug
          </DialogTitle>
          <DialogDescription className="mt-1 text-xs text-slate-500">
            Tell us what went wrong and we&apos;ll look into it.
          </DialogDescription>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          <div className="space-y-4">
            <div className="space-y-1.5">
              <label
                htmlFor="bug-summary"
                className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500"
              >
                What went wrong
              </label>
              <Input
                id="bug-summary"
                value={summary}
                onChange={(event) => setSummary(event.target.value)}
                placeholder="Short summary, e.g. Preview stays blank after a build"
                maxLength={140}
                className="h-10 rounded-xl border-slate-200 bg-white text-[13px]"
              />
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="bug-details"
                className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500"
              >
                Details
              </label>
              <Textarea
                id="bug-details"
                value={details}
                onChange={(event) => setDetails(event.target.value)}
                placeholder="What you did, what you expected, and what happened instead. Include the project ID from the URL if it is about a project."
                rows={5}
                className="min-h-[120px] rounded-xl border-slate-200 bg-white text-[13px]"
              />
            </div>

            <p className="text-[11px] leading-relaxed text-slate-500">
              The page address, your account email and your browser are attached automatically so
              we can reproduce it.
            </p>
          </div>

          <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              className="h-9 rounded-xl border-slate-200 text-xs font-semibold"
            >
              Cancel
            </Button>
            <Button
              type="button"
              onClick={send}
              disabled={!canSend}
              className="h-9 rounded-xl bg-[var(--primary)] px-4 text-xs font-semibold text-white hover:bg-[#1d4ed8]"
            >
              <Send className="h-3.5 w-3.5" aria-hidden="true" />
              <span>Send report</span>
            </Button>
          </div>

          <p className="mt-3 flex items-center justify-center gap-1.5 text-[11px] text-slate-400">
            <Mail className="h-3 w-3" aria-hidden="true" />
            <span>Opens your mail app addressed to {SUPPORT_EMAIL}</span>
          </p>
        </div>
      </DialogContent>
    </Dialog>
  );
}
