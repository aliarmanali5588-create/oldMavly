"use client";

import { ArrowRight } from "lucide-react";
import { useEffect, useState } from "react";

interface AnnouncementResponse {
  message: string;
}

/**
 * Slim promotional announcement strip.
 * Reads the live public announcement on mount; renders nothing if empty or failed.
 */
export function AnnouncementBanner() {
  const [announcement, setAnnouncement] = useState<AnnouncementResponse | null>(null);

  useEffect(() => {
    const controller = new AbortController();

    fetch("/api/public/announcement", {
      cache: "no-store",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) return null;
        const payload = (await response.json().catch(() => null)) as
          | { ok?: boolean; data?: AnnouncementResponse | null }
          | null;
        if (payload?.ok !== true || !payload.data || typeof payload.data.message !== "string") {
          return null;
        }
        const message = payload.data.message.trim();
        return message === "" ? null : { message };
      })
      .then((nextAnnouncement) => {
        if (!controller.signal.aborted) setAnnouncement(nextAnnouncement);
      })
      .catch(() => {
        if (!controller.signal.aborted) setAnnouncement(null);
      });

    return () => controller.abort();
  }, []);

  if (!announcement) return null;

  return (
    <aside
      role="status"
      aria-live="polite"
      className="w-full bg-[var(--brand-pink)] text-white"
    >
      <div className="mx-auto flex max-w-7xl items-center justify-center gap-2 px-4 py-1.5 text-center text-xs font-medium tracking-tight sm:px-8 sm:text-[13px]">
        <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-white/85" aria-hidden="true" />
        <p className="min-w-0 truncate leading-snug">{announcement.message}</p>
        <ArrowRight className="h-3.5 w-3.5 shrink-0 opacity-85" aria-hidden="true" />
      </div>
    </aside>
  );
}
