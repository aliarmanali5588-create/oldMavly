/**
 * ═══ FILE DEPENDENCY INTELLIGENCE — WHO DEPENDS ON WHOM ══════════════════════
 *
 * Answers three questions the Planner and both Coders need:
 *
 *   1. If I change this file, what else is affected?
 *   2. What does this file rely on?
 *   3. Which files are entry points nothing imports?
 *
 * ═══⚠️ THIS IS STATIC PARSING, AND IT SAYS SO ════════════════════════════════
 *
 * A regex-based import scan cannot resolve a dynamic import, a re-export chain, a
 * path alias it was not told about, or a module reached through a barrel file. It
 * therefore records a CONFIDENCE per edge and never presents a partial graph as a
 * complete one. The brief is explicit: "Preserve uncertainty when dependency
 * discovery is incomplete." A graph that silently omits half the edges is worse
 * than one that admits it.
 *
 * ═══⚠️ NO MODEL CALL, NO FULL-REPO ANALYSIS ══════════════════════════════════
 *
 * Import statements are a solved parsing problem. Spending a paid model call to
 * rediscover `import x from "./y"` would be the exact cost failure the brief
 * warns about. Everything here is deterministic string work.
 *
 * Pure: no I/O, no network, no model.
 */

import type { ProjectInventory } from "./project-inventory";

export const DEPENDENCY_GRAPH_VERSION = 1 as const;

/** How an edge was discovered. Provenance for every relationship. */
export const DISCOVERY_METHODS = [
  "static_import",   // a literal `import ... from "..."` / `require("...")`
  "re_export",       // `export ... from "..."` / `export * from "..."`
  "dynamic_import",  // `import("...")` — resolvable only when the argument is a literal
  "convention",      // inferred from framework routing, not from source text
] as const;
export type DiscoveryMethod = (typeof DISCOVERY_METHODS)[number];

/**
 * ⚠️ CONFIDENCE IS ABOUT RESOLUTION, NOT ABOUT IMPORTANCE. A literal relative
 * import that resolves to a real file is `high`. A bare package specifier is
 * `external` — it is a real dependency, but it is not a file in this project, so
 * it must never be counted as one.
 */
export const EDGE_CONFIDENCE = ["high", "medium", "low", "external"] as const;
export type EdgeConfidence = (typeof EDGE_CONFIDENCE)[number];

export interface DependencyEdge {
  from: string;
  /** The resolved in-project path, or the bare specifier for an external edge. */
  to: string;
  method: DiscoveryMethod;
  confidence: EdgeConfidence;
  /** The specifier exactly as written, so a reader can re-check the resolution. */
  specifier: string;
}

export interface DependencyGraph {
  schemaVersion: typeof DEPENDENCY_GRAPH_VERSION;
  projectId: string;
  /** The inventory version this graph was derived from. */
  inventoryVersion: string;
  edges: DependencyEdge[];
  /** Reverse index: path → files that import it. */
  dependents: Record<string, string[]>;
  /** Paths nothing in the project imports. Entry points, usually. */
  roots: string[];
  /** Paths whose imports could not be fully resolved. */
  incomplete: string[];
  notes: string[];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * SPECIFIER EXTRACTION
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ THESE PATTERNS ARE DELIBERATELY NARROW. A greedy `from "..."` match would
 * also catch a string inside a comment or a template literal and invent an edge
 * that does not exist. Each pattern requires the actual keyword, and the import
 * patterns are anchored to a line start (allowing leading whitespace) so a
 * mention inside a string literal is not mistaken for a statement.
 */
const IMPORT_PATTERNS: readonly { pattern: RegExp; method: DiscoveryMethod }[] = [
  // import x from "y" | import { a } from "y" | import type { T } from "y"
  { pattern: /^[ \t]*import\s+(?:type\s+)?[^;'"]*?\bfrom\s*["']([^"']+)["']/gm, method: "static_import" },
  // import "y"  (side-effect import)
  { pattern: /^[ \t]*import\s*["']([^"']+)["']/gm, method: "static_import" },
  // export { a } from "y" | export * from "y"
  { pattern: /^[ \t]*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s*from\s*["']([^"']+)["']/gm, method: "re_export" },
  // require("y")
  { pattern: /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g, method: "static_import" },
  // import("y") — only a literal argument is resolvable
  { pattern: /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, method: "dynamic_import" },
];

interface RawSpecifier {
  specifier: string;
  method: DiscoveryMethod;
}

export function extractSpecifiers(content: string): RawSpecifier[] {
  const found: RawSpecifier[] = [];
  const seen = new Set<string>();

  for (const { pattern, method } of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      const specifier = match[1];
      if (!specifier || specifier.length > 400) continue;
      const key = `${method}\u0000${specifier}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ specifier, method });
    }
  }

  return found;
}

/**
 * A non-literal dynamic import cannot be resolved statically.
 *
 * ⚠️ THIS IS WHY `incomplete` EXISTS. `import(someVariable)` means the file has a
 * dependency the graph does not know about. Recording the file as incomplete is
 * the honest answer; silently ignoring it would let an agent believe it had seen
 * every consumer of a module.
 */
export function hasUnresolvableDynamicImport(content: string): boolean {
  const pattern = /\bimport\s*\(\s*(?!["'])/g;
  return pattern.test(content);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * RESOLUTION
 * ═══════════════════════════════════════════════════════════════════════════ */

const RESOLVE_SUFFIXES = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  // ⚠️ STYLESHEETS ARE REAL IMPORTS. `app/layout.tsx` imports `./globals.css`;
  // without these suffixes that edge looked unresolvable and the file looked
  // missing even though it was present.
  ".css",
  ".scss",
  "/index.ts",
  "/index.tsx",
  "/index.js",
  "/index.jsx",
];

function normalizePath(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return out.join("/");
}

function directoryOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index === -1 ? "" : path.slice(0, index);
}

/**
 * Resolve a relative specifier against the importing file.
 *
 * ⚠️ IT TRIES THE EXTENSIONLESS FORM FIRST AND THEN THE SUFFIX LIST, because
 * TypeScript's own resolution order does the same and a project written for it
 * will have imports like `./foo` pointing at `./foo.ts`.
 */
function resolveRelative(fromPath: string, specifier: string, known: Set<string>): string | null {
  const base = normalizePath(`${directoryOf(fromPath)}/${specifier}`);
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    if (known.has(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve a project-internal alias such as `@/lib/foo`.
 *
 * ⚠️ ONLY `@/` IS ASSUMED, AND ONLY AS A `src/` PREFIX. That is the convention
 * this codebase uses. A project with a different alias will produce `low`
 * confidence edges instead of confident wrong ones, which is the correct failure.
 */
function resolveAlias(specifier: string, known: Set<string>): string | null {
  if (!specifier.startsWith("@/")) return null;
  const tail = specifier.slice(2);
  for (const prefix of ["src/", ""]) {
    const base = normalizePath(`${prefix}${tail}`);
    for (const suffix of RESOLVE_SUFFIXES) {
      const candidate = `${base}${suffix}`;
      if (known.has(candidate)) return candidate;
    }
  }
  return null;
}

/** True when the specifier names a package rather than a project path. */
export function isExternalSpecifier(specifier: string): boolean {
  if (specifier.startsWith(".") || specifier.startsWith("/")) return false;
  if (specifier.startsWith("@/")) return false;
  return true;
}

/**
 * Resolve one specifier to a project path, or null when it cannot be resolved.
 *
 * Exported so the completion-time import gate uses the SAME resolution rules as
 * the dependency graph. A second resolver would drift, and a gate that disagrees
 * with the graph is worse than no gate.
 */
export function resolveSpecifier(
  fromPath: string,
  specifier: string,
  known: ReadonlySet<string>,
): string | null {
  return specifier.startsWith("@/")
    ? resolveAlias(specifier, known as Set<string>)
    : resolveRelative(fromPath, specifier, known as Set<string>);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * GRAPH CONSTRUCTION
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface DependencyGraphInput {
  inventory: ProjectInventory;
  /** Content for the files to parse. Missing entries are recorded as incomplete. */
  files: readonly { path: string; content: string }[];
}

export function buildDependencyGraph(input: DependencyGraphInput): DependencyGraph {
  const notes: string[] = [];
  const known = new Set(input.inventory.files.map((file) => file.path));
  const contentByPath = new Map<string, string>();
  for (const file of input.files) {
    contentByPath.set(file.path.replace(/\\/g, "/").replace(/^\.\//, ""), file.content);
  }

  const edges: DependencyEdge[] = [];
  const incomplete: string[] = [];
  const edgeKeys = new Set<string>();

  const addEdge = (edge: DependencyEdge): void => {
    const key = `${edge.from}\u0000${edge.to}\u0000${edge.method}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push(edge);
  };

  for (const file of input.inventory.files) {
    const content = contentByPath.get(file.path);
    if (content === undefined) {
      /**
       * ⚠️ A FILE IN THE INVENTORY WITH NO CONTENT IS NOT A FILE WITH NO IMPORTS.
       * Recording it as incomplete keeps the graph honest about what it skipped.
       */
      incomplete.push(file.path);
      continue;
    }

    if (hasUnresolvableDynamicImport(content)) incomplete.push(file.path);

    for (const { specifier, method } of extractSpecifiers(content)) {
      if (isExternalSpecifier(specifier)) {
        addEdge({ from: file.path, to: specifier, method, confidence: "external", specifier });
        continue;
      }

      const resolved =
        specifier.startsWith("@/")
          ? resolveAlias(specifier, known)
          : resolveRelative(file.path, specifier, known);

      if (resolved) {
        /**
         * ⚠️ A DYNAMIC IMPORT IS `medium` EVEN WHEN IT RESOLVES. The literal
         * resolved, but the module is loaded conditionally, so a change to it does
         * not always affect this file at load time.
         */
        addEdge({
          from: file.path,
          to: resolved,
          method,
          confidence: method === "dynamic_import" ? "medium" : "high",
          specifier,
        });
      } else {
        /**
         * ⚠️ AN UNRESOLVED INTERNAL SPECIFIER IS `low`, NOT `external`. It points
         * at something inside the project that could not be found — a deleted
         * file, a different alias, or a path outside the inventory. Calling it
         * external would hide a real broken reference.
         */
        addEdge({ from: file.path, to: specifier, method, confidence: "low", specifier });
        if (!incomplete.includes(file.path)) incomplete.push(file.path);
      }
    }
  }

  const dependents: Record<string, string[]> = {};
  for (const edge of edges) {
    if (edge.confidence === "external") continue;
    const list = dependents[edge.to] ?? [];
    if (!list.includes(edge.from)) list.push(edge.from);
    dependents[edge.to] = list;
  }
  for (const key of Object.keys(dependents)) dependents[key]!.sort();

  const imported = new Set(Object.keys(dependents));
  const roots = input.inventory.files
    .map((file) => file.path)
    .filter((path) => !imported.has(path))
    .sort();

  if (incomplete.length > 0) notes.push(`incomplete_files=${incomplete.length}`);
  const lowConfidence = edges.filter((edge) => edge.confidence === "low").length;
  if (lowConfidence > 0) notes.push(`unresolved_specifiers=${lowConfidence}`);

  return {
    schemaVersion: DEPENDENCY_GRAPH_VERSION,
    projectId: input.inventory.projectId,
    inventoryVersion: input.inventory.inventoryVersion,
    edges,
    dependents,
    roots,
    incomplete: [...new Set(incomplete)].sort(),
    notes,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * QUERIES
 * ═══════════════════════════════════════════════════════════════════════════ */

/** What this file imports. */
export function dependenciesOf(graph: DependencyGraph, path: string): DependencyEdge[] {
  const normalized = normalizePath(path);
  return graph.edges.filter((edge) => edge.from === normalized);
}

/** What imports this file. */
export function dependentsOf(graph: DependencyGraph, path: string): string[] {
  return graph.dependents[normalizePath(path)] ?? [];
}

/**
 * The transitive blast radius of changing a file.
 *
 * ⚠️ BOUNDED, AND THE BOUND IS REPORTED. An unbounded walk on a large project can
 * reach every file, which would tell an agent nothing and cost a lot to render.
 * `truncated` says the answer is partial, so the caller can widen the budget
 * instead of believing it saw everything.
 */
export function affectedBy(
  graph: DependencyGraph,
  paths: readonly string[],
  maxDepth = 3,
  maxFiles = 60,
): { affected: string[]; truncated: boolean; depthReached: number } {
  const seen = new Set<string>();
  let frontier = paths.map(normalizePath);
  for (const path of frontier) seen.add(path);

  let depthReached = 0;
  let truncated = false;

  for (let depth = 0; depth < Math.max(1, maxDepth); depth += 1) {
    const next: string[] = [];
    for (const path of frontier) {
      for (const dependent of dependentsOf(graph, path)) {
        if (seen.has(dependent)) continue;
        seen.add(dependent);
        next.push(dependent);
        if (seen.size > maxFiles) {
          truncated = true;
          break;
        }
      }
      if (truncated) break;
    }
    if (truncated || next.length === 0) break;
    depthReached = depth + 1;
    frontier = next;
  }

  const affected = [...seen].filter((path) => !paths.map(normalizePath).includes(path)).sort();
  return { affected: affected.slice(0, maxFiles), truncated, depthReached };
}

/**
 * Files whose dependency information is incomplete.
 *
 * ⚠️ A CALLER THAT IGNORES THIS WILL OVERSTATE ITS CONFIDENCE. If a changed file
 * is in this list, `affectedBy` may have missed consumers, and the honest report
 * is "affected set may be incomplete" rather than a clean list.
 */
export function isDependencyIncomplete(graph: DependencyGraph, path: string): boolean {
  return graph.incomplete.includes(normalizePath(path));
}

/** Whether a path is imported by anything at all. */
export function isRoot(graph: DependencyGraph, path: string): boolean {
  return graph.roots.includes(normalizePath(path));
}

/**
 * Cycles in the graph, for the Architect.
 *
 * ⚠️ A CYCLE IS NOT ALWAYS A BUG in a UI codebase (two components can reference
 * each other through a barrel), so this reports the cycle rather than judging it.
 */
export function findCycles(graph: DependencyGraph, maxCycles = 5): string[][] {
  const adjacency = new Map<string, string[]>();
  for (const edge of graph.edges) {
    if (edge.confidence === "external") continue;
    const list = adjacency.get(edge.from) ?? [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }

  const cycles: string[][] = [];
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];

  const visit = (node: string): void => {
    if (cycles.length >= maxCycles) return;
    const current = state.get(node);
    if (current === "done") return;
    if (current === "visiting") {
      const start = stack.indexOf(node);
      if (start !== -1) cycles.push([...stack.slice(start), node]);
      return;
    }
    state.set(node, "visiting");
    stack.push(node);
    for (const next of adjacency.get(node) ?? []) visit(next);
    stack.pop();
    state.set(node, "done");
  };

  for (const node of adjacency.keys()) {
    if (cycles.length >= maxCycles) break;
    visit(node);
  }

  return cycles;
}
