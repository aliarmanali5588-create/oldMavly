"use client";

import { useEffect, useRef, useState } from "react";
import { Monitor, Smartphone } from "lucide-react";
import { displayProjectName } from "@/lib/dashboard/project-display";

const PREVIEW_BASE_WIDTH = 1280;
const PREVIEW_BASE_HEIGHT = 800;

type PreviewStatus = "idle" | "checking" | "available" | "missing" | "error";

/**
 * Session-lifetime availability cache so paging/sorting does not repeat HEAD probes.
 * Network failures stay uncached so transient issues can recover.
 */
const previewAvailability = new Map<string, "available" | "missing">();

export function PreviewPlaceholder({ name, text, isRow }: { name: string; text: string; isRow: boolean }) {
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-1.5 bg-[var(--clay-sunken)] px-3 text-center">
      <div
        className={`flex items-center justify-center rounded-lg border border-[var(--clay-line)] bg-card shadow-[var(--clay-elev-1)] ${
          isRow ? "h-5 w-5" : "h-8 w-8"
        }`}
      >
        <Monitor className={`text-muted-foreground ${isRow ? "h-3 w-3" : "h-4 w-4"}`} />
      </div>
      <span
        className={`line-clamp-2 font-medium leading-snug text-muted-foreground ${
          isRow ? "text-[8px]" : "text-[11px]"
        }`}
        title={name}
      >
        {name}
      </span>
      <span className={`uppercase tracking-[0.12em] text-muted-foreground ${isRow ? "hidden" : "text-[8px]"}`}>
        {text}
      </span>
    </div>
  );
}

export function AndroidProjectPlaceholder({ isRow }: { isRow: boolean }) {
  return (
    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-1.5 bg-[var(--clay-sunken)] px-3 text-center">
      <div
        className={`flex items-center justify-center rounded-lg border border-[var(--clay-line)] bg-card shadow-[var(--clay-elev-1)] ${
          isRow ? "h-5 w-5" : "h-8 w-8"
        }`}
      >
        <Smartphone className={`text-muted-foreground ${isRow ? "h-3 w-3" : "h-4 w-4"}`} aria-hidden="true" />
      </div>
      <span className={`font-medium text-muted-foreground ${isRow ? "text-[8px]" : "text-[11px]"}`}>
        Android app
      </span>
      <span className={`text-muted-foreground ${isRow ? "hidden" : "text-[8px]"}`}>
        Kotlin/Compose source
      </span>
    </div>
  );
}

/** Lazy scaled preview tile backed by `/api/preview/{projectId}/`. */
export function ProjectPreview({
  project,
  variant = "card",
}: {
  project: { projectId: string; label?: string | null };
  variant?: "card" | "row";
}) {
  const { projectId } = project;
  const name = displayProjectName(project);
  const isRow = variant === "row";
  const hostRef = useRef<HTMLDivElement>(null);
  const [shouldLoad, setShouldLoad] = useState(false);
  const [status, setStatus] = useState<PreviewStatus>("idle");
  const [scale, setScale] = useState(0.25);
  const [frameLoaded, setFrameLoaded] = useState(false);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (typeof IntersectionObserver === "undefined") {
      setShouldLoad(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setShouldLoad(true);
          observer.disconnect();
        }
      },
      { rootMargin: "200px 0px" },
    );
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const update = () => {
      const width = host.clientWidth;
      if (width > 0) setScale(width / PREVIEW_BASE_WIDTH);
    };
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!shouldLoad) return;
    const cached = previewAvailability.get(projectId);
    if (cached) {
      setStatus(cached);
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    setStatus("checking");
    fetch(`/api/preview/${encodeURIComponent(projectId)}/`, {
      method: "HEAD",
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) => {
        const next = response.ok ? "available" : "missing";
        previewAvailability.set(projectId, next);
        if (!cancelled) setStatus(next);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (error instanceof Error && error.name === "AbortError") return;
        setStatus("error");
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [projectId, shouldLoad]);

  const hasPreview = status === "available";
  const unavailable = status === "missing" || status === "error";
  const statusText = unavailable
    ? status === "missing"
      ? "Preview not available yet"
      : "Preview unavailable"
    : "Loading preview";

  return (
    <div
      ref={hostRef}
      className="relative h-full w-full overflow-hidden bg-[var(--clay-sunken)]"
      aria-busy={!hasPreview && !unavailable}
    >
      {hasPreview && (
        <iframe
          src={`/api/preview/${encodeURIComponent(projectId)}/`}
          title={`Preview of ${name}`}
          aria-hidden="true"
          tabIndex={-1}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          loading="lazy"
          onLoad={() => setFrameLoaded(true)}
          className="pointer-events-none absolute top-0 left-0 border-0 bg-white"
          style={{
            width: PREVIEW_BASE_WIDTH,
            height: PREVIEW_BASE_HEIGHT,
            transform: `scale(${scale})`,
            transformOrigin: "top left",
          }}
        />
      )}
      {(!hasPreview || !frameLoaded) && (
        <PreviewPlaceholder
          name={name}
          text={hasPreview ? "Loading preview" : statusText}
          isRow={isRow}
        />
      )}
    </div>
  );
}
