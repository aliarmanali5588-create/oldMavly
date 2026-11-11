"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import {
  ArrowLeftRight,
  Maximize2,
  Minimize2,
  Monitor,
  RefreshCw,
  Smartphone,
  Tablet,
  ZoomIn,
  ZoomOut,
} from "lucide-react";

/**
 * ═══ LIVE APPLICATION DEVICE FRAME ══════════════════════════════════════════
 *
 * A PRESENTATION LAYER around a real, cross-origin application. It never
 * simulates application behaviour: every interaction, scroll, form and route
 * happens inside the provider-hosted document.
 *
 * ⚠️ SECURITY. The iframe keeps the existing sandbox flags and grants no top
 * navigation, downloads or Mavly origin. Inbound `postMessage` events are
 * accepted only when `event.origin` exactly equals the validated preview
 * origin; anything else is ignored without reading the payload.
 *
 * ⚠️ A CONTENT-SIZE CHANGE NEVER RE-STARTS THE SANDBOX. Viewport, orientation
 * and zoom only change CSS geometry, so switching from phone to desktop is
 * instant and does not touch the provider session.
 */

export type PreviewViewport = "mobile" | "tablet" | "desktop";
export type PreviewOrientation = "portrait" | "landscape";

export const PREVIEW_VIEWPORTS: Record<
  PreviewViewport,
  { label: string; width: number; height: number }
> = {
  mobile: { label: "Mobile", width: 390, height: 844 },
  tablet: { label: "Tablet", width: 834, height: 1112 },
  desktop: { label: "Desktop", width: 1280, height: 800 },
};

const ZOOM_STEPS = [0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5] as const;

export interface RuntimeDeviceFrameProps {
  /** Server-validated `https://<label>.e2b.app` origin. Never browser-supplied. */
  previewUrl: string;
  viewport: PreviewViewport;
  orientation: PreviewOrientation;
  zoom: number;
  /** Bumped by the parent to reload the document without touching the sandbox. */
  reloadKey: number;
  onViewportChange: (viewport: PreviewViewport) => void;
  onOrientationChange: (orientation: PreviewOrientation) => void;
  onZoomChange: (zoom: number) => void;
  onReload: () => void;
  /** Optional typed runtime signal from the application itself. */
  onRuntimeMessage?: (message: string) => void;
  frameRef?: RefObject<HTMLIFrameElement | null>;
}

const LOAD_TIMEOUT_MS = 20_000;

function viewportIcon(viewport: PreviewViewport) {
  if (viewport === "mobile") return Smartphone;
  if (viewport === "tablet") return Tablet;
  return Monitor;
}

export function RuntimeDeviceFrame({
  previewUrl,
  viewport,
  orientation,
  zoom,
  reloadKey,
  onViewportChange,
  onOrientationChange,
  onZoomChange,
  onReload,
  onRuntimeMessage,
  frameRef,
}: RuntimeDeviceFrameProps) {
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadTimedOut, setLoadTimedOut] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const preset = PREVIEW_VIEWPORTS[viewport];
  const rotated = orientation === "landscape";
  const width = rotated ? preset.height : preset.width;
  const height = rotated ? preset.width : preset.height;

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

  useEffect(() => {
    function onChange() {
      setFullscreen(document.fullscreenElement === shellRef.current);
    }
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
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

  const toggleFullscreen = useCallback(async () => {
    const element = shellRef.current;
    if (!element) return;
    try {
      if (document.fullscreenElement === element) {
        await document.exitFullscreen();
      } else {
        await element.requestFullscreen();
      }
    } catch {
      // Fullscreen can be refused by the browser; the preview stays usable.
    }
  }, []);

  const zoomOut = () => {
    const next = [...ZOOM_STEPS].reverse().find((step) => step < zoom - 0.001);
    onZoomChange(next ?? ZOOM_STEPS[0]);
  };
  const zoomIn = () => {
    const next = ZOOM_STEPS.find((step) => step > zoom + 0.001);
    onZoomChange(next ?? ZOOM_STEPS[ZOOM_STEPS.length - 1]);
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-1 border-b border-[var(--clay-line)] bg-card/90 px-2 py-1 text-[11px]">
        <span className="flex items-center gap-0.5" role="group" aria-label="Preview viewport">
          {(Object.keys(PREVIEW_VIEWPORTS) as PreviewViewport[]).map((entry) => {
            const Icon = viewportIcon(entry);
            return (
              <button
                key={entry}
                type="button"
                aria-pressed={viewport === entry}
                title={`${PREVIEW_VIEWPORTS[entry].label} viewport`}
                onClick={() => onViewportChange(entry)}
                className={`flex items-center gap-1 rounded-md border px-1.5 py-0.5 ${
                  viewport === entry
                    ? "border-[var(--clay-line-strong)] bg-[var(--clay-sunken)] text-foreground"
                    : "border-transparent text-muted-foreground hover:bg-[var(--clay-sunken)]"
                }`}
              >
                <Icon className="h-3 w-3" />
                <span className="hidden sm:inline">{PREVIEW_VIEWPORTS[entry].label}</span>
              </button>
            );
          })}
        </span>

        <span className="mx-1 h-3 w-px bg-[var(--clay-line)]" aria-hidden="true" />

        <button
          type="button"
          onClick={() =>
            onOrientationChange(orientation === "portrait" ? "landscape" : "portrait")
          }
          aria-pressed={orientation === "landscape"}
          title={`Switch to ${orientation === "portrait" ? "landscape" : "portrait"}`}
          className="flex items-center gap-1 rounded-md border border-transparent px-1.5 py-0.5 text-muted-foreground hover:bg-[var(--clay-sunken)]"
        >
          <ArrowLeftRight className="h-3 w-3" />
          <span className="hidden sm:inline">{rotated ? "Landscape" : "Portrait"}</span>
        </button>

        <span className="ml-auto flex items-center gap-0.5" role="group" aria-label="Preview zoom">
          <button
            type="button"
            onClick={zoomOut}
            disabled={zoom <= ZOOM_STEPS[0]}
            title="Zoom out"
            className="rounded-md border border-transparent p-0.5 text-muted-foreground hover:bg-[var(--clay-sunken)] disabled:opacity-40"
          >
            <ZoomOut className="h-3 w-3" />
          </button>
          <span className="w-9 text-center tabular-nums text-muted-foreground">
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            onClick={zoomIn}
            disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
            title="Zoom in"
            className="rounded-md border border-transparent p-0.5 text-muted-foreground hover:bg-[var(--clay-sunken)] disabled:opacity-40"
          >
            <ZoomIn className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={onReload}
            title="Reload the preview document"
            className="rounded-md border border-transparent p-0.5 text-muted-foreground hover:bg-[var(--clay-sunken)]"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void toggleFullscreen()}
            title={fullscreen ? "Exit fullscreen" : "Fullscreen preview"}
            className="rounded-md border border-transparent p-0.5 text-muted-foreground hover:bg-[var(--clay-sunken)]"
          >
            {fullscreen ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
          </button>
        </span>

        <span className="basis-full text-[10px] text-muted-foreground sm:basis-auto sm:pl-2">
          {width} × {height}
        </span>
      </div>

      <div
        ref={shellRef}
        className="flex min-h-0 flex-1 items-start justify-center overflow-auto bg-[var(--clay-surface)] p-3"
      >
        <div
          style={{
            width: `${width * zoom}px`,
            height: `${height * zoom}px`,
            flex: "0 0 auto",
          }}
          className={`relative transition-[width,height] duration-200 ${
            viewport === "desktop"
              ? "overflow-hidden rounded-lg border border-[var(--clay-line)] bg-white shadow-[var(--clay-elev-2)]"
              : "overflow-hidden rounded-[2rem] border-[8px] border-white/10 bg-white shadow-[var(--clay-float)]"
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
                onClick={onReload}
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
            className="h-full w-full border-0 bg-white"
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
            style={{
              width: `${width}px`,
              height: `${height}px`,
              transform: `scale(${zoom})`,
              transformOrigin: "top left",
            }}
          />
        </div>
      </div>
    </div>
  );
}
