/**
 * Progressive, task-aware context retrieval.
 *
 * This layer ranks an existing authoritative file set and emits a bounded
 * context plan. It never mutates files, never fetches new source, and never
 * replaces the project's real files as implementation evidence.
 */

export interface ContextFile {
  path: string;
  content: string;
}

export interface ContextTask {
  prompt: string;
  requirements?: readonly string[];
  focusPaths?: readonly string[];
  maxFiles?: number;
  maxChars?: number;
}

export interface ContextSelection {
  path: string;
  reason: "focus" | "task" | "dependency" | "test" | "related";
  score: number;
  tier: "full" | "summary" | "path";
  chars: number;
}

export interface ContextPlan {
  version: 1;
  selection: ContextSelection[];
  omittedPaths: string[];
  estimatedChars: number;
  expansionIterations: number;
  retrievalMetrics: {
    candidateFiles: number;
    selectedFiles: number;
    selectedBytes: number;
    omittedFiles: number;
  };
}

const DEFAULT_MAX_FILES = 24;
const DEFAULT_MAX_CHARS = 60_000;
const PATH_WEIGHT = 12;
const TERM_WEIGHT = 6;
const DEPENDENCY_WEIGHT = 8;
const TEST_WEIGHT = 3;

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "you", "are",
  "how", "can", "would", "should", "please", "make", "build", "create", "change",
  "add", "fix", "website", "app", "project", "page", "button", "color", "file",
]);

export function retrievalTerms(task: ContextTask): string[] {
  const raw = `${task.prompt} ${(task.requirements ?? []).join(" ")}`
    .toLowerCase()
    .replace(/[^\p{L}\p{N}/._-]+/gu, " ")
    .split(/\s+/)
    .filter((term) => term.length >= 3 && !STOP_WORDS.has(term));
  return [...new Set(raw)].slice(0, 40);
}

function scoreFile(file: ContextFile, terms: readonly string[], focus: readonly string[]): { score: number; reason: ContextSelection["reason"] } {
  const path = file.path.toLowerCase();
  let score = 0;
  let reason: ContextSelection["reason"] = "related";

  const focusIndex = focus.findIndex((candidate) => path.includes(candidate.toLowerCase()));
  if (focusIndex >= 0) {
    score += PATH_WEIGHT * (focus.length - focusIndex);
    reason = "focus";
  }
  for (const term of terms) {
    if (path.includes(term)) score += PATH_WEIGHT;
    if (file.content.toLowerCase().includes(term)) score += TERM_WEIGHT;
  }
  if (/\bimport\b|\bfrom\s+["']/.test(file.content)) {
    for (const term of terms) {
      if (file.content.includes(`/${term}`) || file.content.includes(`@/${term}`)) {
        score += DEPENDENCY_WEIGHT;
        if (reason === "related") reason = "dependency";
      }
    }
  }
  if (/(^|\/)(test|tests|spec|__tests__)/.test(path) || /\.(test|spec)\.[jt]sx?$/.test(path)) {
    score += TEST_WEIGHT;
    if (reason === "related") reason = "test";
  }
  return { score, reason };
}

function summaryOf(content: string, maxChars: number): string {
  const lines = content.split("\n");
  const significant = lines.filter((line) => {
    const trimmed = line.trim();
    return trimmed.length > 0 && !trimmed.startsWith("//") && !trimmed.startsWith("*");
  });
  const head = significant.slice(0, 24).join("\n");
  return head.length > maxChars ? head.slice(0, maxChars) : head;
}

/**
 * Build a bounded context plan. Small tasks get a small set; complex tasks can
 * expand up to `maxFiles`/`maxChars` but never silently include everything.
 */
export function planContext(files: readonly ContextFile[], task: ContextTask): ContextPlan {
  const terms = retrievalTerms(task);
  const focus = (task.focusPaths ?? []).slice(0, 20);
  const maxFiles = Math.max(1, Math.min(80, task.maxFiles ?? DEFAULT_MAX_FILES));
  const maxChars = Math.max(1_000, Math.min(500_000, task.maxChars ?? DEFAULT_MAX_CHARS));

  const ranked = files.map((file) => ({ file, ...scoreFile(file, terms, focus) }))
    .sort((a, b) => b.score - a.score || a.file.path.localeCompare(b.file.path));

  const selection: ContextSelection[] = [];
  const omittedPaths: string[] = [];
  let used = 0;
  let expansions = 0;

  for (const entry of ranked) {
    if (entry.score <= 0) {
      omittedPaths.push(entry.file.path);
      continue;
    }
    if (selection.length >= maxFiles) {
      omittedPaths.push(entry.file.path);
      continue;
    }
    const remaining = maxChars - used;
    if (remaining <= 0) {
      omittedPaths.push(entry.file.path);
      continue;
    }
    const fullLength = entry.file.content.length;
    const tier: ContextSelection["tier"] = fullLength <= remaining ? "full"
      : summaryOf(entry.file.content, remaining).length > 200 ? "summary" : "path";
    const chars = tier === "full" ? fullLength : tier === "summary" ? Math.min(remaining, summaryOf(entry.file.content, remaining).length) : entry.file.path.length;
    if (tier !== "full") expansions += 1;
    selection.push({ path: entry.file.path, reason: entry.reason, score: entry.score, tier, chars });
    used += chars;
  }

  return {
    version: 1,
    selection,
    omittedPaths,
    estimatedChars: used,
    expansionIterations: expansions,
    retrievalMetrics: {
      candidateFiles: files.length,
      selectedFiles: selection.length,
      selectedBytes: files.filter((file) => selection.some((item) => item.path === file.path))
        .reduce((sum, file) => sum + file.content.length, 0),
      omittedFiles: omittedPaths.length,
    },
  };
}

/** Render only selected files; full bodies are used for editing evidence. */
export function renderContextPlan(files: readonly ContextFile[], plan: ContextPlan): string {
  const byPath = new Map(files.map((file) => [file.path, file]));
  const blocks: string[] = [];
  for (const item of plan.selection) {
    const file = byPath.get(item.path);
    if (!file) continue;
    const body = item.tier === "full" ? file.content : item.tier === "summary" ? summaryOf(file.content, item.chars) : "";
    blocks.push(`<file path="${item.path}" tier="${item.tier}" reason="${item.reason}">\n${body}\n</file>`);
  }
  if (plan.omittedPaths.length > 0) {
    blocks.push(`<omitted_files count="${plan.omittedPaths.length}">\n${plan.omittedPaths.slice(0, 40).join("\n")}\n</omitted_files>`);
  }
  return blocks.join("\n\n");
}
