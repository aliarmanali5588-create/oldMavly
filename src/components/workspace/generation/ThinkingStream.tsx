"use client";

import * as React from "react";
import { AnimatePresence, motion } from "framer-motion";
import { CheckIcon, ChevronDownIcon, FileIcon, TriangleAlertIcon } from "lucide-react";
import type { RunProgressView, RunStage } from "@/lib/run-progress";
import { cn } from "@/lib/utils";
import {
  FILE_STREAM_VISIBLE_MAX,
  buildFileStream,
  countSettled,
  fileTypeLabel,
  fileTypeTone,
  type FileStreamEntry,
} from "@/components/workspace/generation/file-stream";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";

/**
 * ═══ THE LIVE "THINKING & FILE STREAM" ══════════════════════════════════════
 *
 * What the chat shows while a run is in flight: one shimmering status line, a
 * running clock, and a pill per file the backend has actually reported.
 *
 * ⚠️ NOTHING HERE IS A TIMER. The old box advanced a fake checklist on a schedule,
 * which meant it could claim "Writing code" while the engine was still planning, and
 * could finish while the run was still going. Every word and every pill below is
 * derived from `RunProgressView` — the engine's own `agent/progress` projection. If
 * the engine has said nothing, this shows "Thinking…" and no pills, which is the
 * truth.
 *
 * ⚠️ THE STATUS LINE IS `aria-live="polite"` AND THE PILLS ARE NOT. A screen reader
 * should hear "Writing files…" once when it changes, not every file that lands.
 */

const STATUS_COPY: Record<RunStage, string> = {
  queued: "Thinking…",
  planning: "Architecting layout…",
  "writing-files": "Writing files…",
  "validating-output": "Checking the build…",
  "preparing-preview": "Wiring up the preview…",
  retrying: "Retrying a step…",
  sandbox: "Preparing the workspace…",
  starting: "Starting the agent…",
  thinking: "Thinking…",
  working: "Writing files…",
  build: "Building the app…",
  deploy: "Updating the preview…",
  fixing: "Fixing an issue…",
  "wrapping-up": "Wrapping up…",
  "entry-page": "Setting the home page…",
  done: "Done",
  failed: "Stopped",
  cancelled: "Cancelled",
  incomplete: "Stopped",
};

export function streamStatusText(stage: RunStage | null, retrying = false): string {
  if (retrying) return "Retrying a step…";
  return stage ? STATUS_COPY[stage] : "Thinking…";
}

/** `12s`, `1m 04s`. Deliberately short — it sits beside the status, not instead of it. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return `${seconds}s`;
  return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** The pulsing dot. Pure CSS so it costs no JS and settles under reduced motion. */
function PulsingDot({ active }: { active: boolean }) {
  return (
    <span aria-hidden className="relative inline-flex size-2 shrink-0">
      {active && (
        <span className="stream-dot-ping absolute inset-0 rounded-full bg-primary/40" />
      )}
      <span className="relative inline-flex size-2 rounded-full bg-primary" />
    </span>
  );
}

function FilePill({ entry, index }: { entry: FileStreamEntry; index: number }) {
  const still = useReducedMotionSafe();
  const label = fileTypeLabel(entry.path);
  const failed = entry.state === "failed";
  const settled = entry.state === "done";

  return (
    <motion.li
      layout={!still}
      initial={still ? false : { opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1], delay: still ? 0 : Math.min(index, 6) * 0.02 }}
      className={cn(
        "flex min-w-0 items-center gap-2 rounded-full border px-2.5 py-1.5 text-xs",
        "border-[var(--clay-line)] bg-card/80 shadow-[var(--clay-elev-1)]",
        "dark:border-white/10 dark:bg-white/[0.04]",
        failed && "border-destructive/30 bg-destructive/5",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-md bg-[var(--clay-sunken)]",
          "dark:bg-white/[0.06]",
          failed ? "text-destructive" : fileTypeTone(entry.path),
        )}
      >
        <FileIcon className="size-3" />
      </span>

      <span className="sr-only">{label} file</span>

      <span className="min-w-0 flex-1 truncate font-mono text-[11px] leading-none text-foreground/90" title={entry.path}>
        {entry.path}
      </span>

      {(entry.added > 0 || entry.removed > 0) && (
        <span aria-hidden className="shrink-0 text-[10px] tabular-nums">
          {entry.added > 0 && <span className="text-success">+{entry.added}</span>}
          {entry.added > 0 && entry.removed > 0 && " "}
          {entry.removed > 0 && <span className="text-destructive">−{entry.removed}</span>}
        </span>
      )}

      <span aria-hidden className="flex size-3.5 shrink-0 items-center justify-center">
        {failed ? (
          <TriangleAlertIcon className="size-3 text-destructive" />
        ) : settled ? (
          <motion.span
            initial={still ? false : { scale: 0.5, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
          >
            <CheckIcon className="size-3 text-success" />
          </motion.span>
        ) : (
          <span className="stream-pill-spinner size-3 rounded-full border-[1.5px] border-muted-foreground/30 border-t-muted-foreground" />
        )}
      </span>
    </motion.li>
  );
}

export function ThinkingStream({
  progress,
  isRunning,
  elapsedMs,
  statusOverride,
  className,
  activitySlot,
}: {
  progress: RunProgressView | null;
  isRunning: boolean;
  elapsedMs: number;
  /**
   * A surface whose status API does not produce a `RunProgressView` (the Android
   * workspace) passes its own already-resolved status line. Without it the stream
   * would have to invent a stage, so it is used verbatim when present.
   */
  statusOverride?: string;
  className?: string;
  /** The SAME event source, rendered inside this panel below the file list. */
  activitySlot?: React.ReactNode;
}) {
  const still = useReducedMotionSafe();
  const [open, setOpen] = React.useState(true);

  const stage = progress?.stage ?? null;
  const retrying = progress?.retrying ?? false;
  const entries = React.useMemo(
    () => buildFileStream(progress?.steps ?? [], progress?.files ?? []),
    [progress?.steps, progress?.files],
  );
  const settledCount = countSettled(entries);
  const status = statusOverride ?? streamStatusText(stage, retrying);
  const visible = entries.slice(-FILE_STREAM_VISIBLE_MAX);

  return (
    <section
      aria-label="Generation activity"
      aria-busy={isRunning}
      data-testid="thinking-stream"
      className={cn(
        "overflow-hidden rounded-xl border border-[var(--clay-line)] bg-card/70 shadow-[var(--clay-elev-1)]",
        "dark:border-white/10 dark:bg-white/[0.03]",
        className,
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-[var(--clay-sunken)]/60 dark:hover:bg-white/[0.03]"
      >
        <PulsingDot active={isRunning} />

        <p
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={cn(
            "stream-shimmer min-w-0 flex-1 truncate text-sm font-medium",
            !isRunning && "stream-shimmer-idle",
          )}
        >
          {status}
        </p>

        <span data-tabular className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
          {formatElapsed(elapsedMs)}
        </span>

        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none",
            open ? "rotate-180" : "rotate-0",
          )}
        />
      </button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="feed"
            initial={still ? false : { height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={still ? undefined : { height: 0, opacity: 0 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            className="overflow-hidden"
          >
            <div className="border-t border-[var(--clay-line)] px-3 pb-2.5 pt-2 dark:border-white/10">
              {visible.length === 0 ? (
                <p className="py-1 text-[11px] text-muted-foreground">
                  Waiting for the first file…
                </p>
              ) : (
                <>
                  <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto pr-0.5">
                    {visible.map((entry, index) => (
                      <FilePill key={entry.path} entry={entry} index={index} />
                    ))}
                  </ul>
                  <p className="mt-2 text-[10px] text-muted-foreground">
                    {settledCount} of {entries.length}{" "}
                    {plural(entries.length, "file", "files")} written
                  </p>
                </>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {activitySlot && (
        <div className="chat-generation-activity border-t border-[var(--clay-line)] px-3 pb-2.5 pt-2 dark:border-white/10">
          {activitySlot}
        </div>
      )}
    </section>
  );
}

/**
 * ═══ THE RECEIPT ════════════════════════════════════════════════════════════
 *
 * What the stream collapses into once the run is over: `Worked for 18s • 6 files
 * updated ⌄`. Clicking it reopens the same pills, read-only.
 *
 * ⚠️ IT IS A RECEIPT, NOT A SECOND CONFIRMATION. The run's own finish message still
 * says "Completed" in the conversation; this line only records how long it took and
 * what it touched, which the conversation does not say anywhere else.
 */
export function GenerationReceipt({
  entries,
  elapsedMs,
  failed = false,
  className,
}: {
  entries: readonly FileStreamEntry[];
  elapsedMs: number;
  failed?: boolean;
  className?: string;
}) {
  const still = useReducedMotionSafe();
  const [open, setOpen] = React.useState(false);
  const files = entries.length;

  return (
    <div className={cn("text-xs", className)}>
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="inline-flex items-center gap-1.5 rounded-full px-1 py-0.5 text-muted-foreground transition-colors hover:text-foreground"
      >
        <span data-tabular className="tabular-nums">
          {failed ? "Stopped after" : "Worked for"} {formatElapsed(elapsedMs)}
        </span>
        {files > 0 && (
          <>
            <span aria-hidden>·</span>
            <span>
              {files} {plural(files, "file", "files")} {failed ? "touched" : "updated"}
            </span>
          </>
        )}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 transition-transform duration-200 motion-reduce:transition-none",
            open ? "rotate-180" : "rotate-0",
          )}
        />
      </button>

      <AnimatePresence initial={false}>
        {open && files > 0 && (
          <motion.ul
            key="receipt"
            initial={still ? false : { height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={still ? undefined : { height: 0, opacity: 0 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            className="mt-1.5 flex flex-col gap-1 overflow-hidden"
          >
            {entries.map((entry) => (
              <li key={entry.path} className="flex min-w-0 items-center gap-1.5 pl-1">
                <CheckIcon
                  aria-hidden
                  className={cn("size-3 shrink-0", entry.state === "failed" ? "text-destructive" : "text-success")}
                />
                <span className="truncate font-mono text-[11px] text-muted-foreground" title={entry.path}>
                  {entry.path}
                </span>
              </li>
            ))}
          </motion.ul>
        )}
      </AnimatePresence>
    </div>
  );
}
