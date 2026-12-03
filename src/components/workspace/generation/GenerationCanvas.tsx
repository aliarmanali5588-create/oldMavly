"use client";

import * as React from "react";
import { AnimatePresence, motion } from "framer-motion";
import type { RunProgressView, RunStage } from "@/lib/run-progress";
import { cn } from "@/lib/utils";
import { streamStatusText } from "@/components/workspace/generation/ThinkingStream";
import { useCodeRainLines } from "@/components/workspace/generation/useCodeRain";
import { useReducedMotionSafe } from "@/components/workspace/generation/useReducedMotionSafe";

/**
 * ═══ THE GENERATION CANVAS ══════════════════════════════════════════════════
 *
 * What fills the preview pane before there is anything to preview: an ambient
 * aurora, a dot grid, a frosted glass card, and — at 5% opacity — the project's own
 * generated code falling behind it.
 *
 * ⚠️ IT REPLACED A WIREFRAME, AND THE DIFFERENCE IS NOT DECORATION. The old loader
 * drew a grey browser mockup that looked like a website taking shape, which was a
 * picture of an outcome rather than a report of one. This canvas makes no claim
 * about the result: it shows the ambient state of *working*, and the real, per-file
 * truth lives in the chat's stream beside it.
 *
 * ⚠️ THE MICRO-COPY IS AMBIENT, NOT STATUS. The three rotating lines are texture —
 * the authoritative "what is happening" is the status line in `ThinkingStream`,
 * which is driven by the engine. Nothing here should ever be read as a progress
 * claim, which is why it never mentions a percentage, a file, or a duration.
 */

const MICRO_COPY = [
  "Designing coffee shop aesthetic…",
  "Crafting responsive hero section…",
  "Polishing micro-interactions…",
] as const;

const MICRO_COPY_MS = 3_000;

/** The rotating line under the loader. Cross-fades; never re-mounts the card. */
function MicroCopy({ paused }: { paused: boolean }) {
  const still = useReducedMotionSafe();
  const [index, setIndex] = React.useState(0);

  React.useEffect(() => {
    if (paused) return;
    const timer = setInterval(() => {
      setIndex((value) => (value + 1) % MICRO_COPY.length);
    }, MICRO_COPY_MS);
    return () => clearInterval(timer);
  }, [paused]);

  return (
    <div className="relative h-5 w-full overflow-hidden" aria-hidden>
      <AnimatePresence initial={false} mode="wait">
        <motion.p
          key={index}
          initial={still ? false : { opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={still ? undefined : { opacity: 0, y: -6 }}
          transition={{ duration: 0.42, ease: [0.16, 1, 0.3, 1] }}
          className="absolute inset-0 truncate text-center text-[12px] text-muted-foreground dark:text-white/60"
        >
          {MICRO_COPY[index]}
        </motion.p>
      </AnimatePresence>
    </div>
  );
}

/** A thin ring with a lit arc framing the Mavly icon. Cheaper and calmer than a spinner. */
function RingLoader({ active }: { active: boolean }) {
  return (
    <span aria-hidden className="relative flex size-13 items-center justify-center">
      <span className="absolute inset-0 rounded-full border border-foreground/15 dark:border-white/15" />
      <span
        className={cn(
          "absolute inset-0 rounded-full border-[2px] border-transparent border-t-foreground/80 dark:border-t-white/90",
          active && "stream-spin",
        )}
      />
      <img
        src="/darklogo/MavlyDark.png"
        alt=""
        width={1200}
        height={1200}
        className="size-8 select-none rounded-full bg-black object-contain"
      />
    </span>
  );
}

/** The code waterfall. Real lines, very low opacity, two columns drifting at different speeds. */
function CodeRain({ lines, paused }: { lines: string[]; paused: boolean }) {
  const still = useReducedMotionSafe();
  if (still || lines.length === 0) return null;

  const half = Math.ceil(lines.length / 2);
  const columns = [lines.slice(0, half), lines.slice(half)];

  return (
    <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden opacity-[0.05]">
      {columns.map((column, index) => (
        <div
          key={index}
          className={cn(
            "absolute top-0 flex w-[46%] flex-col gap-1 font-mono text-[10px] leading-relaxed text-foreground",
            index === 0 ? "left-[3%] code-rain-a" : "right-[3%] code-rain-b",
          )}
          style={{ animationPlayState: paused ? "paused" : "running" }}
        >
          {/* Duplicated once so the loop has no visible seam. */}
          {[...column, ...column].map((line, lineIndex) => (
            <span key={lineIndex} className="whitespace-pre">
              {line}
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

export function GenerationCanvas({
  progress,
  stage = null,
  retrying = false,
  previewReady = false,
  motionActive = true,
  motionPaused = false,
  projectId,
}: {
  progress?: RunProgressView | null;
  stage?: RunStage | null;
  retrying?: boolean;
  previewReady?: boolean;
  motionActive?: boolean;
  motionPaused?: boolean;
  projectId: string;
}) {
  const still = useReducedMotionSafe();
  const paused = motionPaused || still;

  const filePaths = React.useMemo(
    () => (progress?.files ?? []).map((file) => file.path),
    [progress?.files],
  );
  const rainLines = useCodeRainLines(projectId, filePaths, motionActive);

  const label = retrying
    ? "Retrying a step…"
    : stage === "done" && !previewReady
      ? "Waiting for the preview…"
      : streamStatusText(stage);

  return (
    <div
      data-testid="generation-canvas"
      data-motion={motionActive ? "active" : "settled"}
      data-motion-paused={motionPaused || undefined}
      aria-busy={motionActive}
      className="generation-canvas absolute inset-0 overflow-hidden bg-[var(--clay-base)]"
    >
      {/* ── The ambient field ───────────────────────────────────────────── */}
      <div aria-hidden className="generation-dot-grid absolute inset-0" />
      <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
        <span className="generation-blob generation-blob-a" />
        <span className="generation-blob generation-blob-b" />
        <span className="generation-blob generation-blob-c" />
      </div>

      <CodeRain lines={rainLines} paused={paused} />

      {/* ── The glass card ──────────────────────────────────────────────── */}
      <div className="relative flex h-full w-full items-center justify-center p-6">
        <motion.div
          initial={still ? false : { opacity: 0, y: 10, scale: 0.98 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.5, ease: [0.16, 1, 0.3, 1] }}
          className="generation-glass flex w-full max-w-[320px] flex-col items-center gap-3.5 rounded-2xl px-7 py-8 backdrop-blur-xl backdrop-saturate-150"
        >
          <RingLoader active={motionActive && !paused} />

          <p
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="stream-shimmer max-w-full truncate text-center text-sm font-medium"
          >
            {label}
          </p>

          <MicroCopy paused={paused} />
        </motion.div>
      </div>
    </div>
  );
}
