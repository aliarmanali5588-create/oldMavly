/**
 * ═══ THE LIVE FILE STREAM — WHAT THE BACKEND HAS ACTUALLY CONFIRMED ═════════
 *
 * The generation UI never invents a file. Every pill it renders comes from a real
 * `RunStep` the engine reported through `GET …/agent/progress`, folded here into
 * one row per path.
 *
 * ⚠️ THE FOLD IS THE POINT, NOT A FORMATTER. The engine reports a step per action,
 * so a file that was created and then edited four times arrives as five steps. A
 * feed that rendered those five would be a log, not a stream — the pill for
 * `src/App.tsx` should appear once and settle once. Later steps for the same path
 * update the row in place and keep its original position, so the list reads top to
 * bottom in the order the work actually happened.
 *
 * ⚠️ A FILE IS ONLY `done` WHEN THE BACKEND SAYS SO. A `create`/`edit` step carries
 * `ok` only when the engine reported an outcome; while it is absent the row stays
 * `writing` and keeps its spinner. We never flip a checkmark on optimism.
 */

import type { RunFile, RunStep } from "@/lib/run-progress";

export type FileStreamState = "writing" | "done" | "failed";

export interface FileStreamEntry {
  /** Project-relative path, already sanitised by `sanitizeRunProgress`. */
  path: string;
  /** The first action we saw for this path — decides the icon. */
  change: RunFile["change"];
  state: FileStreamState;
  /** Net line movement, summed across every step for this path. */
  added: number;
  removed: number;
}

/** How many pills the expanded feed will render. The summary counts every file. */
export const FILE_STREAM_VISIBLE_MAX = 40;

const WRITE_KINDS = new Set<RunStep["kind"]>(["create", "edit", "delete"]);

function stateFor(ok: boolean | undefined): FileStreamState {
  if (ok === false) return "failed";
  if (ok === true) return "done";
  return "writing";
}

/**
 * Fold the engine's steps into one entry per path, oldest action first.
 *
 * ⚠️ THE TWO SOURCES OVERLAP, AND NEITHER IS COMPLETE. `files` is the engine's
 * cumulative change list for the whole run; `steps` is a rolling window of the most
 * recent actions. A file appears in BOTH once it has been written, so summing their
 * `added`/`removed` double-counts every line.
 *
 * The rule is therefore: a step's own numbers WIN when it reports any, because the
 * step is the specific action; `files` supplies the totals for a path whose steps
 * have scrolled out of the window, and seeds the row so it stays listed. A step that
 * reports no numbers (`ok` only) never erases the totals already known.
 */
export function buildFileStream(
  steps: readonly RunStep[],
  files: readonly RunFile[] = [],
): FileStreamEntry[] {
  const byPath = new Map<string, FileStreamEntry>();

  for (const file of files) {
    if (!file.path) continue;
    byPath.set(file.path, {
      path: file.path,
      change: file.change,
      state: "done",
      added: file.added,
      removed: file.removed,
    });
  }

  for (const step of steps) {
    if (!WRITE_KINDS.has(step.kind) || !step.file) continue;
    const change = step.kind as RunFile["change"];
    const existing = byPath.get(step.file);
    const stepAdded = step.added ?? 0;
    const stepRemoved = step.removed ?? 0;
    const stepReportsLines = stepAdded > 0 || stepRemoved > 0;

    if (!existing) {
      // No cumulative row for this path yet — the step is all we know about it.
      byPath.set(step.file, {
        path: step.file,
        change,
        state: stateFor(step.ok),
        added: stepAdded,
        removed: stepRemoved,
      });
      continue;
    }

    byPath.set(step.file, {
      ...existing,
      state: stateFor(step.ok),
      added: stepReportsLines ? stepAdded : existing.added,
      removed: stepReportsLines ? stepRemoved : existing.removed,
    });
  }

  return [...byPath.values()];
}

/** How many of these rows the backend has confirmed. */
export const countSettled = (entries: readonly FileStreamEntry[]): number =>
  entries.reduce((total, entry) => (entry.state === "done" ? total + 1 : total), 0);

/**
 * The file type shown on the pill, derived from the extension only.
 *
 * ⚠️ IT IS A LABEL, NOT A LANGUAGE GUESS. `tsx` and `ts` are distinguished because
 * the difference is visible in the path anyway; anything unrecognised falls back to
 * its own uppercase extension (capped) so a `.prisma` file still reads as itself.
 */
export function fileTypeLabel(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "FILE";
  const ext = name.slice(dot + 1).toLowerCase();
  switch (ext) {
    case "tsx":
      return "TSX";
    case "ts":
      return "TS";
    case "jsx":
      return "JSX";
    case "js":
    case "mjs":
    case "cjs":
      return "JS";
    case "css":
      return "CSS";
    case "scss":
    case "sass":
      return "SCSS";
    case "json":
      return "JSON";
    case "md":
    case "mdx":
      return "MD";
    case "html":
      return "HTML";
    case "svg":
      return "SVG";
    case "yml":
    case "yaml":
      return "YML";
    case "sql":
      return "SQL";
    case "prisma":
      return "PRISMA";
    default:
      return ext.slice(0, 4).toUpperCase();
  }
}

/**
 * The language class for the icon plate, so a stylesheet and a component do not
 * look identical at a glance. Kept as a closed set of Tailwind classes — a dynamic
 * `text-${color}` would be purged.
 */
export function fileTypeTone(path: string): string {
  const label = fileTypeLabel(path);
  switch (label) {
    case "TSX":
    case "TS":
    case "JSX":
    case "JS":
      return "text-sky-600 dark:text-sky-300";
    case "CSS":
    case "SCSS":
      return "text-fuchsia-600 dark:text-fuchsia-300";
    case "JSON":
      return "text-amber-600 dark:text-amber-300";
    case "MD":
      return "text-slate-600 dark:text-slate-300";
    case "HTML":
    case "SVG":
      return "text-orange-600 dark:text-orange-300";
    case "SQL":
    case "PRISMA":
      return "text-emerald-600 dark:text-emerald-300";
    default:
      return "text-muted-foreground";
  }
}
