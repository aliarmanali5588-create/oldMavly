/**
 * ═══ ENGINE FRAMEWORK RESOLUTION — PURE, CONSERVATIVE ════════════════════════
 *
 * The engine can only build and verify the frameworks it implements. Mavly must
 * therefore decide the framework from the SAVED PROJECT, never from the prompt
 * and never from a guess, so an unsupported project is refused truthfully
 * instead of being handed to a build it cannot complete.
 *
 * The engine currently supports exactly two source profiles:
 *   · `next-app-router` — Next.js App Router (the platform's own starter);
 *   · `react-vite`      — a Vite + React app with an `index.html` entry.
 *
 * Expo, plain static HTML and anything ambiguous return `null`, which makes the
 * run ineligible and keeps it on the platform pipeline. There is no default
 * allow: a project with no recognizable framework is never routed.
 */

import type { EngineFramework } from "./contract";

export interface FrameworkSourceFile {
  path: string;
  content: string;
}

function readDependencies(packageJson: string | undefined): Record<string, string> {
  if (!packageJson) return {};
  try {
    const parsed = JSON.parse(packageJson) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    return { ...(parsed.devDependencies ?? {}), ...(parsed.dependencies ?? {}) };
  } catch {
    return {};
  }
}

/**
 * Map the persisted project to one engine framework.
 *
 * A brand-new project whose starter has not been written yet has no manifest;
 * the platform seeds a Next.js App Router starter for that case, so an empty
 * source set resolves to `next-app-router` rather than `null`. Any NON-empty
 * source set must actually prove its framework.
 */
export function resolveEngineFramework(
  files: readonly FrameworkSourceFile[],
): EngineFramework | null {
  const byPath = new Map(files.map((file) => [file.path, file.content]));

  if (byPath.size === 0) return "next-app-router";

  const deps = readDependencies(byPath.get("package.json"));
  const hasNext = typeof deps.next === "string";
  const hasVite = typeof deps.vite === "string";
  const hasReact = typeof deps.react === "string";
  const hasExpo =
    typeof deps.expo === "string" ||
    typeof deps["expo-router"] === "string" ||
    byPath.has("app.json") ||
    byPath.has("app.config.js") ||
    byPath.has("app.config.ts");

  /** Expo is served by its own preview profile, not by the engine. */
  if (hasExpo) return null;

  const hasNextEntry = [...byPath.keys()].some(
    (path) => path === "app/page.tsx" || path === "app/page.jsx" || path === "app/layout.tsx",
  );
  if (hasNext && hasNextEntry && !hasVite) return "next-app-router";

  const hasViteEntry = byPath.has("index.html");
  if (hasVite && hasReact && hasViteEntry && !hasNext) return "react-vite";

  /** A static site (no manifest) is never a Node framework the engine builds. */
  return null;
}
