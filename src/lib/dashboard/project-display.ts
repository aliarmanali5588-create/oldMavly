/** Shared display, sorting, and refresh-event helpers for dashboard views. */

export const DASHBOARD_REFRESH_EVENT = "mavly:dashboard-refresh";

/** Notify the persistent dashboard sidebar and active views to re-sync projects and conversations. */
export function notifyDashboardRefresh(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(DASHBOARD_REFRESH_EVENT));
}

/**
 * A real label when one exists, otherwise the slug made readable.
 *
 * The local store writes a slug into `label` when the user did not type a separate
 * name, so a label that still looks like a slug is formatted rather than shown raw:
 * `my-app` -> `My App`. Anything with spaces or capitals is treated as a real name
 * and left exactly as the user wrote it. The stored id and route never change.
 */
export function displayProjectName(project: { projectId: string; label?: string | null }): string {
  const raw = project.label?.trim() || project.projectId;
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(raw)) return raw;
  const words = raw.replace(/[-_]+/g, " ").trim();
  if (!words) return raw;
  return words.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

/** Last change timestamp when present, otherwise creation timestamp. */
export function projectTimestamp(project: { createdAt: string; lastModifiedAt?: string }): number {
  const value = Date.parse(project.lastModifiedAt || project.createdAt);
  return Number.isFinite(value) ? value : 0;
}

/** Format a project creation or modification date for compact UI badges. */
export function formatProjectDate(project: { createdAt: string; lastModifiedAt?: string }): string {
  const value = Date.parse(project.lastModifiedAt || project.createdAt);
  if (!Number.isFinite(value)) return "";
  return new Date(value).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function formatConversationDate(value: string | null): string {
  if (!value) return "";
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return "";
  return new Date(parsed).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function formatConversationActivity(value: string | null): string {
  if (!value) return "";
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - parsed) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return formatConversationDate(value);
}
