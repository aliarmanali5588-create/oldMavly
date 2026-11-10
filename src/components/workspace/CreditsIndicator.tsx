"use client";

import * as React from "react";
import Image from "next/image";
import Link from "next/link";
import { cn } from "@/lib/utils";
import { vcaasApi } from "@/lib/vcaas";

// The desktop and mobile workspace headers mount together; share their balance read.
let inFlightCreditsRequest: Promise<number | null> | null = null;

function fetchAvailableCredits(): Promise<number | null> {
  if (!inFlightCreditsRequest) {
    inFlightCreditsRequest = vcaasApi
      .credits()
      .then((result) => {
        const available = result.ok ? result.data?.available : null;
        return result.ok && result.data?.enabled && typeof available === "number"
          ? available
          : null;
      })
      .finally(() => {
        inFlightCreditsRequest = null;
      });
  }
  return inFlightCreditsRequest;
}

/**
 * Available-credit indicator for dashboard and workspace headers.
 *
 * ⚠️ THE OLD COMPONENT RENDERED A HARDCODED `10`. There is now a real credit
 * account, so this component reads it from `GET /vcaas/credits` — the same
 * authoritative number the ledger and the run pipeline use.
 *
 * It shows AVAILABLE credits (balance − active holds), which is what a new
 * generation can actually spend. A disabled deployment or a failed read shows
 * "—", never a fabricated number.
 *
 * The value is refreshed when `refreshKey` changes (the workspace passes the
 * run state, so a finished run updates the balance) and once on mount.
 */
export interface CreditsIndicatorProps {
  className?: string;
  /** Explicit value, for a caller that already has the account. */
  credits?: number;
  /** Change this token to refetch, e.g. when a generation run ends. */
  refreshKey?: string | number;
}

export function CreditsIndicator({ className, credits, refreshKey }: CreditsIndicatorProps) {
  const explicit = typeof credits === "number";
  /** `undefined` = still loading; `null` = known unavailable. */
  const [accountCredits, setAccountCredits] = React.useState<number | null | undefined>(undefined);

  React.useEffect(() => {
    if (explicit) return;
    let active = true;
    setAccountCredits(undefined);

    fetchAvailableCredits()
      .then((result) => {
        if (!active) return;
        setAccountCredits(result);
      })
      .catch(() => {
        if (active) setAccountCredits(null);
      });

    return () => {
      active = false;
    };
  }, [explicit, refreshKey]);

  const value = explicit ? credits : accountCredits;
  const label = value === undefined ? "…" : value === null ? "—" : String(value);
  const title =
    value === null
      ? "Credits are unavailable"
      : value === undefined
        ? "Loading credits"
        : "Available credits";

  return (
    <Link
      href="/credit-topup"
      data-testid="workspace-credits-indicator"
      aria-label={`Credits: ${label}. View credit balance and top up.`}
      title={`${title}. View credit balance and top up.`}
      className={cn(
        "inline-flex h-11 min-w-[4.5rem] items-center justify-center gap-1.5 rounded-full px-2.5",
        "border border-[var(--clay-line)] bg-card text-foreground shadow-[var(--clay-elev-1)]",
        "shrink-0 whitespace-nowrap select-none clay-press outline-none",
        "transition-[box-shadow,background-color,border-color] hover:border-[var(--clay-line-strong)] hover:shadow-[var(--clay-elev-2)]",
        "active:shadow-[var(--clay-well-1)] focus-visible:shadow-[var(--clay-focus)]",
        "sm:min-w-[5.5rem] sm:gap-2 sm:px-3",
        className
      )}
    >
      <Image
        src="/svg/credit.webp"
        alt=""
        width={20}
        height={20}
        className="h-5 w-5 shrink-0 object-contain"
        priority
        unoptimized
      />
      <span className="text-sm font-semibold tabular-nums leading-none">
        {label}
      </span>
    </Link>
  );
}
