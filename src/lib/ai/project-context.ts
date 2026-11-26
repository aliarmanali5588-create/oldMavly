/**
 * ═══ PROJECT CONTEXT SELECTION — DEPENDENCY-AWARE, DETERMINISTIC, BOUNDED ════
 *
 * The batch pipeline used to hand EVERY saved file to EVERY code batch. After the
 * first few files that is mostly a re-send of context the model already used, and
 * for a mature project it is the biggest single input-token cost of a run.
 *
 * This module decides, per batch, which files are actually relevant:
 *
 *   1. the files this batch was asked to write (their current content is what the
 *      model must preserve);
 *   2. the project's stable contract files (manifest, config, entry points,
 *      global stylesheet) so a change cannot silently break the app;
 *   3. the two-hop dependency closure of those files (what they import — including
 *      a component's own stylesheet — and which files import them) so shared
 *      components keep a consistent contract;
 *   4. nothing else by content — every remaining path is still NAMED in the prompt
 *      with an explicit note, so the model can request one instead of assuming it
 *      does not exist.
 *
 * ⚠️ SMALL PROJECTS ARE UNCHANGED. At or below `SMALL_PROJECT_FILE_LIMIT` every
 * file is still included; the selection only starts trimming when the project is
 * large enough for the trim to be a real saving.
 *
 * ⚠️ IT CANNOT CROSS PROJECTS. There is no cache key, no shared store and no
 * module-level state: the caller passes the current project's files in and gets a
 * selection back. A summary is reused only inside one invocation, and only while
 * the source hash it was derived from is unchanged.
 *
 * Pure: no Supabase, no provider, no filesystem, no clock.
 */

import { createHash } from "node:crypto";

import type { AgentFile } from "./agent";

/** At or below this many files the whole project is still sent, as before. */
export const SMALL_PROJECT_FILE_LIMIT = 12;

/**
 * Contract files every batch must see, whatever it was asked to write.
 *
 * ⚠️ PATTERNS, NOT EXACT PATHS. A project may keep its app in `src/app/` or use
 * the `pages/` router, and an imported project is not required to follow the
 * generated layout. An exact-path list silently gave such a project NO entry
 * point in a large batch, which is the worst of both worlds: less context and a
 * broken contract. These patterns cover every supported entry point wherever it
 * lives.
 */
export const PROJECT_ANCHOR_PATTERNS: readonly RegExp[] = [
  /^package\.json$/,
  /^tsconfig(?:\.[a-z]+)?\.json$/,
  /^next\.config\.(?:js|mjs|ts)$/,
  /** Next.js App Router entry points, at the root or under `src/`. */
  /^(?:src\/)?app\/layout\.(?:tsx|jsx|ts|js)$/,
  /^(?:src\/)?app\/page\.(?:tsx|jsx|ts|js)$/,
  /^(?:src\/)?app\/globals\.css$/,
  /** Pages Router entry points. */
  /^(?:src\/)?pages\/(?:_app|_document|index)\.(?:tsx|jsx|ts|js)$/,
  /** Expo / React Native Web entry points. */
  /^(?:src\/)?app\/(?:_layout|index)\.(?:tsx|jsx|ts|js)$/,
  /^app\.(?:json|config\.(?:js|ts))$/,
  /^metro\.config\.(?:js|cjs|mjs)$/,
  /** Static entry documents (the preview shell family). */
  /^(?:public\/)?index\.html$/,
];

/** Kept for callers that document the anchor set as literal paths. */
export const PROJECT_ANCHOR_PATHS: readonly string[] = [
  "package.json",
  "tsconfig.json",
  "next.config.ts",
  "next.config.js",
  "next.config.mjs",
  "app/layout.tsx",
  "app/page.tsx",
  "app/globals.css",
  "app/_layout.tsx",
  "app/index.tsx",
  "app.json",
  "index.html",
  "public/index.html",
];

/** A contract file every batch must see, in any supported project layout. */
export function isContextAnchor(path: string): boolean {
  const normalized = path.trim().replace(/^\.\//, "").toLowerCase();
  if (normalized.length === 0) return false;
  return PROJECT_ANCHOR_PATTERNS.some((pattern) => pattern.test(normalized));
}

/**
 * ═══ THE STATIC PREVIEW SHELL ═════════════════════════════════════════════════
 *
 * `preview.html` is the one generated file a user sees immediately, so it is
 * easy to assume every batch needs it. It does not: it is a SELF-CONTAINED
 * prototype (inline CSS and inline JS, no imports, no external assets), which
 * means no other generated file imports it and it imports nothing. The only
 * batch that needs its body is the batch that is writing it, and that batch
 * always receives it because it is one of its REQUESTED paths.
 *
 * ⚠️ WHAT WAS ACTUALLY WRONG (issue B) was narrower and real: for a project
 * above `SMALL_PROJECT_FILE_LIMIT` the omission was only named in a generic
 * list, and a batch that DID write the shell could lose its supporting UI
 * context to the character budget. Both are fixed here:
 *
 *   · a shell batch receives the shell body (requested) plus the entry points
 *     and their dependency closure, and requested/anchor files are never dropped to
 *     satisfy the budget (see `selectBatchContext`);
 *   · every other batch receives a COMPACT shell contract — path, size, hash and
 *     an explicit statement that it is standalone and not a dependency.
 */
export const PREVIEW_SHELL_PATHS: readonly string[] = [
  "preview.html",
  "index.html",
  "public/index.html",
];

/** True for a static entry document the preview surface may serve. */
export function isPreviewShellPath(path: string): boolean {
  return PREVIEW_SHELL_PATHS.includes(path.trim().replace(/^\.\//, "").toLowerCase());
}

export interface PreviewShellContract {
  path: string;
  bytes: number;
  /** First 12 hex characters of the document's SHA-256. */
  hash: string;
  /** True when this batch received the whole document. */
  included: boolean;
}

/**
 * The shell's compact contract from the CURRENT source (disk + files generated
 * earlier in this run), so a batch never sees a stale hash.
 */
export function previewShellContract(
  files: readonly AgentFile[],
  requestedPaths: readonly string[],
): PreviewShellContract | null {
  const requested = new Set(requestedPaths);
  const shell = files.find((file) => isPreviewShellPath(file.path));
  if (!shell) return null;
  return {
    path: shell.path,
    bytes: Buffer.byteLength(shell.content, "utf8"),
    hash: createHash("sha256").update(shell.content, "utf8").digest("hex").slice(0, 12),
    included: requested.has(shell.path),
  };
}

const SOURCE_PATH = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/i;

/** Specifiers that could resolve inside this project. */
export function parseLocalImports(content: string): string[] {
  const found = new Set<string>();
  if (typeof content !== "string" || content.length === 0) return [];
  const patterns = [
    /(?:^|\n)\s*(?:import|export)\s[^"'`\n]*?from\s*["']([^"']+)["']/g,
    /(?:^|\n)\s*import\s*["']([^"']+)["']/g,
    /\brequire\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const specifier = match[1];
      if (!specifier) continue;
      if (!specifier.startsWith(".") && !specifier.startsWith("@/")) continue;
      found.add(specifier);
      if (found.size >= 80) return [...found];
    }
  }
  return [...found];
}

/** Resolve one local specifier against the project's real paths. */
export function resolveLocalImport(
  specifier: string,
  fromPath: string,
  paths: ReadonlySet<string>,
): string | null {
  if (!specifier.startsWith(".") && !specifier.startsWith("@/")) return null;

  let base: string;
  if (specifier.startsWith("@/")) {
    base = specifier.slice(2);
  } else {
    const directory = fromPath.includes("/")
      ? fromPath.slice(0, fromPath.lastIndexOf("/"))
      : "";
    const resolved: string[] = [];
    for (const part of `${directory}/${specifier}`.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") resolved.pop();
      else resolved.push(part);
    }
    base = resolved.join("/");
  }

  base = base.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    `${base}.jsx`,
    `${base}.css`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
    `${base}/index.js`,
  ];
  return candidates.find((candidate) => paths.has(candidate)) ?? null;
}

export interface DependencyClosureInput {
  files: readonly AgentFile[];
  seeds: readonly string[];
  /** One hop is the contract default; more would re-send the project. */
  maxDepth?: number;
  limit?: number;
  /** Include files that import a seeded file, not only files it imports. */
  includeDependents?: boolean;
}

/**
 * Files reachable from `seeds` through local imports (and, optionally, files that
 * import a seed). Deterministic, bounded by depth and count.
 */
export function dependencyClosure(input: DependencyClosureInput): string[] {
  const byPath = new Map(input.files.map((file) => [file.path, file]));
  const paths = new Set(byPath.keys());
  const maxDepth = Math.max(1, Math.min(3, input.maxDepth ?? 1));
  const limit = Math.max(1, input.limit ?? 24);

  const selected = new Set<string>();
  const queue: Array<{ path: string; depth: number }> = [];
  for (const seed of input.seeds) {
    if (!paths.has(seed) || selected.has(seed)) continue;
    selected.add(seed);
    queue.push({ path: seed, depth: 0 });
  }

  const dependents = new Map<string, string[]>();
  if (input.includeDependents !== false) {
    for (const file of input.files) {
      if (!SOURCE_PATH.test(file.path)) continue;
      for (const specifier of parseLocalImports(file.content)) {
        const resolved = resolveLocalImport(specifier, file.path, paths);
        if (!resolved || resolved === file.path) continue;
        const list = dependents.get(resolved) ?? [];
        if (list.length < 12) list.push(file.path);
        dependents.set(resolved, list);
      }
    }
  }

  while (queue.length > 0) {
    if (selected.size >= limit) break;
    const current = queue.shift()!;
    if (current.depth >= maxDepth) continue;
    const file = byPath.get(current.path);
    if (!file || !SOURCE_PATH.test(file.path)) continue;

    const next: string[] = [];
    for (const specifier of parseLocalImports(file.content)) {
      const resolved = resolveLocalImport(specifier, current.path, paths);
      if (resolved) next.push(resolved);
    }
    for (const dependent of dependents.get(current.path) ?? []) next.push(dependent);

    for (const path of next) {
      if (selected.has(path)) continue;
      if (selected.size >= limit) break;
      selected.add(path);
      queue.push({ path, depth: current.depth + 1 });
    }
  }

  return [...selected];
}

export interface BatchContextInput {
  files: readonly AgentFile[];
  /** The paths this batch was asked to produce. */
  requestedPaths: readonly string[];
  /** Files generated earlier in THIS run, which are not persisted yet. */
  generated?: ReadonlyMap<string, string>;
  /** Character ceiling for the assembled context blocks. */
  maxChars: number;
}

export interface BatchContext {
  /** The files whose full content is sent, in send order. */
  files: AgentFile[];
  /** Paths that exist but were not sent; named in the prompt instead. */
  omittedPaths: string[];
  /** True when nothing was confidently selected and the whole project was sent. */
  broadened: boolean;
  /**
   * The static preview shell's compact contract, or null when the project has
   * none. `included: false` means this batch did NOT receive the document body,
   * which the prompt states explicitly rather than leaving it implicit.
   */
  previewShell: PreviewShellContract | null;
}

/**
 * Assemble one batch's context.
 *
 * ⚠️ REQUESTED FILES ARE NEVER SACRIFICED FOR CONVENIENCE. They come first, so a
 * budget that runs out drops the *surrounding* context, never the file the model
 * was asked to rewrite.
 */
export function selectBatchContext(input: BatchContextInput): BatchContext {
  const merged = new Map<string, string>();
  for (const file of input.files) merged.set(file.path, file.content);
  for (const [path, content] of input.generated ?? []) merged.set(path, content);
  if (merged.size === 0) {
    return { files: [], omittedPaths: [], broadened: false, previewShell: null };
  }

  const files: AgentFile[] = [...merged.entries()].map(([path, content]) => ({
    path,
    content,
  }));

  /** Small projects keep the complete context: trimming them saves almost nothing. */
  if (files.length <= SMALL_PROJECT_FILE_LIMIT) {
    const ordered = [...files].sort((a, b) => priority(a.path) - priority(b.path) || a.path.localeCompare(b.path));
    return {
      files: ordered,
      omittedPaths: [],
      broadened: false,
      previewShell: previewShellContract(files, input.requestedPaths),
    };
  }

  const paths = new Set(merged.keys());
  const requested = input.requestedPaths.filter((path) => paths.has(path));
  const anchors = files
    .map((file) => file.path)
    .filter((path) => isContextAnchor(path) && !requested.includes(path))
    .sort();

  /**
   * ⚠️ DEPTH 2, NOT 1. One hop reaches a component but not that component's own
   * stylesheet or its nested child, so a visual change could omit the CSS that
   * actually controls it. Two hops cover "page → component → component.css" while
   * the 32-path limit and the character budget still bound the result.
   */
  const closure = dependencyClosure({
    files,
    seeds: [...requested, ...anchors],
    maxDepth: 2,
    limit: 32,
  }).filter((path) => !requested.includes(path) && !anchors.includes(path));

  const selection = [...requested, ...anchors, ...closure];
  const broadened = selection.length === 0;
  const order = broadened
    ? files
        .map((file) => file.path)
        .sort((a, b) => priority(a) - priority(b) || a.localeCompare(b))
    : selection;

  const byPath = new Map(files.map((file) => [file.path, file]));
  const included: AgentFile[] = [];
  const omittedPaths: string[] = [];
  const requestedSet = new Set(requested);
  let used = 0;
  for (const path of order) {
    const file = byPath.get(path);
    if (!file) continue;
    const block = `\n--- ${path} ---\n${file.content}`;
    /**
     * ⚠️ A REQUIRED FILE IS NEVER DROPPED TO SATISFY THE BUDGET. The files the
     * batch was asked to write and the project's contract files are correctness
     * requirements: exceeding the character ceiling is the acceptable outcome,
     * and only the surrounding closure is trimmed. Dropping an entry point or a
     * requested file to save tokens is how a batch silently breaks the app.
     */
    const required = requestedSet.has(path) || isContextAnchor(path);
    if (!required && included.length > 0 && used + block.length > input.maxChars) {
      omittedPaths.push(path);
      continue;
    }
    included.push(file);
    used += block.length;
  }

  for (const path of [...merged.keys()].sort((a, b) => a.localeCompare(b))) {
    if (!included.some((file) => file.path === path) && !omittedPaths.includes(path)) {
      omittedPaths.push(path);
    }
  }

  return {
    files: included,
    omittedPaths,
    broadened,
    previewShell: previewShellContract(files, input.requestedPaths),
  };
}

function priority(path: string): number {
  if (isContextAnchor(path)) return 0;
  if (/^(?:tsconfig|jsconfig|next\.config|vite\.config|tailwind\.config|postcss\.config|eslint\.config|app\.json|app\.config)\b/.test(path)) {
    return 1;
  }
  if (path.startsWith("app/api/") || path.startsWith("pages/api/")) return 2;
  if (path.startsWith("app/") || path.startsWith("src/") || path.startsWith("components/")) return 3;
  return 4;
}

export interface IncrementalCandidateInput {
  files: readonly AgentFile[];
  prompt: string;
  limit?: number;
}

export interface IncrementalCandidates {
  /** Existing files most likely to be involved, best first. */
  paths: string[];
  /**
   * True when the prompt did not clearly identify anything, so the selection is a
   * deliberately broader safety net instead of a narrow guess.
   */
  broadened: boolean;
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "into", "your", "you",
  "add", "make", "change", "update", "fix", "please", "should", "would", "could",
  "page", "app", "file", "files", "code", "project", "only", "just", "like",
]);

function promptTokens(prompt: string): string[] {
  const tokens = new Set<string>();
  for (const raw of prompt.toLowerCase().split(/[^a-z0-9._-]+/)) {
    if (raw.length < 3 || STOPWORDS.has(raw)) continue;
    tokens.add(raw.slice(0, 40));
    if (tokens.size >= 40) break;
  }
  return [...tokens];
}

/**
 * A bounded, explainable candidate set for an update request.
 *
 * ⚠️ IT NEVER REPLACES THE PLAN. The planner still decides what to write and the
 * scope guard still validates it; these paths are focus, not authorization. When
 * a prompt matches nothing, the answer is "broaden", not "guess one file".
 */
export function selectIncrementalCandidates(
  input: IncrementalCandidateInput,
): IncrementalCandidates {
  const limit = Math.max(1, Math.min(24, input.limit ?? 10));
  const files = input.files.filter((file) => !file.path.startsWith(".mavly/"));
  if (files.length === 0) return { paths: [], broadened: false };

  const tokens = promptTokens(input.prompt);
  const paths = new Set(files.map((file) => file.path));
  const scores = new Map<string, number>();
  for (const file of files) {
    const lower = file.path.toLowerCase();
    const base = lower.slice(lower.lastIndexOf("/") + 1);
    let score = 0;
    for (const token of tokens) {
      if (base.includes(token)) score += 20;
      else if (lower.includes(token)) score += 12;
    }
    if (score > 0) scores.set(file.path, score);
  }

  const matched = [...scores.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, Math.floor(limit / 2)))
    .map(([path]) => path);

  const seeds = matched.length > 0 ? matched : files.map((file) => file.path);
  const closure = dependencyClosure({
    files,
    seeds: matched.length > 0 ? matched : [],
    maxDepth: 1,
    limit,
  });

  const selection = new Set<string>();
  for (const path of [...matched, ...closure]) {
    if (selection.size >= limit) break;
    if (paths.has(path)) selection.add(path);
  }

  /**
   * Safety net: an empty or near-empty selection becomes the stable contract set
   * plus the highest-value source files, so an ambiguous request is broadened
   * rather than silently narrowed to nothing.
   */
  let broadened = matched.length === 0;
  if (selection.size < 3) {
    broadened = true;
    for (const path of [...seeds].sort((a, b) => priority(a) - priority(b) || a.localeCompare(b))) {
      if (selection.size >= limit) break;
      selection.add(path);
    }
  }

  return {
    paths: [...selection].sort((a, b) => a.localeCompare(b)),
    broadened,
  };
}

export interface ProjectSummary {
  /** SHA-256 over the paths and contents the summary was derived from. */
  sourceHash: string;
  /** Compact, deterministic, content-free description of the project contract. */
  summary: string;
}

/**
 * A stable project summary, keyed by a source hash.
 *
 * It states the framework, the entry points, the declared dependencies and the API
 * routes — never file bodies, never a prompt and never project memory. A caller
 * reuses it while `sourceHash` is unchanged; any source edit changes it.
 */
export function summarizeProject(files: readonly AgentFile[]): ProjectSummary {
  const hash = createHash("sha256");
  const sorted = [...files].sort((a, b) => a.path.localeCompare(b.path));
  for (const file of sorted) {
    hash.update(file.path, "utf8");
    hash.update("\u0000", "utf8");
    hash.update(file.content, "utf8");
    hash.update("\u0001", "utf8");
  }

  const paths = sorted.map((file) => file.path);
  const pathSet = new Set(paths);
  const packageFile = sorted.find((file) => file.path === "package.json");
  const dependencies = (() => {
    if (!packageFile) return [];
    try {
      const parsed: unknown = JSON.parse(packageFile.content);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
      const record = parsed as Record<string, unknown>;
      const merged = new Set<string>();
      for (const key of ["dependencies", "devDependencies"] as const) {
        const value = record[key];
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        for (const name of Object.keys(value as Record<string, unknown>)) {
          if (/^[A-Za-z0-9@/._-]{1,120}$/.test(name)) merged.add(name);
        }
      }
      return [...merged].sort();
    } catch {
      return [];
    }
  })();

  const entryPoints = [
    "app/layout.tsx",
    "app/page.tsx",
    "app/globals.css",
    "index.html",
    "public/index.html",
    "preview.html",
  ].filter((path) => pathSet.has(path));

  const routes = paths
    .filter((path) => path.startsWith("app/api/") && path.endsWith("/route.ts"))
    .map((path) => `/api/${path.slice("app/api/".length, -"/route.ts".length)}`)
    .sort()
    .slice(0, 12);

  const framework =
    dependencies.includes("next") || pathSet.has("app/layout.tsx")
      ? "Next.js App Router"
      : dependencies.includes("expo")
        ? "Expo"
        : dependencies.includes("react")
          ? "React"
          : "unclassified";

  const lines = [
    "Project contract summary (derived from the current source for this run):",
    `- Framework: ${framework}`,
    `- Files: ${paths.length}`,
    entryPoints.length > 0 ? `- Entry points: ${entryPoints.join(", ")}` : "- Entry points: none detected",
    routes.length > 0 ? `- API routes: ${routes.join(", ")}` : "- API routes: none detected",
    dependencies.length > 0
      ? `- Dependencies: ${dependencies.slice(0, 40).join(", ")}${dependencies.length > 40 ? ", +more" : ""}`
      : "- Dependencies: none declared",
  ];

  return { sourceHash: hash.digest("hex"), summary: lines.join("\n") };
}
