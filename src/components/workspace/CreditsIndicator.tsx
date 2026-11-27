"use client";

import * as React from "react";
import Image from "next/image";
import { cn } from "@/lib/utils";
import { vcaasApi } from "@/lib/vcaas";

// The desktop and mobile workspace headers mount together; share their balance read.
type CreditsRead = {
  /** The plan gate closed: render nothing, not a dash. */
  hidden: boolean;
  /** `null` = the server did not return a number (error or missing migration). */
  available: number | null;
};

let inFlightCreditsRequest: Promise<CreditsRead> | null = null;

function fetchAvailableCredits(): Promise<CreditsRead> {
  if (!inFlightCreditsRequest) {
    inFlightCreditsRequest = vcaasApi
      .credits()
      .then((result) => {
        if (!result.ok) return { hidden: false, available: null };

        /**
         * ⚠️ THE PLAN GATE IS SERVER-SIDE AND AUTHORITATIVE. `canViewCreditBalance`
         * false means the numbers were removed from the payload: a free account
         * must not display a balance at all, so this component renders nothing
         * rather than a placeholder that implies one exists.
         */
        if (result.data?.planGate?.canViewCreditBalance === false) {
          return { hidden: true, available: null };
        }

        const available = result.data?.available;
        return {
          hidden: false,
          available: typeof available === "number" ? available : null,
        };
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
 * ⚠️ TWO THINGS DECIDE WHAT THIS SHOWS, AND NEITHER IS COSMETIC:
 *
 * 1. The **plan gate** (`planGate.canViewCreditBalance`). A free account has no
 *    entitled balance view, so the component renders nothing. It is hidden, not
 *    blanked, so the header keeps its layout without implying "0".
 * 2. The **enforcement flag** is NOT one of them. `enabled` says whether
 *    generation charges credits; it says nothing about what the account owns, so a
 *    deployment with deductions switched off still shows the real number.
 *
 * It shows AVAILABLE credits (balance − active holds), which is what a new
 * generation can actually spend. Only a failed/unauthorised read shows "—", never
 * a fabricated number.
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
  const [gateHidden, setGateHidden] = React.useState(false);

  React.useEffect(() => {
    if (explicit) return;
    let active = true;
    setAccountCredits(undefined);
    setGateHidden(false);

    fetchAvailableCredits()
      .then((result) => {
        if (!active) return;
        setGateHidden(result.hidden);
        setAccountCredits(result.available);
      })
      .catch(() => {
        if (active) setAccountCredits(null);
      });

    return () => {
      active = false;
    };
  }, [explicit, refreshKey]);

  // ⚠️ A free account has no entitled balance view: render nothing at all.
  if (!explicit && gateHidden) return null;

  const value = explicit ? credits : accountCredits;
  const label = value === undefined ? "…" : value === null ? "—" : String(value);
  const title =
    value === null
      ? "Credits are unavailable"
      : value === undefined
        ? "Loading credits"
        : "Available credits";

  return (
    <div
      role="status"
      data-testid="workspace-credits-indicator"
      aria-label={`${title}: ${label}`}
      title={title}
      className={cn(
        "inline-flex h-9 shrink-0 items-center gap-1 whitespace-nowrap text-foreground",
        className
      )}
    >
      <Image
        src="/svg/credit.webp"
        alt=""
        width={709}
        height={720}
        className="h-9 w-9 shrink-0 object-contain"
        priority
        unoptimized
      />
      <span className="text-sm font-semibold tabular-nums leading-none">
        {label}
      </span>
    </div>
  );
}
