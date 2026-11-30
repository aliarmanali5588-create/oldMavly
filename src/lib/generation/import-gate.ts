/**
 * ═══ IMPORT RESOLUTION GATE ══════════════════════════════════════════════════
 *
 * A run used to be able to finish as `done` while a generated file imported a
 * module that does not exist. The completion gate checked that planned paths were
 * present, non-starter and checkpointed — none of which notices
 * `import { Button } from "./components/Button"` pointing at a file the model
 * never wrote. The project then fails at build time, after the user has paid for
 * the generation.
 *
 * This gate answers one question per generated file: does every project-internal
 * specifier it imports resolve to a file that exists in the project? It runs at
 * completion, on the same freshly-read contents the completion gate uses.
 *
 * ═══⚠️ WHAT IT DELIBERATELY DOES NOT DO ═════════════════════════════════════
 *
 * - It does not resolve bare package specifiers. `next`, `react` and `zod` are
 *   dependencies, not files; checking them would require reading a lockfile and
 *   would report every legitimate package import as broken.
 * - It does not treat an unresolvable DYNAMIC import as a failure. `import(path)`
 *   with a computed argument is unresolvable by construction.
 * - It does not fail on a file whose imports it could not fully parse. A static
 *   scan is a heuristic; the gate reports what it can prove and stays silent
 *   about what it cannot, rather than blocking a valid run.
 *
 * Pure: no I/O, no network, no model.
 */

import {
  extractSpecifiers,
  isExternalSpecifier,
  resolveSpecifier,
} from "@/lib/intelligence/dependency-graph";

export const IMPORT_GATE_VERSION = 1 as const;

export interface ImportGateFile {
  path: string;
  content: string;
}

export interface BrokenImport {
  /** The file containing the import. */
  from: string;
  /** The specifier exactly as written. */
  specifier: string;
  /** How it was written, so a reader can judge the resolution. */
  method: string;
}

export interface ImportGateResult {
  ok: boolean;
  /** Internal specifiers that point at nothing. Empty when `ok`. */
  broken: BrokenImport[];
  /** A human-readable reason, or null when `ok`. */
  reason: string | null;
}

/** Files whose imports are worth checking. A stylesheet or JSON has none. */
const CHECKED_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"];

function isChecked(path: string): boolean {
  return CHECKED_EXTENSIONS.some((extension) => path.endsWith(extension));
}

/**
 * ⚠️ ONLY PATHS THAT EXIST IN THE PROJECT ARE CONSIDERED. A specifier that
 * resolves to a file outside the current inventory is broken for the purposes of
 * this gate: the generated project will not contain it either.
 */
export function checkImports(files: readonly ImportGateFile[]): ImportGateResult {
  const known = new Set(files.map((file) => file.path));
  const broken: BrokenImport[] = [];

  for (const file of files) {
    if (!isChecked(file.path)) continue;
    for (const { specifier, method } of extractSpecifiers(file.content)) {
      /**
       * A dynamic import with a non-literal argument never reaches here: the
       * extractor only returns literal arguments. Anything it did return is a
       * real, static reference.
       */
      if (isExternalSpecifier(specifier)) continue;
      /**
       * ⚠️ A CSS IMPORT IS A REAL EDGE. `app/layout.tsx` imports `./globals.css`;
       * skipping it would let a layout reference a stylesheet the model never
       * wrote, which renders the whole project unstyled.
       */
      if (resolveSpecifier(file.path, specifier, known)) continue;
      broken.push({ from: file.path, specifier, method });
    }
  }

  if (broken.length === 0) return { ok: true, broken: [], reason: null };

  const listed = broken
    .slice(0, 8)
    .map((entry) => `${entry.from} imports "${entry.specifier}"`)
    .join("; ");
  const more = broken.length > 8 ? ` and ${broken.length - 8} more` : "";
  return {
    ok: false,
    broken,
    reason: `Generated files import modules that do not exist: ${listed}${more}.`,
  };
}
