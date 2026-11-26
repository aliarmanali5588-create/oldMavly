"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";

/**
 * ═══ FIXED-LOGICAL-VIEWPORT PREVIEW FRAME ═══════════════════════════════════
 *
 * The selected device fixes the iframe's actual CSS layout viewport. The frame
 * measures the available workspace area and derives ONLY a visual display scale
 * from it, so resizing the chat panel or browser window never changes what the
 * generated website thinks its viewport is.
 *
 * ⚠️ SECURITY. The iframe keeps the existing sandbox flags and grants no top
 * navigation, downloads or Mavly origin. Inbound `postMessage` events are
 * accepted only when `event.origin` exactly equals the validated preview
 * origin; anything else is ignored without reading the payload.
 *
 * ⚠️ A CONTENT-SIZE CHANGE NEVER RE-STARTS THE SANDBOX. Device, route and scale
 * changes are presentation only; they do not touch the provider session.
 */

export type PreviewViewport = "mobile" | "tablet" | "desktop";

/** The one source of truth for the logical viewport of each device preset. */
export const PREVIEW_VIEWPORTS: Record<
  PreviewViewport,
  { label: string; width: number; height: number }
> = {
  mobile: { label: "Mobile", width: 390, height: 844 },
  tablet: { label: "Tablet", width: 768, height: 1024 },
  desktop: { label: "Desktop", width: 1280, height: 800 },
};

/** Cycling order of the main toolbar's single device control. */
export const PREVIEW_VIEWPORT_ORDER: PreviewViewport[] = ["mobile", "tablet", "desktop"];

export function nextPreviewViewport(current: PreviewViewport): PreviewViewport {
  const index = PREVIEW_VIEWPORT_ORDER.indexOf(current);
  return PREVIEW_VIEWPORT_ORDER[(index + 1) % PREVIEW_VIEWPORT_ORDER.length];
}

export interface RuntimeDeviceFrameProps {
  /** Server-validated `https://<label>.e2b.app` origin. Never browser-supplied. */
  previewUrl: string;
  viewport: PreviewViewport;
  /** Bumped by the parent to reload the document without touching the sandbox. */
  reloadKey: number;
  /** Optional typed runtime signal from the application itself. */
  onRuntimeMessage?: (message: string) => void;
  frameRef?: RefObject<HTMLIFrameElement | null>;
}

const LOAD_TIMEOUT_MS = 20_000;

export function RuntimeDeviceFrame({
  previewUrl,
  viewport,
  reloadKey,
  onRuntimeMessage,
  frameRef,
}: RuntimeDeviceFrameProps) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  const [available, setAvailable] = useState({ width: 0, height: 0 });

  const preset = PREVIEW_VIEWPORTS[viewport];
  /**
   * Desktop is a real viewport, not a scaled 1280x800 screenshot. The iframe
   * takes its dimensions from the shell; device presets keep their fixed
   * logical viewport and only scale for display.
   */
  const desktop = viewport === "desktop";
  const width = desktop ? Math.max(1, Math.round(available.width)) : preset.width;
  const height = desktop ? Math.max(1, Math.round(available.height)) : preset.height;

  /** The only origin trusted for inbound preview messages. */
  const previewOrigin = useMemo(() => {
    try {
      const parsed = new URL(previewUrl);
      return parsed.protocol === "https:" ? parsed.origin : null;
    } catch {
      return null;
    }
  }, [previewUrl]);

  useEffect(() => {
    setLoaded(false);
    setLoadTimedOut(false);
    const timer = setTimeout(() => setLoadTimedOut(true), LOAD_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [previewUrl, reloadKey]);

  /**
   * Only the DISPLAY SCALE follows the container. The iframe's width/height stay
   * the fixed logical values; a ResizeObserver is the single input to this math.
   */
  useEffect(() => {
    const element = shellRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      const nextWidth = Math.max(1, Math.round(rect.width));
      const nextHeight = Math.max(1, Math.round(rect.height));
      setAvailable((current) =>
        current.width === nextWidth && current.height === nextHeight
          ? current
          : { width: nextWidth, height: nextHeight },
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  /**
   * ⚠️ ORIGIN-CHECKED POSTMESSAGE. A preview is a different origin; any page
   * (including an unrelated tab) can send a message to this window. Only the
   * exact validated preview origin may influence this component, and only the
   * documented shape is read.
   */
  useEffect(() => {
    function onMessage(event: MessageEvent) {
      if (!previewOrigin || event.origin !== previewOrigin) return;
      if (!event.data || typeof event.data !== "object") return;
      const data = event.data as Record<string, unknown>;
      if (data.type !== "mavly:preview:error") return;
      const message =
        typeof data.message === "string" ? data.message.slice(0, 500) : "The preview reported an error.";
      onRuntimeMessage?.(message);
    }
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [previewOrigin, onRuntimeMessage]);

  const retry = useCallback(() => {
    setLoadTimedOut(false);
    const element = shellRef.current?.querySelector("iframe");
    if (element) element.src = previewUrl;
  }, [previewUrl]);

  /** `contentRect` excludes the shell's padding. */
  const availableWidth = available.width;
  const availableHeight = available.height;
  /** The device shell's border is outside the iframe's logical viewport. */
  const borderWidth = desktop ? 0 : 8;
  /** Desktop renders 1:1; device presets fit without upscaling. */
  const scale = desktop
    ? 1
    : availableWidth > 0 && availableHeight > 0
      ? Math.min(
          1,
          availableWidth / (width + borderWidth * 2),
          availableHeight / (height + borderWidth * 2),
        )
      : 1;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div
        ref={shellRef}
        className={`flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[var(--clay-surface)] ${desktop ? "p-0" : "p-3"}`}
      >
        <div
          style={{
            width: `${width * scale + borderWidth * 2}px`,
            height: `${height * scale + borderWidth * 2}px`,
            flex: "0 0 auto",
          }}
          className={`relative overflow-hidden ${
            desktop
              ? "h-full w-full bg-white"
              : "rounded-[2rem] border-[8px] border-white/10 bg-white shadow-[var(--clay-float)] transition-[width,height] duration-200"
          }`}
        >
          {!loaded && !loadTimedOut && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-white text-xs text-muted-foreground">
              Loading application…
            </div>
          )}
          {loadTimedOut && !loaded && (
            <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-white p-4 text-center text-xs text-muted-foreground">
              <span>The application preview did not finish loading.</span>
              <button
                type="button"
                onClick={retry}
                className="rounded-md border border-[var(--clay-line-strong)] px-2 py-1 text-foreground hover:bg-[var(--clay-sunken)]"
              >
                Try again
              </button>
            </div>
          )}
          <iframe
            ref={frameRef}
            key={`${previewUrl}:${reloadKey}`}
            src={previewUrl}
            title="Live application preview"
            className="preview-frame-content h-full w-full border-0 bg-white"
            /**
             * The live app runs on the provider's own origin. `allow-same-origin`
             * is that origin's storage, not Mavly's. No top navigation, no
             * downloads, no Mavly credentials and no pointer lock are granted.
             */
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
            referrerPolicy="no-referrer"
            onLoad={() => {
              setLoaded(true);
              setLoadTimedOut(false);
            }}
            style={
              desktop
                ? { width: "100%", height: "100%" }
                : {
                    width: `${width}px`,
                    height: `${height}px`,
                    transform: `scale(${scale})`,
                    transformOrigin: "top left",
                  }
            }
          />
        </div>
      </div>
    </div>
  );
}
