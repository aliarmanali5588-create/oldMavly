"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  AlertTriangle,
  Loader2,
  Sparkles,
} from "lucide-react";

import { vcaasApi } from "@/lib/vcaas";
import type {
  RuntimeSandboxStatus,
  RuntimeSandboxView,
} from "@/lib/runtime-sandbox/types";
import type { VcaasGenerationState, VcaasPreviewStatus } from "@/lib/vcaas-types";
import { RuntimeDeviceFrame, type PreviewViewport } from "@/components/workspace/RuntimeDeviceFrame";
import { appendPreviewRoute } from "@/lib/preview-route";

interface LiveRuntimePreviewProps {
  projectId: string;
  /** The existing static preview. It stays mounted (hidden) while the live view is shown. */
  children: ReactNode;
  /** Bumped when the project's source changes, so the runtime is re-ensured. */
  refreshKey?: number;
  /**
   * ⚠️ BOTH WORKSPACE LAYOUTS STAY MOUNTED; the page toggles them with CSS. Only
   * the layout the breakpoint actually shows may drive the runtime. Without this
   * gate two instances would each ensure and poll for the same project.
   */
  surface?: "mobile" | "desktop";
  /** The one device selection, owned by the workspace's main toolbar. */
  viewport?: PreviewViewport;
  /** The selected route from the main toolbar's path field. */
  iframePath?: string;
  /** Remounts the live iframe without touching the sandbox. */
  reloadKey?: number;
  /** The main toolbar owns the Logs drawer; this component owns the log data. */
  logsOpen?: boolean;
  onLogsOpenChange?: (open: boolean) => void;
  /**
   * A generation run is writing `project_files` batch by batch. The preview
   * keeps showing the last completed state and is re-ensured automatically once
   * the run finishes (`refreshKey` advances); provisioning from half-written
   * source would fail for a reason the user cannot act on.
   */
  generationInProgress?: boolean;
  /**
   * ═══ THE PROJECT'S STATE, WHICH THE RUNTIME DOES NOT OWN ═══════════════════
   *
   * Generation and runtime are independent processes. The static panel already
   * receives the server's honest preview state; the runtime header needs the
   * same facts, or it will claim to be preparing a preview for a project whose
   * last generation failed with nothing usable saved. Both values come from
   * `GET /vcaas/projects/{id}` and are never inferred in the browser.
   */
  projectState?: {
    preview: VcaasPreviewStatus | null;
    generation: VcaasGenerationState | null;
  } | null;
  /**
   * Starts a repair through the EXISTING generation pipeline. The live preview
   * never edits source itself and never calls a model; it only offers the
   * recorded failure as the next prompt after automatic recovery has stopped.
   */
  onRequestRepair?: (prompt: string) => void;
}

const POLL_INTERVAL_MS = 2_500;
const POLL_MAX_INTERVAL_MS = 10_000;
/** Hard cap on status polls for a single start attempt. */
const MAX_POLLS = 120;
/** Wall-clock cap on watching one start attempt; the server keeps working. */
const POLL_BUDGET_MS = 5 * 60_000;
/** Client-side safety net; the server's recovery budget is authoritative. */
const MAX_ENSURE_REQUESTS = 6;
/**
 * Continuous, low-cost reconciliation while the preview is visible and focused.
 * This is an authenticated DB-backed status read, NOT a provider control-plane
 * call. It runs only while the document is visible; the server decides whether
 * the read needs an actual E2B probe.
 */
const VISIBLE_RECHECK_MS = 15_000;

/**
 * Fast while a sandbox is being created, then deliberately slow: a real
 * `npm install` can take minutes, and a status read every 2.5 s for all of it
 * only adds load without telling the user anything sooner.
 */
function pollDelayMs(polls: number): number {
  return Math.min(POLL_MAX_INTERVAL_MS, POLL_INTERVAL_MS + Math.max(0, polls - 4) * 750);
}

/** Stable, bounded key fragment so a recovered preview URL remounts the frame. */
function previewUrlKey(url: string | null): number {
  if (!url) return 0;
  let hash = 0;
  for (let i = 0; i < url.length; i += 1) {
    hash = ((hash << 5) - hash + url.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 100_000;
}

function isInFlight(session: RuntimeSandboxView | null): boolean {
  return (
    !!session &&
    ["provisioning", "syncing", "installing", "starting", "stopping"].includes(session.state)
  );
}

function isExhausted(status: RuntimeSandboxStatus | null): boolean {
  return status?.autoRecovery?.status === "exhausted";
}

function recoveryScheduled(status: RuntimeSandboxStatus | null): boolean {
  const recovery = status?.autoRecovery;
  return !!recovery && recovery.status !== "exhausted";
}

type RuntimeHeaderTone = "success" | "active" | "muted" | "warning";

interface RuntimeHeader {
  label: string;
  tone: RuntimeHeaderTone;
  /** True only while a request this component made, or an observed server stage, is active. */
  spinner: boolean;
  /** The static panel is the visible fallback right now. */
  subtext: boolean;
  /** No completed source exists, so no runtime may be requested. */
  waitingForGeneration: boolean;
}

/**
 * ═══ ONE LABEL, DERIVED FROM WHAT IS ACTUALLY HAPPENING ═════════════════════
 *
 * The header used to treat "no session" as "preparing", which is not a fact:
 * after a failed attempt, for a project that cannot be provisioned, or once a
 * client budget is spent, no request is in flight and that label lied forever.
 * Every branch below is either a durable server state (`session.state`,
 * `autoRecovery`) or a request this component is currently awaiting
 * (`ensuring`, `pullingChanges`).
 *
 * The server has no separate "waiting for readiness" state: `starting` covers
 * launching the dev server AND polling it, so it is labelled starting rather
 * than inventing a readiness phase the backend does not expose.
 */
function resolveRuntimeHeader(input: {
  status: RuntimeSandboxStatus;
  session: RuntimeSandboxView | null;
  live: boolean;
  pullingChanges: boolean;
  ensuring: boolean;
  pollBudgetSpent: boolean;
  recoveryPaused: boolean;
  generationInProgress: boolean;
  blocksProvisioning: boolean;
}): RuntimeHeader {
  const {
    status,
    session,
    live,
    pullingChanges,
    ensuring,
    pollBudgetSpent,
    recoveryPaused,
    generationInProgress,
    blocksProvisioning,
  } = input;
  const state = session?.state ?? null;
  const active =
    state === "provisioning" ||
    state === "syncing" ||
    state === "installing" ||
    state === "starting" ||
    state === "stopping";

  if (live && !pullingChanges) {
    return {
      label: "Live preview",
      tone: "success",
      spinner: false,
      subtext: false,
      waitingForGeneration: false,
    };
  }
  if (pullingChanges) {
    return {
      label: "Updating preview…",
      tone: "active",
      spinner: true,
      // A live frame is still on screen; do not claim the static panel is shown.
      subtext: !live,
      waitingForGeneration: false,
    };
  }
  /**
   * `pollBudgetSpent` is checked HERE on purpose: once the client stops
   * watching, a spinner would claim work while nothing is being asked. The
   * server operation continues and the notice says why we stopped reading.
   */
  if (active && !pollBudgetSpent) {
    const label =
      state === "starting"
        ? "Starting your preview…"
        : state === "installing"
          ? "Setting up your website…"
          : state === "syncing" || state === "stopping"
            ? "Updating preview…"
            : "Preparing live preview…";
    return { label, tone: "active", spinner: true, subtext: true, waitingForGeneration: false };
  }
  if (ensuring && !blocksProvisioning && !generationInProgress) {
    return {
      label: "Preparing live preview…",
      tone: "active",
      spinner: true,
      subtext: true,
      waitingForGeneration: false,
    };
  }
  if (recoveryScheduled(status) && !recoveryPaused && !blocksProvisioning && !generationInProgress) {
    /**
     * A retry the SERVER scheduled. No request is in flight yet, so no spinner;
     * the label is still true because the backend will try again on its delay.
     */
    return {
      label: "Recovering preview…",
      tone: "active",
      spinner: false,
      subtext: false,
      waitingForGeneration: false,
    };
  }
  if (isExhausted(status)) {
    return {
      label: "Preview unavailable",
      tone: "warning",
      spinner: false,
      subtext: false,
      waitingForGeneration: false,
    };
  }
  if (blocksProvisioning) {
    return {
      label: "Waiting for generation",
      tone: "muted",
      spinner: false,
      subtext: false,
      waitingForGeneration: true,
    };
  }
  /**
   * Supported, idle and not started, or the client stopped watching: the static
   * preview is what the user sees, and nothing is pretending otherwise.
   */
  return {
    label: "Static preview",
    tone: "muted",
    spinner: false,
    subtext: false,
    waitingForGeneration: false,
  };
}

function headerToneClass(tone: RuntimeHeaderTone): string {
  switch (tone) {
    case "success":
      return "bg-success";
    case "warning":
    case "active":
      return "bg-warning";
    default:
      return "bg-muted-foreground";
  }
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
  surface = "desktop",
  viewport = "desktop",
  iframePath = "/",
  reloadKey = 0,
  logsOpen: logsOpenProp,
  onLogsOpenChange,
  generationInProgress = false,
  projectState = null,
  onRequestRepair,
}: LiveRuntimePreviewProps) {
  const [status, setStatus] = useState<RuntimeSandboxStatus | null>(null);
  /** False until the breakpoint proves this layout is the visible one. */
  const [surfaceActive, setSurfaceActive] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [localLogsOpen, setLocalLogsOpen] = useState(false);
  const logsOpen = logsOpenProp ?? localLogsOpen;
  const [pullingChanges, setPullingChanges] = useState(false);
  /** A request this component is awaiting right now. */
  const [ensuring, setEnsuring] = useState(false);
  /** The client stopped watching a long operation; the server continues it. */
  const [pollBudgetSpent, setPollBudgetSpent] = useState(false);
  /** The client-side recovery safety net is spent for this source revision. */
  const [recoveryPaused, setRecoveryPaused] = useState(false);
  const mountedRef = useRef(true);
  const statusRef = useRef<RuntimeSandboxStatus | null>(null);
  const pollsRef = useRef(0);
  const ensureRequestsRef = useRef(0);
  /** The last `projectId:refreshKey` this component already acted on. */
  const actedKeyRef = useRef<string | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const recoveryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** The project whose ensure request owns the slot, if any. */
  const ensureInFlightRef = useRef<string | null>(null);
  /**
   * The project this render belongs to. Assigned during render — not in an
   * effect — so a response that resolves between a project switch's commit and
   * its passive effects can never be applied to the new project.
   */
  const projectRef = useRef(projectId);
  projectRef.current = projectId;
  /**
   * Which project the status in state belongs to. A project switch renders once
   * with the previous status before the reset effect clears it; the status-driven
   * effects must not act on that object for the new project.
   */
  const statusProjectRef = useRef<string | null>(null);
  const pollStartedAtRef = useRef(Date.now());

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

  /**
   * ⚠️ ONE ACTIVE SURFACE. `hidden sm:flex` / `flex sm:hidden` both mount, so
   * the breakpoint — not the CSS — must decide which instance owns ensure and
   * polling. The initial `false` keeps this inert until the browser confirms it.
   */
  useEffect(() => {
    /** One partition at Tailwind's `sm` (40rem = 640px): the negation is mobile. */
    const query = window.matchMedia("(min-width: 640px)");
    const update = () =>
      setSurfaceActive(surface === "mobile" ? !query.matches : query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [surface]);

  const load = useCallback(
    async (options: { logs?: boolean } = {}) => {
      const forProject = projectId;
      const response = await vcaasApi.runtime.status(forProject, options);
      /**
       * ⭐ A STALE READ MUST NOT LAND IN A DIFFERENT PROJECT. The component
       * survives a project switch, and a read that started before it must never
       * apply its session, preview URL or readiness here.
       */
      if (!mountedRef.current || projectRef.current !== forProject) return null;
      if (response.ok && response.data) {
        statusProjectRef.current = forProject;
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
      if (!mountedRef.current) return null;
      /**
       * One ensure at a time PER PROJECT. A new project is never blocked by a
       * request the previous one still has in flight.
       */
      if (ensureInFlightRef.current === projectId) return null;
      const forProject = projectId;
      ensureInFlightRef.current = forProject;
      ensureRequestsRef.current += 1;
      if (options.reset) ensureRequestsRef.current = 1;
      setEnsuring(true);
      try {
        const response = await vcaasApi.runtime.ensure(forProject, {
          ...(options.reset ? { reset: true } : {}),
        });
        if (!mountedRef.current || projectRef.current !== forProject) return null;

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
          if (!mountedRef.current || projectRef.current !== forProject) return null;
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
        if (ensureInFlightRef.current === forProject) ensureInFlightRef.current = null;
        if (mountedRef.current && projectRef.current === forProject) setEnsuring(false);
      }
    },
    [applyStatus, load, projectId],
  );

  /**
   * ═══ A FAILED GENERATION IS NOT A RUNTIME PROBLEM ═════════════════════════
   *
   * `support.supported` proves the saved files LOOK like a supported framework;
   * it does not prove the run that saved them finished. When the server reports
   * the latest generation failed or was cancelled AND no saved preview document
   * exists, the files are a partial batch: provisioning would install a
   * dependency tree for an app that cannot work and would contradict the
   * “Preview incomplete” panel beside it.
   *
   * A previous usable preview is reported as `preview: "stale"`, not
   * `"incomplete"`, so this never discards one.
   */
  const blocksProvisioning =
    !!projectState &&
    (projectState.generation === "failed" || projectState.generation === "cancelled") &&
    (projectState.preview === "incomplete" || projectState.preview === "none");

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
      /** ⚠️ Never provision from an empty or partial snapshot. */
      if (blocksProvisioning) return;
      /** A start is already durably in flight; another call can only duplicate it. */
      if (current.pending) return;
      /** Another request is already starting it; polling observes the result. */
      if (isInFlight(current.session)) return;
      if (isExhausted(current) && !options.reset) return;
      if (ensureRequestsRef.current >= MAX_ENSURE_REQUESTS && !options.reset) return;
      const session = current.session;
      setPullingChanges(
        !!session && session.state === "ready" && recoveryScheduled(current) === false,
      );
      try {
        await ensurePreview(options);
      } finally {
        if (mountedRef.current) setPullingChanges(false);
      }
    },
    [blocksProvisioning, ensurePreview, generationInProgress],
  );

  /**
   * A different project must never inherit the previous project's preview URL
   * while its own status is loading.
   */
  useEffect(() => {
    statusRef.current = null;
    statusProjectRef.current = null;
    setStatus(null);
    setError(null);
    setNotice(null);
    setLocalLogsOpen(false);
    if (logsOpenProp === undefined) onLogsOpenChange?.(false);
    setPullingChanges(false);
    setEnsuring(false);
    setPollBudgetSpent(false);
    setRecoveryPaused(false);
    actedKeyRef.current = null;
    pollsRef.current = 0;
    pollStartedAtRef.current = Date.now();
    ensureRequestsRef.current = 0;
    ensureInFlightRef.current = null;
    if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    if (recoveryTimerRef.current) clearTimeout(recoveryTimerRef.current);
    // `onLogsOpenChange` is intentionally excluded: it is the page's stable setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  /**
   * ⭐ ONE ACTION PER SOURCE REVISION. Opening the workspace (`refreshKey` 0/any)
   * and a finished generation (bumped `refreshKey`) both land here exactly once,
   * so a re-render cannot start a second install or a second dev server.
   */
  useEffect(() => {
    if (!surfaceActive) return;
    const key = `${projectId}:${refreshKey}`;
    if (actedKeyRef.current === key) return;
    actedKeyRef.current = key;
    pollsRef.current = 0;
    pollStartedAtRef.current = Date.now();
    ensureRequestsRef.current = 0;
    setPollBudgetSpent(false);
    setRecoveryPaused(false);
    setLocalLogsOpen(false);
    if (logsOpenProp === undefined) onLogsOpenChange?.(false);
    setNotice(null);
    setError(null);

    void (async () => {
      const current = await load();
      if (!mountedRef.current || !current) return;
      await maybeEnsure(current);
    })();
  }, [load, maybeEnsure, projectId, refreshKey, surfaceActive]);

  /**
   * ⭐ A TRANSIENT BLOCK MUST NOT CANCEL THE PREVIEW. `refreshKey` can advance
   * before the project row in this render knows the run ended: the one-shot
   * action is spent while `generationInProgress` is still true, and without
   * this effect the project would keep its static preview until a manual
   * refresh. The counters are per source revision, so this starts at most one
   * extra ensure and never races the one-shot path.
   */
  useEffect(() => {
    if (!surfaceActive) return;
    if (!status || statusProjectRef.current !== projectId) return;
    if (generationInProgress || blocksProvisioning) return;
    if (!status.capability.available || !status.support.supported) return;
    if (status.pending || isInFlight(status.session)) return;
    if (isExhausted(status)) return;
    if (ensureRequestsRef.current > 0) return;
    void maybeEnsure(status);
  }, [blocksProvisioning, generationInProgress, maybeEnsure, status, surfaceActive]);

  /**
   * ⭐ CONTINUOUS ACTIVE-PREVIEW RECONCILIATION. The reported failure happens
   * while the tab stays visible and focused, so focus/visibility events alone
   * cannot catch it. A bounded, infrequent authenticated status read notices a
   * lifecycle change without calling the E2B control plane every few seconds.
   * It stops when hidden or unmounted and never creates a sandbox by itself.
   */
  useEffect(() => {
    if (!surfaceActive || typeof document === "undefined") return;
    const timer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      if (!mountedRef.current || projectRef.current !== projectId) return;
      void load({ logs: logsOpen });
    }, VISIBLE_RECHECK_MS);
    return () => clearInterval(timer);
  }, [load, logsOpen, projectId, surfaceActive]);

  /**
   * ⭐ RETURNING TO A STALE WORKSPACE. A sandbox can expire while the tab is
   * hidden or the laptop is asleep. On focus/visibility we only READ the
   * server's authoritative status; the server decides whether to reuse or
   * recover, and its existing recovery effect schedules the next attempt. No
   * timer runs while hidden, and no client value can invent a sandbox id.
   */
  useEffect(() => {
    if (!surfaceActive || typeof document === "undefined") return;
    let lastCheck = 0;
    const recheck = () => {
      if (document.visibilityState !== "visible") return;
      if (!mountedRef.current || projectRef.current !== projectId) return;
      /** Coalesce focus + visibilitychange bursts into one bounded read. */
      const now = Date.now();
      if (now - lastCheck < 2_000) return;
      lastCheck = now;
      void load({ logs: logsOpen });
    };
    document.addEventListener("visibilitychange", recheck);
    window.addEventListener("focus", recheck);
    return () => {
      document.removeEventListener("visibilitychange", recheck);
      window.removeEventListener("focus", recheck);
    };
  }, [load, logsOpen, projectId, surfaceActive]);

  /**
   * Poll while the backend reports an operation in flight. It stops on a
   * terminal state and after a bounded number of attempts, so a runtime that
   * never settles cannot leave an infinite loop behind.
   */
  useEffect(() => {
    if (!surfaceActive) return;
    if (statusProjectRef.current !== projectId) return;
    const session = status?.session ?? null;
    if (!session || !isInFlight(session)) return;
    const elapsed = Date.now() - pollStartedAtRef.current;
    if (pollsRef.current >= MAX_POLLS || elapsed >= POLL_BUDGET_MS) {
      /**
       * ⚠️ STOP THE SPINNER, NOT THE SERVER. The install may genuinely still be
       * running; the client stops reading and says so instead of polling forever
       * or declaring a failure it did not observe.
       */
      if (!pollBudgetSpent) {
        setPollBudgetSpent(true);
        setNotice(
          "This is taking longer than expected. The static preview stays available; this project is checked again when you reopen it or generate again.",
        );
      }
      return;
    }
    pollsRef.current += 1;
    pollTimerRef.current = setTimeout(() => {
      void load({ logs: true });
    }, pollDelayMs(pollsRef.current));
    return () => {
      if (pollTimerRef.current) clearTimeout(pollTimerRef.current);
    };
  }, [load, pollBudgetSpent, status, surfaceActive]);

  /**
   * Run the next automatic recovery attempt the SERVER asked for. The delay is
   * the server's, never the browser's guess, and the loop stops on `exhausted`.
   */
  useEffect(() => {
    if (!surfaceActive) return;
    if (!status || statusProjectRef.current !== projectId) return;
    const recovery = status.autoRecovery ?? null;
    if (!recovery || recovery.status === "exhausted") return;
    /**
     * The same eligibility rules as the initial request. A retry must never
     * provision while a run is writing source, while the snapshot is unusable,
     * or for a deployment where the capability is off.
     */
    if (!status.capability.available || !status.support.supported) return;
    if (generationInProgress || blocksProvisioning) return;
    if (ensureRequestsRef.current >= MAX_ENSURE_REQUESTS) {
      if (!recoveryPaused) {
        setRecoveryPaused(true);
        setNotice(
          "The preview is still waiting to start. It will try again when you reopen this project or generate again.",
        );
      }
      return;
    }
    const delay = Math.max(1_000, recovery.retryAfterMs ?? 5_000);
    recoveryTimerRef.current = setTimeout(() => {
      /** `maybeEnsure` re-checks support, the gate and the budgets. */
      void maybeEnsure(statusRef.current);
    }, delay);
    return () => {
      if (recoveryTimerRef.current) clearTimeout(recoveryTimerRef.current);
    };
    // Every status read replaces the previous timer, so one attempt is pending
    // at most once.
  }, [
    blocksProvisioning,
    generationInProgress,
    maybeEnsure,
    recoveryPaused,
    status,
    surfaceActive,
  ]);

  const retryNow = useCallback(() => {
    setError(null);
    setNotice(null);
    pollsRef.current = 0;
    pollStartedAtRef.current = Date.now();
    ensureRequestsRef.current = 0;
    setPollBudgetSpent(false);
    setRecoveryPaused(false);
    /** Goes through the same gate: “Try again” cannot provision an empty snapshot either. */
    void maybeEnsure(statusRef.current, { reset: true });
  }, [maybeEnsure]);

  /**
   * The main toolbar's Logs button flips `logsOpen`; this effect loads the real
   * runtime log through the existing status API whenever it opens.
   */
  useEffect(() => {
    if (!logsOpen || !surfaceActive) return;
    void load({ logs: true });
  }, [logsOpen, surfaceActive, load, projectId]);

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
  const livePreviewUrl = appendPreviewRoute(session?.previewUrl, iframePath);
  const live = session?.state === "ready" && !!livePreviewUrl;
  const unsupported = !status.support.supported;
  const failed = !live && (session?.state === "failed" || session?.state === "expired");
  const exhausted = isExhausted(status);
  /**
   * ⚠️ A READY SESSION CAN BECOME UNREACHABLE. The server probes the provider on
   * every status read; when that probe fails transiently the session is
   * preserved (never destroyed by a read), so the last verified frame stays on
   * screen and the strip says it is a last-known state instead of a fresh one.
   */
  const providerUnreachable = live && status.providerHealth?.reachable === false;
  /**
   * ⭐ ONE DERIVATION FOR THE WHOLE HEADER. Label, dot, spinner and sub-line
   * all come from here, so they cannot contradict each other or the static
   * panel — the old bar showed a spinner and “Preparing…” whenever no session
   * existed, even with no request in flight.
   */
  const hasSavedPreview =
    !projectState || projectState.preview === "ready" || projectState.preview === "stale";
  const header = resolveRuntimeHeader({
    status,
    session,
    live,
    pullingChanges,
    ensuring,
    pollBudgetSpent,
    recoveryPaused,
    generationInProgress,
    blocksProvisioning,
  });

  return (
    <div className="h-full min-h-0 flex flex-col">
      <div className="flex flex-wrap items-center gap-2 border-b border-[var(--clay-line)] bg-card/90 px-2.5 py-1.5 text-[11px]">
        <span className={`h-2 w-2 rounded-full ${headerToneClass(header.tone)}`} aria-hidden="true" />
        <span className="font-medium text-foreground">
          {header.label}
        </span>
        {header.subtext && hasSavedPreview && (
          <span className="text-muted-foreground">· static preview while it gets ready</span>
        )}

        {header.spinner && (
          <span className="ml-auto flex items-center gap-1.5">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" aria-hidden="true" />
          </span>
        )}
      </div>

      {unsupported && !header.waitingForGeneration && (
        <p className="border-b border-warning/25 bg-warning-subtle px-3 py-1.5 text-[11px] text-warning-subtle-foreground dark:border-warning/30">
          {status.support.detail ?? "Live runtime previews support React + Vite, Next.js and Expo web projects."}
        </p>
      )}

      {/*
        The failure strip is the ONLY place a user is asked to act — and only
        after automatic recovery has genuinely stopped. A transient failure is
        invisible: the status label already says the preview is being updated.
      */}
      {!header.waitingForGeneration &&
        (error || notice || (exhausted && failed) || providerUnreachable) && (
        <div
          role="status"
          className="flex items-start gap-1.5 border-b border-[var(--clay-line)] bg-[var(--clay-sunken)] px-3 py-1.5 text-[11px] "
        >
          {(error || exhausted) && <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0 text-warning" />}
          <span className="min-w-0 flex-1 text-foreground">
            {error ??
              (exhausted
                ? `${status.autoRecovery?.message ?? "The live preview could not be started."}${
                    session?.failureReason ? ` ${session.failureReason}` : ""
                  }`
                : providerUnreachable
                  ? "Preview connection interrupted. This is the last preview Mavly verified; it is reconnecting automatically."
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
            previewUrl={livePreviewUrl as string}
            viewport={viewport}
            reloadKey={reloadKey + previewUrlKey(livePreviewUrl)}
            onRuntimeMessage={(message) => setNotice(message)}
          />
        )}
      </div>

      {logsOpen && surfaceActive && (
        <div className="max-h-48 shrink-0 overflow-auto border-t border-[var(--clay-line)] bg-[#111] px-3 py-2">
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
