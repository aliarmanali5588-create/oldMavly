"use client";

import * as React from "react";
import { vcaasApi } from "@/lib/vcaas";

/**
 * ═══ THE CODE RAIN'S SOURCE — REAL GENERATED LINES, NOT DECORATION ══════════
 *
 * The waterfall behind the glass card streams the project's own source. It reads at
 * most `MAX_FILES` files, once each, through the free `files/content` read, and only
 * while a run is actually in flight.
 *
 * ⚠️ IT NEVER BLOCKS THE CANVAS. Every failure — no files yet, a 404 while the first
 * batch is still being written, a binary file, a network error — resolves to "no
 * lines", and the canvas renders without the rain. This is the one part of the
 * generation UI that is allowed to be empty.
 *
 * ⚠️ AND IT IS CAPPED. A 4000-line file would be a wall of text at 5% opacity; the
 * rain takes a slice of interesting-looking lines and stops.
 */

const MAX_FILES = 3;
const MAX_LINES = 46;
const MAX_LINE_CHARS = 96;

/** Files worth reading: source, not lockfiles or assets. */
const READABLE = /\.(tsx?|jsx?|css|json|md|html)$/i;
const SKIP = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock)$/i;

function linesFrom(content: string): string[] {
  const out: string[] = [];
  for (const raw of content.split("\n")) {
    const line = raw.trimEnd();
    // Blank lines and lone braces make the rain look like noise, not code.
    if (line.trim().length < 3) continue;
    if (/^[)}\];,]+$/.test(line.trim())) continue;
    out.push(line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line);
  }
  return out;
}

export function useCodeRainLines(projectId: string, paths: readonly string[], enabled: boolean): string[] {
  const [lines, setLines] = React.useState<string[]>([]);
  /** Paths already read, so a poll that re-reports the same file costs nothing. */
  const read = React.useRef(new Set<string>());

  React.useEffect(() => {
    if (!enabled) return;

    const candidates = paths.filter((path) => READABLE.test(path) && !SKIP.test(path));
    const next = candidates.filter((path) => !read.current.has(path)).slice(0, MAX_FILES);
    if (next.length === 0) return;

    let cancelled = false;
    void (async () => {
      const collected: string[] = [];
      for (const path of next) {
        read.current.add(path);
        const res = await vcaasApi.files.content(projectId, path).catch(() => null);
        if (cancelled) return;
        if (!res?.ok || res.data?.encoding !== "utf8") continue;
        collected.push(...linesFrom(res.data.content));
      }
      if (cancelled || collected.length === 0) return;
      setLines((current) => {
        // Keep the newest slice, but never let the array grow without bound.
        const merged = [...current, ...collected];
        return merged.slice(-MAX_LINES);
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [projectId, paths, enabled]);

  /** A new run starts with a clean waterfall. */
  React.useEffect(() => {
    if (enabled) return;
    read.current.clear();
    setLines([]);
  }, [enabled]);

  return lines;
}
