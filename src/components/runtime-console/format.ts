/**
 * Small, shared formatting helpers for the Runtime Console. Pure and
 * deterministic so the same value reads identically in a row, a card and a
 * copied report. "Unknown" is always an explicit string, never a zero.
 */

import { ACTIVITY_MESSAGE_KEYS, activityMessage, type ActivityMessageKey } from "@/lib/agent-activity/messages";

/** `1.24s`, `1m 04s`, `2h 11m`; null when there is no real value. */
export function formatDuration(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(2)}s`;
  const totalSeconds = Math.round(ms / 1_000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

/** `14:03:21.482`, in the viewer's locale; `—` for a missing/NaN value. */
export function formatClock(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (!Number.isNaN(parsed)) {
    const date = new Date(parsed);
    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(
      date.getSeconds(),
    ).padStart(2, "0")}.${String(date.getMilliseconds()).padStart(3, "0")}`;
  }
  return iso.slice(11, 23) || "—";
}

/** `29 Nov 2026, 14:03` for history rows. */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return iso;
  return new Date(parsed).toLocaleString(undefined, {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Token counts are grouped; a genuinely missing count is "Unavailable". */
export function formatTokens(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "Unavailable";
  return value.toLocaleString();
}

/** Provider-reported USD is precise; an unknown cost is never `$0.00`. */
export function formatUsd(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "Unavailable";
  if (value === 0) return "$0";
  if (value < 0.01) return `$${value.toFixed(6)}`;
  return `$${value.toFixed(4)}`;
}

/** Localized activity text when the key is known; a stable fallback otherwise. */
export function runtimeEventText(event: {
  messageKey: string;
  messageParams: Record<string, string | number>;
  locale: string;
}): string {
  if ((ACTIVITY_MESSAGE_KEYS as readonly string[]).includes(event.messageKey)) {
    try {
      return activityMessage(
        event.messageKey as ActivityMessageKey,
        event.locale,
        event.messageParams,
      ).text;
    } catch {
      // Fall through to the stable identifier.
    }
  }
  return event.messageKey.replace(/[._]+/g, " ");
}

export function shortId(value: string | null | undefined): string {
  if (!value) return "—";
  return value.length > 18 ? `${value.slice(0, 8)}…${value.slice(-6)}` : value;
}
