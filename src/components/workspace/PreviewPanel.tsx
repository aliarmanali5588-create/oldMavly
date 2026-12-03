"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import { Archive, AlertTriangle } from "lucide-react";
import { PREVIEW_VIEWPORTS, type PreviewViewport } from "@/components/workspace/RuntimeDeviceFrame";
import { appendPreviewRoute } from "@/lib/preview-route";
import { GenerationCanvas } from "@/components/workspace/generation/GenerationCanvas";
import type { RunProgressView, RunStage } from "@/lib/run-progress";
import type { VcaasPreviewState } from "@/lib/vcaas-types";

interface PreviewPanelProps {
  previewUrl: string | null;
  loading?: boolean;
  viewport?: PreviewViewport;
  iframePath?: string;
  cached?: boolean;
  /**
   * ═══⭐⭐ THE SAME-ORIGIN PREVIEW, AND WHY IT EXISTS ═══════════════════════
   *
   * ⚠️ THE VISUAL EDITOR CANNOT WORK ON A CROSS-ORIGIN FRAME. It selects elements,
   * reads computed styles and applies live text edits by SCRIPTING the previewed
   * document, and the browser forbids all of that across origins — no amount of
   * `sandbox` flags changes it. `/api/preview/{projectId}` re-serves the project
   * through this app, so the document becomes same-origin and scriptable.
   *
   * ⚠️ IT IS USED ONLY WHILE THE EDITOR IS OPEN. Normal viewing keeps the direct
   * URL: the proxy costs a round trip per asset and rewrites the HTML, and neither
   * is worth paying for a preview nobody is editing.
   */
  proxiedSrc?: string | null;
  /** The editor needs the element to `postMessage` to its injected agent. */
  frameRef?: RefObject<HTMLIFrameElement | null>;
  /** The run's stage in words (new engine), shown on the generation canvas. */
  buildStage?: RunStage | null;
  buildRetrying?: boolean;
  previewReady?: boolean;
  /**
   * The live run projection, for the canvas's ambient code rain. Optional: the canvas
   * renders without it and simply has no waterfall.
   */
  runProgress?: RunProgressView | null;
  /** The project whose generated source the canvas may read. */
  projectId?: string;
  /** Why a source that exists cannot be previewed (for example, it needs a build). */
  emptyMessage?: string | null;
  /**
   * ⚠️ THE SERVER'S HONEST PREVIEW STATE. Readiness is a fact about saved
   * content plus the durable run, not about a URL being present. `stale` means a
   * usable older preview is shown while the newest generation is running or
   * after it failed.
   */
  previewState?: VcaasPreviewState | null;
  /** Manual recovery, only offered when the API can actually resume the run. */
  onResumeGeneration?: () => void;
  resumingGeneration?: boolean;
}

export function PreviewPanel({ previewUrl, loading, viewport = "desktop", iframePath = "/", cached = false, proxiedSrc, frameRef, buildStage, buildRetrying, previewReady, runProgress, projectId, emptyMessage, previewState, onResumeGeneration, resumingGeneration = false }: PreviewPanelProps) {
  const [iframeLoading, setIframeLoading] = useState(true);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const [available, setAvailable] = useState({ width: 0, height: 0 });
  const [canvasSessionActive, setCanvasSessionActive] = useState(
    () => Boolean(loading && !previewUrl),
  );
  const [canvasRevealing, setCanvasRevealing] = useState(false);
  const [pageVisible, setPageVisible] = useState(true);
  /** ⚠️ The proxy wins when present — see `proxiedSrc`. */
  const fullIframeUrl = appendPreviewRoute(proxiedSrc || previewUrl, iframePath);

  useEffect(() => {
    if (fullIframeUrl) {
      setIframeLoading(true);
      setCanvasRevealing(false);
    }
  }, [fullIframeUrl]);

  /**
   * The static fallback uses the same fixed-logical-viewport rule as the live
   * frame: the preset fixes the iframe's layout size, and only the display
   * scale follows the available workspace area.
   */
  /**
   * Only fixed device presets need measurement. Desktop is a real viewport:
   * the iframe fills the shell at its actual CSS pixel dimensions, so there is
   * no screenshot-style scaling and no stale fixed 1280px layout to letterbox.
   */
  useEffect(() => {
    const element = shellRef.current;
    if (!element || viewport === "desktop" || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      setAvailable({ width: rect.width, height: rect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [viewport]);

  const preset = PREVIEW_VIEWPORTS[viewport];
  const availableWidth = available.width;
  const availableHeight = available.height;
  const scale =
    viewport === "desktop" || availableWidth <= 0 || availableHeight <= 0
      ? 1
      : Math.min(1, availableWidth / (preset.width + 16), availableHeight / (preset.height + 16));
  const borderWidth = viewport === "desktop" ? 0 : 8;

  useEffect(() => {
    if (loading && !previewUrl) setCanvasSessionActive(true);
    if (!loading && !fullIframeUrl) {
      setCanvasSessionActive(false);
      setCanvasRevealing(false);
    }
  }, [loading, previewUrl, fullIframeUrl]);

  useEffect(() => {
    const updateVisibility = () => setPageVisible(!document.hidden);
    updateVisibility();
    document.addEventListener("visibilitychange", updateVisibility);
    return () => document.removeEventListener("visibilitychange", updateVisibility);
  }, []);

  const showCanvas =
    (canvasSessionActive || Boolean(loading && !previewUrl)) &&
    (loading || Boolean(fullIframeUrl));
  const canvasMotionActive = Boolean(loading && !previewReady && !previewUrl);
  /**
   * A saved preview can be shown while it is no longer the newest one. Saying so
   * is the difference between "this is your app" and "this may be an older
   * version" — and it never hides output that is still usable.
   */
  const showStalePreview = Boolean(previewUrl) && previewState?.status === "stale";
  const emptyTitle =
    previewState?.status === "unavailable"
      ? "Preview unavailable"
      : previewState?.status === "incomplete"
        ? "Preview incomplete"
        : "No preview yet";
  const emptyText =
    previewState?.reason ??
    emptyMessage ??
    "Send a prompt or import a static site with an index.html";

  return (
    <div className="h-full min-h-0 flex flex-col overflow-hidden">
      {/* iframe - no URL bar here, it's in the header now */}
      <div
        ref={shellRef}
        className={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden ${
          viewport === "desktop" ? "bg-white p-0" : "bg-[#F5F6F8] p-4 sm:p-6"
        }`}
      >
        {/* Cached snapshot indicator: shown when the dev server is not active and
            we're displaying the cachedDevelopmentUrl static snapshot */}
        {previewUrl && cached && (
          <div className={`absolute ${showStalePreview ? "top-12" : "top-2"} left-1/2 -translate-x-1/2 z-20 flex items-center gap-1.5 bg-warning-subtle border border-warning/25 text-warning-subtle-foreground text-[11px] font-medium px-2.5 py-1 rounded-full shadow-[var(--clay-elev-1)]`}>
            <Archive className="w-3 h-3" />
            <span>Cached snapshot · server sleeping</span>
          </div>
        )}
        {showStalePreview && (
          <div
            role="status"
            className="absolute top-2 left-1/2 -translate-x-1/2 z-20 flex max-w-[92%] items-center gap-1.5 bg-warning-subtle border border-warning/25 text-warning-subtle-foreground text-[11px] font-medium px-2.5 py-1 rounded-full shadow-[var(--clay-elev-1)]"
          >
            <AlertTriangle className="w-3 h-3 shrink-0" />
            <span className="truncate">
              {previewState?.reason ?? "This preview may be out of date."}
            </span>
            {previewState?.canResume && onResumeGeneration && (
              <button
                type="button"
                onClick={onResumeGeneration}
                disabled={resumingGeneration}
                className="ml-1 shrink-0 underline underline-offset-2 disabled:opacity-60"
              >
                {resumingGeneration ? "Resuming…" : "Resume"}
              </button>
            )}
          </div>
        )}
        {!previewUrl ? (
          showCanvas ? (
            <GenerationCanvas
              progress={runProgress}
              stage={buildStage}
              retrying={buildRetrying}
              previewReady={previewReady}
              motionActive={canvasMotionActive}
              motionPaused={!pageVisible}
              projectId={projectId ?? ""}
            />
          ) : (
            <div className="flex flex-col items-center justify-center text-center px-8">
              <AlertTriangle className="w-10 h-10 text-muted-foreground mb-4" />
              <p className="text-sm font-medium text-muted-foreground mb-1">{emptyTitle}</p>
              <p className="text-xs text-muted-foreground max-w-sm">{emptyText}</p>
              {previewState?.canResume && onResumeGeneration && (
                <button
                  type="button"
                  onClick={onResumeGeneration}
                  disabled={resumingGeneration}
                  className="mt-4 rounded-full border border-[var(--clay-line-strong)] px-3 py-1.5 text-xs font-medium text-foreground hover:bg-[var(--clay-sunken)] disabled:opacity-60"
                >
                  {resumingGeneration ? "Resuming…" : "Resume generation"}
                </button>
              )}
            </div>
          )
        ) : (
          <div
            className={`preview-panel-enter relative overflow-hidden bg-white transition-[width,height] duration-200 ${
              viewport === "desktop"
                ? "h-full w-full"
                : "rounded-[2rem] border-[8px] border-[#000812]/10 shadow-[0_24px_60px_-16px_rgba(0,8,18,0.18)]"
            }`}
            style={
              viewport === "desktop"
                ? undefined
                : {
                    width: `${preset.width * scale + borderWidth * 2}px`,
                    height: `${preset.height * scale + borderWidth * 2}px`,
                  }
            }
          >
            <div className="absolute inset-0">
              <iframe
                /* ⚠️ REMOUNT WHEN THE ORIGIN CHANGES. Swapping the `src` between the direct
                   URL and the proxy without a new element leaves the old document (and its
                   injected agent, or lack of one) in place. */
                key={`${proxiedSrc ? "proxy" : "direct"}:${fullIframeUrl ?? ""}`}
                ref={frameRef}
                src={fullIframeUrl || undefined}
                className={`preview-frame-content h-full w-full border-0 ${
                  iframeLoading ? "opacity-0" : "opacity-100"
                }`}
                title="Preview"
                sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
                style={
                  viewport === "desktop"
                    ? undefined
                    : {
                        width: `${preset.width}px`,
                        height: `${preset.height}px`,
                        transform: `scale(${scale})`,
                        transformOrigin: "top left",
                      }
                }
                onLoad={() => {
                  setIframeLoading(false);
                  if (!canvasSessionActive) return;
                  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
                    setCanvasSessionActive(false);
                    return;
                  }
                  setCanvasRevealing(true);
                }}
              />
              {!showCanvas && (
                <div
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                  aria-hidden={!iframeLoading}
                  className={`preview-frame-loading absolute inset-0 z-10 flex items-center justify-center bg-card ${
                    iframeLoading ? "opacity-100" : "pointer-events-none opacity-0"
                  }`}
                >
                  <span className="preview-frame-loading-mark">
                    <Image
                      src="/darklogo/darkicon.png"
                      alt=""
                      width={1080}
                      height={1080}
                      unoptimized
                      className="h-full w-full object-contain"
                    />
                  </span>
                  <span className="sr-only">Loading website preview</span>
                </div>
              )}
              {showCanvas && (
                <div
                  className={`preview-canvas-reveal absolute inset-0 z-20 ${
                    canvasRevealing ? "preview-canvas-revealing" : ""
                  }`}
                  onTransitionEnd={(event) => {
                    if (event.target !== event.currentTarget || event.propertyName !== "opacity") return;
                    setCanvasSessionActive(false);
                    setCanvasRevealing(false);
                  }}
                >
                  <GenerationCanvas
                    progress={runProgress}
                    stage={buildStage}
                    retrying={buildRetrying}
                    previewReady={previewReady}
                    motionActive={canvasMotionActive}
                    motionPaused={!pageVisible}
                    projectId={projectId ?? ""}
                  />
                </div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
