/**
 * ═══ PROMPT FRAMING FOR THE PROJECT STARTER ═════════════════════════════════
 *
 * The starter is server-authored, so it is stated in the system message and in the
 * planner/batch user messages. It is not retrieved memory and not untrusted data.
 *
 * The goal is not to make the model "aware" for its own sake: the first plan must
 * stop asking for framework files that already exist, or the run pays to rewrite
 * configuration the backend will preserve anyway.
 *
 * Pure. Every block is bounded so it cannot consume the prompt budget.
 */

import {
  STARTER_MARKER_PATH,
  STARTER_MANAGED_CONFIG_PATHS,
  MOBILE_STARTER_MANAGED_CONFIG_PATHS,
  starterPaths,
} from "./starter";

const MAX_BLOCK_CHARS = 4_000;

const FILE_ROLES: Record<string, string> = {
  "package.json": "the Next.js/React/Tailwind dependency manifest and scripts",
  "tsconfig.json": "TypeScript configuration, including the @/* path alias",
  "next.config.ts": "the Next.js configuration",
  "postcss.config.mjs": "the Tailwind CSS v4 PostCSS plugin",
  "app/layout.tsx": "the root layout and metadata",
  "app/page.tsx": "the current home page (replace it with the requested app)",
  "app/globals.css": "the global stylesheet and Tailwind import",
  "app.json": "the Expo configuration, including the Metro web bundler",
  "babel.config.js": "the Babel configuration using babel-preset-expo",
  "app/_layout.tsx": "the root Expo Router layout",
  "app/index.tsx": "the current home screen (replace it with the requested app)",
  "README.md": "project documentation",
};

function bounded(value: string): string {
  return value.length <= MAX_BLOCK_CHARS ? value : value.slice(0, MAX_BLOCK_CHARS - 1);
}

export function starterFileInventory(profile: "website" | "mobile" = "website"): string {
  return starterPaths(profile)
    .filter((path) => !path.startsWith(".mavly/") && path !== "README.md")
    .map((path) => `- ${path} — ${FILE_ROLES[path] ?? "project file"}`)
    .join("\n");
}

/** Appended to the website system prompt for a starter-seeded project. */
export function starterSystemBlock(): string {
  return bounded([
    "",
    "",
    "Project starter (server-authored):",
    "This project already contains a working Next.js App Router + TypeScript +",
    "Tailwind CSS v4 starter. Build the requested application on top of it:",
    "- Reuse the existing framework, dependencies, TypeScript configuration and",
    "  stylesheet. Do not recreate the framework setup.",
    "- Do not return package.json, tsconfig.json, next.config.ts or",
    "  postcss.config.mjs to change the toolchain. If the request genuinely needs",
    "  a new package, return package.json with ONLY the dependency entries to add;",
    "  the server merges them and keeps the project's scripts and core versions.",
    "- You may freely create and replace application files: pages, layouts,",
    "  components, CSS, route handlers, lib modules, public assets and README.md.",
    "- Keep app/layout.tsx, app/globals.css and every existing working behaviour",
    "  unless the user asks to change them.",
    "- Never write, rename or delete anything under .mavly/.",
    "",
    starterFileInventory(),
  ].join("\n"));
}

/**
 * Appended to the Expo system prompt for a project seeded with the mobile
 * starter. The Expo contract (Expo Router, fixed SDK 54 versions, React Native
 * primitives) is already in `EXPO_SYSTEM_PROMPT`; this block only explains that
 * the shell exists and which files the server owns.
 */
export function mobileStarterSystemBlock(): string {
  return bounded([
    "",
    "",
    "Project starter (server-authored):",
    "This project already contains a working Expo Router + React Native Web",
    "starter. Build the requested app on top of it:",
    "- Reuse the existing Expo configuration, entry points and dependencies. Do",
    "  not recreate the app shell.",
    "- Do not return package.json, app.json or babel.config.js to change the",
    "  toolchain. If the request genuinely needs a new package, return",
    "  package.json with ONLY the dependency entries to add; the server merges",
    "  them and keeps the project's scripts and Expo/React Native versions.",
    "- app/_layout.tsx and app/index.tsx already exist and are editable: replace",
    "  app/index.tsx, add screens as app/<name>.tsx and shared components under",
    "  components/ or src/components/.",
    "- Use React Native primitives (View, Text, ScrollView, Pressable,",
    "  TouchableOpacity, TextInput, StyleSheet). Never HTML elements such as div",
    "  or h1, and never a CSS framework.",
    "- Keep the portrait orientation and the Metro web bundler in app.json.",
    "- Never write, rename or delete anything under .mavly/.",
    "",
    starterFileInventory("mobile"),
  ].join("\n"));
}

/** Added to the Expo planner and batch user messages for a mobile starter project. */
export function mobileStarterGenerationContext(): string {
  return bounded([
    "",
    "Starter already installed in this project (not generated by you):",
    starterFileInventory("mobile"),
    `The starter marker is ${STARTER_MARKER_PATH} (server-owned).`,
    `Managed by the server: ${MOBILE_STARTER_MANAGED_CONFIG_PATHS.join(", ")}.`,
    "- Plan only the screens and components the requested app needs.",
    "- Do not plan package.json/app.json/babel.config.js unless the request needs",
    "  a new dependency; then plan package.json with only that dependency, and the",
    "  server merges it.",
    "- app/_layout.tsx and app/index.tsx are editable application files: plan them",
    "  when the request changes the home screen or navigation.",
    "- Use React Native primitives only; no HTML elements and no CSS framework.",
  ].join("\n"));
}

/** Added to the planner and batch user messages for a starter-seeded project. */
export function starterGenerationContext(): string {
  return bounded([
    "",
    "Starter already installed in this project (not generated by you):",
    starterFileInventory(),
    `The starter marker is ${STARTER_MARKER_PATH} (server-owned).`,
    `Managed by the server: ${STARTER_MANAGED_CONFIG_PATHS.join(", ")}.`,
    "- Plan only the files the requested application needs.",
    "- Do not plan package.json/tsconfig.json/next.config.ts/postcss.config.mjs",
    "  unless the request needs a new dependency; then plan package.json with only",
    "  that dependency, and the server merges it.",
    "- app/layout.tsx, app/page.tsx and app/globals.css already exist and are",
    "  editable application files: plan them when the request changes them.",
    "- preview.html is still required for a new website build.",
  ].join("\n"));
}
