/**
 * ═══ SEMANTIC STYLESHEET DECOMPOSITION ═══════════════════════════════════════
 *
 * One oversized stylesheet used to decide whether an entire website could
 * finish. `app/globals.css` exceeded the output ceiling, the recovery path
 * asked the model for the SAME file again on a smaller retry, that truncation
 * repeated, and the run failed with completed batches and no usable site.
 *
 * Re-asking never works: the file is larger than one response. The fix is to
 * change WHAT is requested, not how it is requested. A stylesheet above the
 * policy threshold is split, at the manifest level, into ordered semantic
 * modules, and the original path becomes a small server-authored entry point
 * that imports them in a fixed order:
 *
 *   app/globals.css        (Mavly-authored: @import lines only)
 *   app/styles/tokens.css      custom properties / design tokens
 *   app/styles/base.css        reset, typography, element defaults
 *   app/styles/layout.css      page shell, section grid, spacing
 *   app/styles/components.css  buttons, cards, nav, footer, forms
 *   app/styles/responsive.css  media queries and container behaviour
 *   app/styles/motion.css      transitions, keyframes, reduced-motion
 *
 * Why this shape:
 *   · `app/globals.css` stays COMPACT, so no required file is ever oversized.
 *   · The import order is deterministic and server-owned, so reset/token order
 *     cannot depend on which batch happened to finish first.
 *   · The entry point keeps its path, so the generated `app/layout.tsx` import
 *     is unchanged and no other file needs rewriting.
 *   · Every module is small enough to fit one response with margin.
 *
 * This module is pure. It never calls a provider and never writes a file; the
 * caller persists the returned entry point and requests the modules through the
 * existing durable batch pipeline and checkpoint contract.
 */

export const CSS_DECOMPOSE_THRESHOLD_BYTES = 20_000;
/** Below this a module is not worth its own request. */
export const CSS_MIN_MODULE_BYTES = 1_500;
export const CSS_MODULE_DIRECTORY_NAME = "styles";

export interface CssModuleSpec {
  /** File name inside the module directory. */
  fileName: string;
  /** One-line ownership rule included in the batch prompt. */
  role: string;
  /** What the model must put here — and what it must leave to another module. */
  guidance: string;
}

/**
 * Fixed order. It mirrors how CSS cascades must resolve: tokens before anything
 * that reads them, base before components, responsive last among layout rules,
 * motion after everything it animates.
 */
export const CSS_MODULE_ORDER: readonly CssModuleSpec[] = [
  {
    fileName: "tokens.css",
    role: "design tokens",
    guidance:
      "Only custom properties (`:root { --… }`): colours, typography scale, spacing, radii, shadows, container width. No selectors other than the token block, no resets, no component rules.",
  },
  {
    fileName: "base.css",
    role: "reset and element defaults",
    guidance:
      "One modern reset and elemental defaults only: box-sizing, margin reset, body/heading/paragraph/list/anchor/form typography and colour inheritance from tokens. Exactly ONE reset — never repeat a reset in another module.",
  },
  {
    fileName: "layout.css",
    role: "page shell and section layout",
    guidance:
      "Page shell, container, section rhythm, grid/flex primitives and header/footer placement. Use the token custom properties; do not redeclare them and do not add media queries (those belong in responsive.css).",
  },
  {
    fileName: "components.css",
    role: "reusable component styling",
    guidance:
      "Buttons, cards, navigation, forms, badges, testimonials and pricing blocks. Class names must be unique to this module; never restyle an element selector already covered by base.css.",
  },
  {
    fileName: "responsive.css",
    role: "responsive rules",
    guidance:
      "All `@media` and container queries, ordered mobile-first, adjusting what layout.css and components.css define. Do not redefine base styles or tokens here.",
  },
  {
    fileName: "motion.css",
    role: "motion and accessibility preferences",
    guidance:
      "Transitions, keyframes, hover/focus motion and an explicit `@media (prefers-reduced-motion: reduce)` block that disables non-essential animation.",
  },
];

export interface CssDecompositionInput {
  /** The oversized stylesheet path, relative to the project root. */
  path: string;
  /** The planner's estimated complete size for that file. */
  estimatedBytes: number;
  /** Source paths that already exist in the project. */
  existingPaths?: readonly string[];
  /** Overrides the policy threshold (tests and future tuning). */
  thresholdBytes?: number;
  /**
   * The stylesheet's CURRENT content, when the project already has one.
   *
   * ⚠️ ITS PREAMBLE MUST SURVIVE THE SPLIT. Mavly's website starter styles a
   * project with Tailwind v4, whose entire framework arrives through
   * `@import "tailwindcss";` at the top of `app/globals.css`, plus the managed
   * `::selection` block that project rule 9 requires. A server-authored entry
   * point that dropped them would replace a truncated page with an unstyled one —
   * a worse outcome than the failure it was fixing.
   */
  existingStylesheet?: string;
}

export interface CssDecompositionModule {
  path: string;
  estimatedBytes: number;
  role: string;
  guidance: string;
}

export interface CssDecompositionPlan {
  /** Server-authored entry point that replaces the oversized stylesheet. */
  aggregator: { path: string; content: string; estimatedBytes: number };
  modules: CssDecompositionModule[];
  imports: string[];
  reason: string;
}

/** A stylesheet can be decomposed; a component or program file cannot. */
export function isStylesheetPath(path: string): boolean {
  return /\.css$/i.test(path) && !/\.module\.css$/i.test(path);
}

function directoryOf(path: string): string {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "" : path.slice(0, index);
}

function joinPath(...parts: string[]): string {
  return parts.filter(Boolean).join("/");
}

/** The module directory for one stylesheet: sibling `styles/` of its own file. */
export function cssModuleDirectoryFor(path: string): string {
  const directory = directoryOf(path);
  return joinPath(directory, CSS_MODULE_DIRECTORY_NAME);
}

export function cssModulePathsFor(path: string): string[] {
  const directory = cssModuleDirectoryFor(path);
  return CSS_MODULE_ORDER.map((spec) => joinPath(directory, spec.fileName));
}

export function isCssModulePath(path: string): boolean {
  return (
    isStylesheetPath(path) &&
    CSS_MODULE_ORDER.some((spec) => path.endsWith(`/${CSS_MODULE_DIRECTORY_NAME}/${spec.fileName}`))
  );
}

/** A stylesheet directive that establishes the framework, not local content. */
const FRAMEWORK_DIRECTIVE = /^\s*@(?:import|tailwind|config|plugin|source)\b/;
/** Mavly-managed rule blocks that a split must not silently drop. */
const MANAGED_BLOCK_MARKERS = ["/* mavly:selection */"];

export interface CssEntryPointPreamble {
  /** `@import "tailwindcss";`, `@tailwind`, `@config`, `@plugin`, `@source`. */
  directives: string[];
  /** Marker-identified rule blocks that belong to the project, not the design. */
  managedBlocks: string[];
}

/**
 * Keep the stylesheet's framework directives, in their original order.
 *
 * Local `@import "./styles/…"` lines are dropped so the entry point cannot
 * import a module twice or import itself on a re-run.
 */
export function frameworkDirectivesOf(content: string): string[] {
  const seen = new Set<string>();
  const directives: string[] = [];
  for (const raw of content.split("\n")) {
    const line = raw.trim();
    if (!line || !FRAMEWORK_DIRECTIVE.test(line)) continue;
    if (/styles\//.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    directives.push(line);
  }
  return directives;
}

/** Read one balanced CSS rule starting at `start`; returns its lines and the next index. */
function readRule(lines: readonly string[], start: number): { text: string[]; next: number } {
  const text: string[] = [];
  let depth = 0;
  let cursor = start;
  for (; cursor < lines.length; cursor += 1) {
    const line = lines[cursor];
    text.push(line.trimEnd());
    depth += (line.match(/\{/g) ?? []).length - (line.match(/\}/g) ?? []).length;
    if (depth <= 0 && line.includes("}")) {
      cursor += 1;
      break;
    }
  }
  return { text, next: cursor };
}

/**
 * Keep marker-identified rule blocks verbatim.
 *
 * A block runs from its marker comment through the balanced pseudo-element rules
 * that follow it, so a split cannot drop `::selection` / `::-moz-selection`.
 * Only marker-identified blocks are kept — ordinary design rules belong in the
 * modules, and copying them here would duplicate the stylesheet the split
 * exists to break up.
 */
export function managedStyleBlocksOf(content: string): string[] {
  const lines = content.split("\n");
  const blocks: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (!MANAGED_BLOCK_MARKERS.includes(lines[index].trim())) continue;
    const collected: string[] = [lines[index].trimEnd()];
    let cursor = index + 1;
    let pendingBlanks: string[] = [];
    while (cursor < lines.length) {
      const line = lines[cursor];
      if (!line.trim()) {
        pendingBlanks.push("");
        cursor += 1;
        continue;
      }
      /**
       * A managed block is followed by its own pseudo-element rules only
       * (`::selection`, `::-moz-selection`). Anything else is ordinary design CSS
       * that belongs in a module, not a second copy in the entry point.
       */
      if (!line.trim().startsWith("::")) break;
      const rule = readRule(lines, cursor);
      collected.push(...pendingBlanks, ...rule.text);
      pendingBlanks = [];
      cursor = rule.next;
    }
    index = Math.max(index, cursor - 1);
    const text = collected.join("\n").trimEnd();
    if (text.includes("{")) blocks.push(text);
  }
  return blocks;
}

export function entryPointPreambleOf(existingStylesheet: string | null | undefined): CssEntryPointPreamble {
  if (!existingStylesheet) return { directives: [], managedBlocks: [] };
  return {
    directives: frameworkDirectivesOf(existingStylesheet),
    managedBlocks: managedStyleBlocksOf(existingStylesheet),
  };
}

/**
 * Deterministic entry point. Import order is fixed here, in server code, so the
 * cascade never depends on batch completion order or on model wording.
 */
export function renderCssAggregator(
  preamble: CssEntryPointPreamble = { directives: [], managedBlocks: [] },
): string {
  /** Modules are always siblings under this file's own `styles/` directory. */
  const imports = CSS_MODULE_ORDER.map(
    (spec) => `@import "./${CSS_MODULE_DIRECTORY_NAME}/${spec.fileName}";`,
  );
  return [
    "/*",
    " * Mavly-owned stylesheet entry point.",
    " *",
    " * The design system is split into ordered modules so a single oversized",
    " * response can never truncate the project's styles. Keep this file to these",
    " * imports: change the owning module instead of appending rules here.",
    " */",
    ...preamble.directives,
    ...imports,
    ...(preamble.managedBlocks.length > 0 ? ["", ...preamble.managedBlocks] : []),
    "",
  ].join("\n");
}

/**
 * Decide whether one planned stylesheet must be split, and produce the exact
 * replacement plan. Returns `null` when the file is fine as it is.
 */
export function planCssDecomposition(
  input: CssDecompositionInput,
): CssDecompositionPlan | null {
  const path = input.path;
  if (!isStylesheetPath(path)) return null;

  const threshold = Math.max(1, Math.floor(input.thresholdBytes ?? CSS_DECOMPOSE_THRESHOLD_BYTES));
  if (input.estimatedBytes < threshold) return null;

  const existing = new Set(input.existingPaths ?? []);
  const moduleDirectory = cssModuleDirectoryFor(path);

  /**
   * ⚠️ AN ALREADY-MODULAR PROJECT IS NOT RE-SPLIT. Splitting again would write a
   * second set of modules and leave the existing, already-edited ones orphaned,
   * so a later "change the accent colour" edit would silently do nothing. When
   * the module family is already present, leave the project's structure alone.
   */
  for (const candidate of cssModulePathsFor(path)) {
    if (existing.has(candidate)) return null;
  }
  if ([...existing].some((candidate) => candidate.startsWith(`${moduleDirectory}/`))) {
    return null;
  }

  const total = Math.max(threshold, Math.floor(input.estimatedBytes));
  const perModule = Math.max(
    CSS_MIN_MODULE_BYTES,
    Math.min(
      // Never hand one module more than a comfortable single-response size.
      8_000,
      Math.ceil(total / CSS_MODULE_ORDER.length),
    ),
  );

  const modules = CSS_MODULE_ORDER.map((spec) => ({
    path: joinPath(moduleDirectory, spec.fileName),
    estimatedBytes: perModule,
    role: spec.role,
    guidance: spec.guidance,
  }));

  return {
    aggregator: {
      path,
      content: renderCssAggregator(entryPointPreambleOf(input.existingStylesheet)),
      // Server-authored; it is never requested from the provider.
      estimatedBytes: 0,
    },
    modules,
    imports: modules.map((module) => module.path),
    reason: `${path} is planned at about ${total} bytes, above the ${threshold}-byte single-response stylesheet limit.`,
  };
}

/**
 * Prompt block for a batch that is writing style modules.
 *
 * It states ownership per path so the split is semantic rather than arbitrary
 * line slicing, and it forbids the two defects a split invites: a repeated reset
 * and a token redeclaration in the wrong module.
 */
export function cssModuleGuidanceFor(paths: readonly string[]): string {
  const relevant = paths.filter(isCssModulePath);
  if (relevant.length === 0) return "";
  const lines = [
    "The stylesheet is split into ordered modules. Write ONLY the requested module(s); the entry point already imports them in this order:",
    CSS_MODULE_ORDER.map((spec) => `- ${spec.fileName}: ${spec.role}`).join("\n"),
    "Module ownership rules:",
    ...relevant.map((path) => {
      const spec = CSS_MODULE_ORDER.find((candidate) => path.endsWith(`/${candidate.fileName}`));
      return `- ${path}: ${spec?.guidance ?? "keep this module focused on its own concern."}`;
    }),
    "Never repeat a reset, never redeclare a token that another module owns, never use `@import` inside a module, and never emit rules for a file that was not requested.",
  ];
  return lines.join("\n");
}
