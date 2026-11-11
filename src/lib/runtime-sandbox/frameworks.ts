/**
 * ═══ RUNTIME FRAMEWORK ADAPTERS — PURE ══════════════════════════════════════
 *
 * Every framework the live preview can execute is described here: the files
 * that prove the project really is that framework, the exact install/dev/build
 * commands, and the files a sync must contain.
 *
 * ⚠️ DETECTION READS SAVED STRUCTURE, NOT A CLAIM. A planner saying "expo" or a
 * dependency in package.json is not enough: the project must also declare a
 * usable config and entry point. Anything ambiguous is reported honestly and
 * the static preview stays available.
 *
 * ⚠️ NO PACKAGE SCRIPT IS EVER EXECUTED. Each adapter names an installed binary
 * (`vite`, `next`, `expo`) and a fixed argument vector. Generated
 * `pre/install/postinstall/prepare` hooks are never run (`--ignore-scripts`).
 *
 * This module imports only `types.ts`, so it is safe for the workspace bundle.
 * The server-only path/byte policy lives in `paths.ts`.
 */

import type { RuntimeFramework, RuntimeUnsupportedReason } from "./types";

export interface FrameworkDetection {
  framework: RuntimeFramework;
  /** The declared entry/config the detector proved. Safe to show. */
  entry: string;
}

export interface FrameworkRejection {
  reason: RuntimeUnsupportedReason;
  detail: string;
}

export const EXPO_CONFIG_FILES = [
  "app.json",
  "app.config.js",
  "app.config.ts",
  "app.config.mjs",
  "app.config.cjs",
] as const;

/** Expo Router is present when the app directory declares a root layout. */
export const EXPO_ROUTER_ENTRY_FILES = [
  "app/_layout.tsx",
  "app/_layout.jsx",
  "app/_layout.js",
  "app/_layout.ts",
] as const;

/** The classic Expo entry, declared at the project root. */
export const EXPO_CLASSIC_ENTRY_FILES = [
  "App.tsx",
  "App.jsx",
  "App.js",
  "App.ts",
  "index.tsx",
  "index.jsx",
  "index.js",
  "index.ts",
] as const;

/** Entry points that make a Next.js dev server runnable. */
export const NEXT_ENTRY_FILES = [
  "app/layout.tsx",
  "app/layout.jsx",
  "app/layout.js",
  "app/layout.ts",
  "app/page.tsx",
  "app/page.jsx",
  "app/page.js",
  "app/page.ts",
  "pages/_app.tsx",
  "pages/_app.jsx",
  "pages/_app.js",
  "pages/index.tsx",
  "pages/index.jsx",
  "pages/index.js",
] as const;

/** Files a materialized project must contain before a server may be started. */
export function requiredSyncFilesFor(framework: RuntimeFramework): string[] {
  switch (framework) {
    case "nextjs":
      return ["package.json"];
    case "expo_web":
      return ["package.json"];
    case "react_vite":
    default:
      return ["package.json", "index.html"];
  }
}

function firstPresent(
  paths: Iterable<string>,
  candidates: readonly string[],
): string | null {
  const set = new Set(paths);
  for (const candidate of candidates) {
    if (set.has(candidate)) return candidate;
  }
  return null;
}

/**
 * Decide whether a manifest that declares Expo is a browser-renderable Expo web
 * project. `null` means "not an Expo project"; a rejection means it is one but
 * cannot be served by this runtime.
 */
export function detectExpoWeb(input: {
  paths: readonly string[];
  dependencies: Record<string, unknown>;
}): FrameworkDetection | FrameworkRejection | null {
  const hasExpo = Boolean(input.dependencies.expo);
  const hasConfig = Boolean(firstPresent(input.paths, EXPO_CONFIG_FILES));
  if (!hasExpo && !hasConfig) return null;

  if (!input.dependencies["react-native-web"]) {
    return {
      reason: "expo_web_unsupported",
      detail:
        "This Expo project does not declare `react-native-web`, so it has no browser target. Add the web dependency (and, when needed, the Expo web setup) yourself — Mavly never adds dependencies to make a project eligible.",
    };
  }

  const config = firstPresent(input.paths, EXPO_CONFIG_FILES);
  if (!config) {
    return {
      reason: "missing_expo_entry",
      detail:
        "This Expo project has no app.json or app.config.* file, so the web runtime cannot resolve its configuration. Add one at the project root.",
    };
  }

  const routerEntry = firstPresent(input.paths, EXPO_ROUTER_ENTRY_FILES);
  const classicEntry = firstPresent(input.paths, EXPO_CLASSIC_ENTRY_FILES);
  if (!routerEntry && !classicEntry) {
    return {
      reason: "missing_expo_entry",
      detail:
        "This Expo project has no entry point. Add app/_layout.tsx for Expo Router, or a root App.tsx / index.js for the classic entry.",
    };
  }

  return { framework: "expo_web", entry: routerEntry ?? classicEntry ?? config };
}

/** The declared Next.js entry, or null when the project has none. */
export function detectNextEntry(paths: readonly string[]): string | null {
  return firstPresent(paths, NEXT_ENTRY_FILES);
}

/**
 * Fixed dev-server commands. The port is validated by `policy.ts`; no browser
 * input, environment variable or package script reaches these arguments.
 */
export function frameworkDevCommand(
  framework: RuntimeFramework,
  port: number,
): { command: string; args: string[] } {
  switch (framework) {
    case "nextjs":
      return {
        command: "./node_modules/.bin/next",
        args: ["dev", "--hostname", "0.0.0.0", "--port", String(port)],
      };
    case "expo_web":
      /**
       * `env CI=1` keeps Expo non-interactive. The Expo CLI is invoked directly;
       * the project's own `start`/`web` scripts are never executed.
       */
      return {
        command: "env",
        args: [
          "CI=1",
          "./node_modules/.bin/expo",
          "start",
          "--web",
          "--host",
          "lan",
          "--port",
          String(port),
        ],
      };
    case "react_vite":
    default:
      return {
        command: "./node_modules/.bin/vite",
        args: ["--host", "0.0.0.0", "--port", String(port), "--strictPort"],
      };
  }
}

/** Fixed production build command for the separately enabled QA build. */
export function frameworkBuildCommand(
  framework: RuntimeFramework,
): { command: string; args: string[] } {
  switch (framework) {
    case "nextjs":
      return { command: "./node_modules/.bin/next", args: ["build"] };
    case "expo_web":
      return {
        command: "./node_modules/.bin/expo",
        args: ["export", "--platform", "web", "--output-dir", "dist"],
      };
    case "react_vite":
    default:
      return { command: "./node_modules/.bin/vite", args: ["build"] };
  }
}
