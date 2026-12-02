"use client";

import { useSyncExternalStore } from "react";
import { ANIMATED_PROMPTS } from "@/lib/animated-placeholder";
import { useAnimatedPlaceholder } from "./useAnimatedPlaceholder";

const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";

function subscribeToReducedMotion(onChange: () => void) {
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener("change", onChange);
  return () => query.removeEventListener("change", onChange);
}

function getReducedMotionSnapshot() {
  return window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

function getServerReducedMotionSnapshot() {
  return false;
}

export function AnimatedPlaceholder({
  active,
  prompts = ANIMATED_PROMPTS,
  respectReducedMotion = false,
}: {
  active: boolean;
  prompts?: readonly string[];
  respectReducedMotion?: boolean;
}) {
  const prefersReducedMotion = useSyncExternalStore(
    subscribeToReducedMotion,
    getReducedMotionSnapshot,
    getServerReducedMotionSnapshot,
  );
  const reduceMotion = respectReducedMotion && prefersReducedMotion;
  const { text } = useAnimatedPlaceholder({
    active: active && !reduceMotion,
    prompts,
  });

  if (!active) return null;

  const visibleText = reduceMotion ? prompts[0] ?? "" : text;

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 top-0 min-h-[96px] select-none rounded-t-[20px] bg-card px-5 pt-5 text-[15px] leading-relaxed text-muted-foreground sm:min-h-[112px] sm:text-base"
    >
      <span>{visibleText}</span>
      {!reduceMotion && (
        <span className="ml-px inline-block h-[1.05em] w-[2px] translate-y-[0.15em] animate-pulse bg-[var(--brand-blue)] align-baseline" />
      )}
    </div>
  );
}
