"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  AlertTriangle,
  ExternalLink,
  FileTerminal,
  Loader2,
  RotateCw,
  Sparkles,
} from "lucide-react";

import { vcaasApi } from "@/lib/vcaas";
import type {
  RuntimeSandboxStatus,
  RuntimeSandboxView,
} from "@/lib/runtime-sandbox/types";
import {
  RuntimeDeviceFrame,
  type PreviewOrientation,
  type PreviewViewport,
} from "@/components/workspace/RuntimeDeviceFrame";

interface LiveRuntimePreviewProps {
  projectId: string;
  /** The existing static preview. It stays mounted (hidden) while the live view is shown. */
  children: ReactNode;
  /** Bumped when the project's source changes, so the runtime is re-ensured. */
  refreshKey?: number;
  mobilePreview?: boolean;
  /**
   * A generation run is writing `project_files` batch by batch. The preview
   * keeps showing the last completed state and is re-ensured automatically once
   * the run finishes (`refreshKey` advances); provisioning from half-written
   * source would fail for a reason the user cannot act on.
   */
  generationInProgress?: boolean;
  /**
   * Starts a repair through the EXISTING generation pipeline. The live preview
   * never edits source itself and never calls a model; it only offers the
   * recorded failure as the next prompt after automatic recovery has stopped.
   */
  onRequestRepair?: (prompt: string) => void;
}

const POLL_INTERVAL_MS = 2_500;
/** Bounded status polls for a single start attempt. */
const MAX_POLLS = 160;
/** Client-side safety net; the server's recovery budget is authoritative. */
const MAX_ENSURE_REQUESTS = 6;

function isInFlight(session: RuntimeSandboxView | null): boolean {
  return (
    !!session &&
    ["provisioning", "syncing", "installing", "starting", "stopping"].includes(session.state)
  );
}

function isRecovering(status: RuntimeSandboxStatus | null): boolean {
  const recovery = status?.autoRecovery;
  return !!recovery && recovery.status !== "exhausted";
}

function isExhausted(status: RuntimeSandboxStatus | null): boolean {
  return status?.autoRecovery?.status === "exhausted";
}

/**
 * Product copy only. No provider name, port, command or sandbox id — the user
 * is building a website, not operating infrastructure.
 */
function stateLabel(input: {
  status: RuntimeSandboxStatus | null;
  session: RuntimeSandboxView | null;
  pullingChanges: boolean;
}): string {
  const { status, session, pullingChanges } = input;
  if (pullingChanges) return "Updating preview…";
  if (!session) return "Preparing live preview…";
  switch (session.state) {
    case "provisioning":
    case "syncing":
    case "installing":
      return "Preparing live preview…";
    case "starting":
      return "Starting your preview…";
    case "ready":
      return "Live preview";
    case "stopping":
      return "Updating preview…";
    case "stopped":
    case "expired":
    case "failed":
      return isExhausted(status) ? "Live preview unavailable" : "Updating preview…";
    default:
      return "Preparing live preview…";
  }
}

function stateTone(input: {
  status: RuntimeSandboxStatus | null;
  session: RuntimeSandboxView | null;
}): string {
  const { status, session } = input;
  if (session?.state === "ready") return "bg-success";
  if (isExhausted(status)) return "bg-warning";
  if (!session) return "bg-muted-foreground";
  if (session.state === "failed" || session.state === "expired") return "bg-warning";
  if (session.state === "stopped") return "bg-muted-foreground";
  return "bg-warning";
}

function checkTone(status: string): string {
  if (status === "passed") return "text-success";
  if (status === "failed") return "text-destructive";
  if (status === "pending") return "text-foreground";
  return "text-muted-foreground";
}

/** A short, bounded failure context. It never contains a credential or a command. */
function repairPrompt(session: RuntimeSandboxView | null): string {
  const logs = (session?.logs ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-12)
    .join("\n")
    .slice(0, 1_500);
  return [
    "The live preview of this project fails to start. Please fix the generated code so it runs.",
    session?.failureReason ? `Reported failure: ${session.failureReason}` : null,
    logs ? `Diagnostics:\n${logs}` : null,
    "Do not change the project's configuration or remove features; fix the error and keep the app working.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * ═══ LIVE PREVIEW — AUTOMATICALLY ORCHESTRATED ══════════════════════════════
 *
 * Mavly owns the runtime. This component never starts, stops, restarts or syncs
 * a sandbox: it asks the backend to `ensure` the preview and then reports what
 * the server actually observed. The backend reuses a matching sandbox, copies
 * changed files into a running one, provisions a new one when none is live, and
 * applies its own bounded recovery policy.
 *
 * ⚠️ A CALL TO `ensure` IS AN INTENT, NOT A CLAIM. `ready` is only shown after
 * the server verified the dev server answered on the provider's preview host.
 *
 * ⚠️ THE STATIC PANEL STAYS MOUNTED. It is the fallback while the runtime is
 * being prepared and if it genuinely fails; hiding it rather than unmounting
 * keeps the existing visual-editor frame and its state alive.
 */
export function LiveRuntimePreview({
  projectId,
  children: fallback,
  refreshKey = 0,
  mobilePreview = false,
  generationInProgress = false,
  onRequestRepair,
}: LiveRuntimePreviewProps) {
  const [status, setStatus] = useState<RuntimeSandboxStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [logsOpen, setLogsOpen] = useState(false);
  const [pullingChanges, setPullingChanges] = useState(false);
  /** Remounts only the iframe; it never starts or restarts the sandbox. */
  const [frameNonce, setFrameNonce] = useState(0);
  const [viewport, setViewport] = useState<PreviewViewport>(mobilePreview ? "mobile" : "desktop");
  const [orientation, setOrientation] = useState<PreviewOrientation>("portrait");
  const [zoom, setZoom] = useState(1);

  const mountedRef = useRef(true);
  const statusRef = useRef<RuntimeSandboxStatus | null>(null);
  const pollsRef = useRef(0);
  const ensureRequestsRef = useRef(0);
  /** The last `projectId:refreshKey` this component already acted on. */
  const actedKeyRef = useRef<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ensureInFlightRef = useRef(false);

  const applyStatus = useCallback((next: RuntimeSandboxStatus | null) => {
    statusRef.current = next;
    if (next) setStatus(next);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
      if (recoveryTimerRef.current) clearTimeout(recoveryTimerRef.current);
    };
  }, []);

  const load = useCallback(
    async (options: { logs?: boolean } = {}) => {
      const response = await vcaasApi.runtime.status(projectId, options);
      if (!mountedRef.current) return null;
      if (response.ok && response.data) {
        applyStatus(response.data);
        setError(null);
        return response.data;
      }
      setError(response.error ?? "Could not read the live preview state.");
      return null;
    },
    [applyStatus, projectId],
  );

  /**
   * The ONE automatic operation. The backend decides everything; this function
   * only reports the result and lets the scheduled retry (if any) run.
   */
  const ensurePreview = useCallback(
    async (options: { reset?: boolean } = {}) => {
      if (!mountedRef.current || ensureInFlightRef.current) return null;
      ensureInFlightRef.current = true;
      ensureRequestsRef.current += 1;
      if (options.reset) ensureRequestsRef.current = 1;
      try {
        const response = await vcaasApi.runtime.ensure(projectId, {
          ...(options.reset ? { reset: true } : {}),
        });
        if (!mountedRef.current) return null;

        const next = response.ok && response.data ? response.data.status : null;
        const outcome = response.ok && response.data ? response.data.outcome : null;
        if (next) applyStatus(next);

        if (!response.ok) {
          /**
           * The request may have failed after the server actually finished (a
           * gateway timeout on a slow install). Re-read the durable state before
           * reporting anything: the preview is never called failed on a guess.
           */
          const refreshed = await load({ logs: true });
          if (!mountedRef.current) return null;
          const current = refreshed ?? next;
          if (current && (current.session?.state === "ready" || isInFlight(current.session))) {
            return current;
          }
          /**
           * A failure the server still intends to retry is NOT an error state.
           * The header already says the preview is being updated; showing a red
           * strip for attempt 1 of 3 would make automatic recovery look broken.
           */
          if (current?.autoRecovery && current.autoRecovery.status !== "exhausted") {
            return current;
          }
          setError(
            response.error ??
              "The live preview could not be prepared. Mavly will try again when the code changes.",
          );
          return current;
        }

        if (outcome === "synced") {
          setNotice("Changes applied to the live preview.");
        } else if (outcome === "reused" || outcome === "started") {
          setNotice(null);
        }
        return next;
      } finally {
        ensureInFlightRef.current = false;
      }
    },
    [applyStatus, projectId],
  );

  /**
   * Ask the backend to ensure the preview for the current source. A project
   * whose files are not a supported app is never asked for, and neither is a
   * deployment where the capability is off.
   */
  const maybeEnsure = useCallback(
    async (current: RuntimeSandboxStatus | null, options: { reset?: boolean } = {}) => {
      if (!current) return;
      if (!current.capability.available) return;
      if (!current.support.supported) return;
      if (generationInProgress) return;
      /** Another request is already starting it; polling observes the result. */
      if (isInFlight(current.session)) return;
      if (isExhausted(current) && !options.reset) return;
      if (ensureRequestsRef.current >= MAX_ENSURE_REQUESTS && !options.reset) return;
      const session = current.session;
      setPullingChanges(
        !!session && session.state === "ready" && isRecovering(current) === false,
      );
      try {
        await ensurePreview(options);
      } finally {
        if (mountedRef.current) setPullingChanges(false);
      }
    },
    [ensurePreview, generationInProgress],
  );

  /**
   * A different project must never inherit the previous project's preview URL
   * while its own status is loading.
   */
  useEffect(() => {
    statusRef.current = null;
    setStatus(null);
    setError(null);
    setNotice(null);
    actedKeyRef.current = null;
  }, [projectId]);

  /**
   * ⭐ ONE ACTION PER SOURCE REVISION. Opening the workspace (`refreshKey` 0/any)
   * and a finished generation (bumped `refreshKey`) both land here exactly once,
   * so a re-render cannot start a second install or a second dev server.
   */
  useEffect(() => {
    const key = `${projectId}:${refreshKey}`;
    if (actedKeyRef.current === key) return;
    actedKeyRef.current = key;
    pollsRef.current = 0;
    ensureRequestsRef.current = 0;
    setLogsOpen(false);
    setNotice(null);
    setError(null);

    void (async () => {
      const current = await load();
      if (!mountedRef.current || !current) return;
      await maybeEnsure(current);
    })();
  }, [load, maybeEnsure, projectId, refreshKey]);

  /**
   * Poll while the backend reports an operation in flight. It stops on a
   * terminal state and after a bounded number of attempts, so a runtime that
   * never settles cannot leave an infinite loop behind.
   */
  useEffect(() => {
    const session = status?.session ?? null;
    if (!session || !isInFlight(session)) return;
    if (pollsRef.current >= MAX_POLLS) {
      setNotice("This is taking longer than expected. The preview will keep retrying.");
      return;
    }
    pollsRef.current += 1;
    pollTimerRef.current = setTimeout(() => {
      void load({ logs: true });
    }, POLL_INTERVAL_MS);
    return () => {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, [load, status]);

  /**
   * Run the next automatic recovery attempt the SERVER asked for. The delay is
   * the server's, never the browser's guess, and the loop stops on `exhausted`.
   */
  useEffect(() => {
    const recovery = status?.autoRecovery ?? null;
    if (!recovery || recovery.status === "exhausted") return;
    if (ensureRequestsRef.current >= MAX_ENSURE_REQUESTS) {
      setNotice("The preview is still waiting to start. It will try again when you reopen this project.");
      return;
    }
    const delay = Math.max(1_000, recovery.retryAfterMs ?? 5_000);
    recoveryTimerRef.current = setTimeout(() => {
      void ensurePreview();
    }, delay);
    return () => {
      if (recoveryTimerRef.current) clearTimeout(recoveryTimerRef.current);
    };
    // Every status read replaces the previous timer, so one attempt is pending
    // at most once. `ensurePreview` is stable for the project.
  }, [ensurePreview, status]);

  const retryNow = useCallback(() => {
    setError(null);
    setNotice(null);
    pollsRef.current = 0;
    ensureRequestsRef.current = 0;
    void ensurePreview({ reset: true });
  }, [ensurePreview]);

  const refreshLogs = useCallback(async () => {
    const next = await load({ logs: true });
    if (!next) return;
    setLogsOpen(true);
  }, [load]);

  // Not loaded yet: render the existing static preview only.
  if (!status) return <>{fallback}</>;

  /**
   * Feature off stays silent (the static preview is the product default), but an
   * enabled deployment that cannot run — misconfigured, missing migration, wrong
   * project — says why instead of silently hiding the capability.
   */
  if (!status.capability.available) {
    const showReason = status.capability.reason && status.capability.reason !== "disabled";
    if (!showReason) return <>{fallback}</>;
    return (
      <div className="flex h-full min-h-0 flex-col">
        <p className="shrink-0 border-b border-warning/25 bg-warning-subtle px-3 py-1.5 text-[11px] text-warning-subtle-foreground dark:border-warning/30">
          Static preview · {status.capability.message ?? "Live runtime previews are unavailable."}
        </p>
        <div className="relative min-h-0 flex-1">{fallback}</div>
      </div>
    );
  }

  const session = status.session;
  const live = session?.state === "ready" && !!session.previewUrl;
  const unsupported = !status.support.supported;
  const failed = !live && (session?.state === "failed" || session?.state === "expired");
  const exhausted = isExhausted(status);
  /**
   * While a run is writing source, the preview deliberately keeps its last
   * completed state. Saying “Preparing…” would claim work that is not happening.
   */
  const label =
    generationInProgress && !live
      ? "Static preview"
      : stateLabel({ status, session, pullingChanges });

  return (
    <div className="h-full min-h-0 flex flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--clay-line)] bg-card/90 px-2.5 py-1.5 text-[11px]">
        <span className={`h-2 w-2 rounded-full ${stateTone({ status, session })}`} aria-hidden="true" />
        <span className="font-medium text-foreground ">
          {unsupported && !session ? "Static preview" : label}
        </span>
        {!live && !unsupported && !exhausted && !generationInProgress && (
          <span className="text-muted-foreground">· static preview while it gets ready</span>
        )}

        <span className="ml-auto flex items-center gap-1.5">
          {logsOpen ? (
            <button
              type="button"
              onClick={() => setLogsOpen(false)}
              className="rounded-md border border-[var(--clay-line)] px-2 py-0.5 text-muted-foreground hover:bg-[var(--clay-sunken)] shadow-[var(--clay-well-1)]"
            >
              Hide logs
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void refreshLogs()}
              disabled={!session}
              className="flex items-center gap-1 rounded-md border border-[var(--clay-line)] px-2 py-0.5 text-muted-foreground hover:bg-[var(--clay-sunken)] disabled:opacity-50 shadow-[var(--clay-well-1)]"
            >
              <FileTerminal className="h-3 w-3" /> Logs
            </button>
          )}
          {live && (
            <button
              type="button"
              onClick={() => setFrameNonce((value) => value + 1)}
              className="flex items-center gap-1 rounded-md border border-[var(--clay-line)] px-2 py-0.5 text-muted-foreground hover:bg-[var(--clay-sunken)] shadow-[var(--clay-well-1)]"
            >
              <RotateCw className="h-3 w-3" /> Refresh
            </button>
          )}
          {live && session.previewUrl && (
            <a
              href={session.previewUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-1 rounded-md border border-[var(--clay-line)] px-2 py-0.5 text-muted-foreground hover:bg-[var(--clay-sunken)] shadow-[var(--clay-well-1)]"
            >
              <ExternalLink className="h-3 w-3" /> Open
            </a>
          )}
          {!live && !exhausted && !unsupported && !generationInProgress && (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
          )}
        </span>
      </div>

      {unsupported && (
        <p className="border-b border-warning/25 bg-warning-subtle px-3 py-1.5 text-[11px] text-warning-subtle-foreground dark:border-warning/30">
          {status.support.detail ?? "Live runtime previews support React + Vite, Next.js and Expo web projects."}
        </p>
      )}

      {/*
        The failure strip is the ONLY place a user is asked to act — and only
        after automatic recovery has genuinely stopped. A transient failure is
        invisible: the status label already says the preview is being updated.
      */}
      {(error || notice || (exhausted && failed)) && (
        <div
          role="status"
          className="flex items-start gap-1.5 border-b border-[var(--clay-line)] bg-[var(--clay-sunken)] px-3 py-1.5 text-[11px] "
        >
          {(error || exhausted) && <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-warning" />}
          <span className="min-w-0 flex-1 text-foreground ">
            {error ??
              (exhausted
                ? `${status.autoRecovery?.message ?? "The live preview could not be started."}${
                    session?.failureReason ? ` ${session.failureReason}` : ""
                  }`
                : notice)}
          </span>
          {exhausted && (
            <span className="flex shrink-0 items-center gap-2">
              {onRequestRepair && (
                <button
                  type="button"
                  onClick={() => onRequestRepair(repairPrompt(session))}
                  className="flex items-center gap-1 underline underline-offset-2"
                >
                  <Sparkles className="h-3 w-3" /> Fix with AI
                </button>
              )}
              <button
                type="button"
                onClick={retryNow}
                className="underline underline-offset-2"
              >
                Try again
              </button>
            </span>
          )}
        </div>
      )}

      <div className="relative flex-1 min-h-0">
        <div className={live ? "hidden" : "h-full min-h-0"} aria-hidden={live}>
          {fallback}
        </div>
        {live && (
          <RuntimeDeviceFrame
            previewUrl={session?.previewUrl as string}
            viewport={viewport}
            orientation={orientation}
            zoom={zoom}
            reloadKey={frameNonce}
            onViewportChange={setViewport}
            onOrientationChange={setOrientation}
            onZoomChange={setZoom}
            onReload={() => setFrameNonce((value) => value + 1)}
            onRuntimeMessage={(message) => setNotice(message)}
          />
        )}
      </div>

      {logsOpen && (
        <div className="max-h-48 shrink-0 overflow-auto border-t border-[var(--clay-line)] bg-[#111] px-3 py-2 ">
          <div className="mb-1.5 flex flex-wrap gap-3 text-[10px]">
            {(session?.checks ?? []).map((entry) => (
              <span key={entry.id} className={checkTone(entry.status)}>
                {entry.label}: {entry.status}
              </span>
            ))}
          </div>
          <pre className="whitespace-pre-wrap break-words font-mono text-[10.5px] leading-relaxed text-white/80">
            {session?.logs?.trim() || "No terminal output yet."}
          </pre>
          <p className="mt-2 text-[10px] text-muted-foreground">
            Output is bounded and redacted on the server. It never includes environment variables.
          </p>
        </div>
      )}
    </div>
  );
}
