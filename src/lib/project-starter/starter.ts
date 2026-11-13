/**
 * ═══ MAVLY PROJECT STARTERS — SERVER-AUTHORED, PERSISTED ════════════════════
 *
 * Every project starts from a prebuilt starter instead of an empty file tree, so
 * the explorer, snapshots, source ZIP, GitHub push, static preview and the E2B
 * runtime always see a real project and a run never fails for a missing
 * `package.json`.
 *
 * TWO PROFILES, TWO INVENTORIES:
 *
 *   · website — Next.js App Router + TypeScript + Tailwind CSS v4. This is the
 *     persisted default for a website project, and the profile the verification
 *     sandbox and full-stack hosting understand.
 *   · mobile  — Expo Router + React Native Web. It is seeded only when the run
 *     actually selects the Expo profile (a website project whose prompt asks for
 *     a mobile app), because the persisted project type stays `website`.
 *
 * ⚠️ A STARTER IS NOT A SITE THE USER ASKED FOR. Both `app/page.tsx` and
 * `app/index.tsx` are neutral welcome screens, not invented product content. The
 * first generation replaces them with the requested application.
 *
 * ⚠️ NO LOCKFILE. The runtime sync policy skips a file above its per-file byte
 * limit, and a Next 16 / Expo SDK 54 lockfile is routinely larger than that
 * limit; a silently skipped lockfile would make dependency installs
 * non-deterministic. The starters declare ranges and let npm resolve them.
 *
 * ⚠️ THE WEBSITE STARTER HAS NO `preview.html`. `REQUIRED_CREATE_PATHS` includes
 * it, so a starter without it keeps the first run in `create` mode. Both starters
 * also carry the explicit completion marker below, so mode never depends on that
 * absence alone.
 *
 * This module is PURE: no Supabase, no provider, no Node-only import.
 */

import {
  AGENT_RULES_CONTENT,
  AGENT_RULES_PATH,
  AGENT_WORK_PATH,
  AGENT_WORK_INITIAL_CONTENT,
} from "@/lib/project-rules/rules";

export type StarterProjectType = "website" | "android" | null | undefined;

/** The two prebuilt starter profiles. */
export type StarterProfile = "website" | "mobile";

/** The starter marker lives in the server-owned control namespace. */
export const STARTER_MARKER_PATH = ".mavly/.starter.json";
export const STARTER_VERSION = 1;
export const STARTER_FRAMEWORK = "nextjs-app-router";
export const MOBILE_STARTER_FRAMEWORK = "expo-router-web";

/**
 * Configuration each starter owns. A generation batch may not replace these with
 * its own copy: `package.json` is merged deterministically (dependency additions
 * only), and the rest keep the persisted content. See `protection.ts`.
 */
export const STARTER_MANAGED_CONFIG_PATHS = [
  "package.json",
  "tsconfig.json",
  "next.config.ts",
  "postcss.config.mjs",
] as const;

export const MOBILE_STARTER_MANAGED_CONFIG_PATHS = [
  "package.json",
  "app.json",
  "babel.config.js",
] as const;

/** Every managed configuration path for one profile. */
export function managedConfigPathsFor(profile: StarterProfile): readonly string[] {
  return profile === "mobile"
    ? MOBILE_STARTER_MANAGED_CONFIG_PATHS
    : STARTER_MANAGED_CONFIG_PATHS;
}

/** Dependencies whose version the starter (or the project) owns, never a model. */
export const STARTER_CORE_DEPENDENCIES = [
  "next",
  "react",
  "react-dom",
  "tailwindcss",
  "@tailwindcss/postcss",
  "typescript",
  "@types/node",
  "@types/react",
  "@types/react-dom",
] as const;

export const MOBILE_STARTER_CORE_DEPENDENCIES = [
  "expo",
  "expo-router",
  "expo-status-bar",
  "react",
  "react-dom",
  "react-native",
  "react-native-web",
] as const;

/** Every toolchain dependency a model may not add, move or re-version. */
export function coreDependenciesFor(profile: StarterProfile): readonly string[] {
  return profile === "mobile"
    ? MOBILE_STARTER_CORE_DEPENDENCIES
    : STARTER_CORE_DEPENDENCIES;
}

/** The exact website marker content. Stable so the inventory is diffable. */
export const STARTER_MARKER_CONTENT = `${JSON.stringify(
  {
    version: STARTER_VERSION,
    framework: STARTER_FRAMEWORK,
    packageManager: "npm",
    tailwind: "4",
  },
  null,
  2,
)}\n`;

/** The exact mobile marker content. */
export const MOBILE_STARTER_MARKER_CONTENT = `${JSON.stringify(
  {
    version: STARTER_VERSION,
    framework: MOBILE_STARTER_FRAMEWORK,
    packageManager: "npm",
    runtime: "expo-web",
  },
  null,
  2,
)}\n`;

const PACKAGE_JSON = `{
  "name": "mavly-project",
  "version": "0.1.0",
  "private": true,
  "scripts": {
    "dev": "next dev",
    "build": "next build",
    "start": "next start"
  },
  "dependencies": {
    "next": "^16.2.10",
    "react": "^19.2.7",
    "react-dom": "^19.2.7"
  },
  "devDependencies": {
    "@tailwindcss/postcss": "^4.1.4",
    "@types/node": "^24.0.4",
    "@types/react": "^19.2.17",
    "@types/react-dom": "^19.2.3",
    "tailwindcss": "^4.1.1",
    "typescript": "^5.8.3"
  }
}
`;

const TSCONFIG_JSON = `{
  "compilerOptions": {
    "target": "ES2017",
    "lib": ["dom", "dom.iterable", "esnext"],
    "allowJs": false,
    "skipLibCheck": true,
    "strict": false,
    "noEmit": true,
    "esModuleInterop": true,
    "module": "esnext",
    "moduleResolution": "bundler",
    "resolveJsonModule": true,
    "isolatedModules": true,
    "jsx": "preserve",
    "incremental": true,
    "plugins": [{ "name": "next" }],
    "paths": {
      "@/*": ["./*"]
    }
  },
  "include": ["next-env.d.ts", "**/*.ts", "**/*.tsx", ".next/types/**/*.ts"],
  "exclude": ["node_modules"]
}
`;

const NEXT_CONFIG_TS = `import type { NextConfig } from "next";

const nextConfig: NextConfig = {};

export default nextConfig;
`;

const POSTCSS_CONFIG_MJS = `const config = {
  plugins: ["@tailwindcss/postcss"],
};

export default config;
`;

const APP_LAYOUT_TSX = `import type { Metadata } from "next";
import type { ReactNode } from "react";

import "./globals.css";

export const metadata: Metadata = {
  title: "New Mavly project",
  description: "A new website project created with Mavly.",
};

export default function RootLayout({
  children,
}: Readonly<{ children: ReactNode }>) {
  return (
    <html lang="en">
      <body className="min-h-screen bg-white text-neutral-900 antialiased">
        {children}
      </body>
    </html>
  );
}
`;

const APP_PAGE_TSX = `const starterFacts = [
  {
    title: "Next.js App Router",
    detail: "Server and client components, route handlers and metadata.",
  },
  {
    title: "TypeScript",
    detail: "Typed source with the @/* path alias already configured.",
  },
  {
    title: "Tailwind CSS v4",
    detail: "Utility classes with no separate build step to configure.",
  },
];

export default function HomePage() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-3xl flex-col justify-center gap-8 px-6 py-16">
      <p className="text-xs font-medium uppercase tracking-[0.2em] text-neutral-500">
        Mavly starter
      </p>
      <div className="space-y-4">
        <h1 className="text-4xl font-semibold tracking-tight text-neutral-900 sm:text-5xl">
          Your project is ready
        </h1>
        <p className="max-w-2xl text-base leading-7 text-neutral-600">
          This is the default page for a new Mavly project. Describe the website
          you want in the chat. Mavly builds on this project&apos;s existing
          framework, TypeScript and Tailwind CSS configuration instead of
          replacing it.
        </p>
      </div>
      <dl className="grid gap-4 sm:grid-cols-3">
        {starterFacts.map((fact) => (
          <div
            key={fact.title}
            className="rounded-xl border border-neutral-200 bg-neutral-50 p-4"
          >
            <dt className="text-sm font-semibold text-neutral-900">
              {fact.title}
            </dt>
            <dd className="mt-1 text-sm leading-6 text-neutral-600">
              {fact.detail}
            </dd>
          </div>
        ))}
      </dl>
      <p className="text-sm text-neutral-500">
        The AI replaces this page with the application you describe.
      </p>
    </main>
  );
}
`;

const APP_GLOBALS_CSS = `@import "tailwindcss";

/* mavly:selection */
::selection {
  background-color: #000000;
  color: #FFFFFF;
}

::-moz-selection {
  background-color: #000000;
  color: #FFFFFF;
}
`;

const README_MD = `# Mavly project

A website project created with Mavly. It is a Next.js App Router application
written in TypeScript and styled with Tailwind CSS v4.

## Project structure

- \`app/layout.tsx\` — the root layout: document shell, metadata and the global
  stylesheet import.
- \`app/page.tsx\` — the home page. Mavly replaces it with the requested
  application.
- \`app/globals.css\` — the global stylesheet. It imports Tailwind CSS and keeps
  Mavly's text-selection rule.
- \`package.json\` — dependencies and the \`dev\`, \`build\` and \`start\` scripts.
- \`tsconfig.json\` — TypeScript configuration, including the \`@/*\` path alias.
- \`next.config.ts\` — the Next.js configuration.
- \`postcss.config.mjs\` — the Tailwind CSS v4 PostCSS plugin.
- \`.mavly/\` — Mavly's server-owned control files. They are never part of the
  published website and must not be edited.

## Commands

- \`npm install\` — install dependencies.
- \`npm run dev\` — start the development server.
- \`npm run build\` — create a production build.
- \`npm start\` — run the production build.

## How Mavly changes this project

Mavly generates source files from your chat requests and stores them in the
project's file records. The framework, TypeScript and Tailwind CSS configuration
is managed by Mavly: dependency additions are merged into \`package.json\`, and the
configuration files are preserved. Write application code in \`app/\`,
\`components/\`, \`lib/\` or \`public/\` as the request needs.

Do not add \`.env\` files, credentials, lockfiles, build output or \`node_modules\`.
`;

const MOBILE_PACKAGE_JSON = `{
  "name": "mavly-app",
  "version": "0.1.0",
  "private": true,
  "main": "expo-router/entry",
  "scripts": {
    "dev": "expo start --web",
    "start": "expo start",
    "build": "expo export --platform web"
  },
  "dependencies": {
    "expo": "~54.0.0",
    "expo-router": "~6.0.0",
    "expo-status-bar": "~3.0.0",
    "react": "19.1.0",
    "react-dom": "19.1.0",
    "react-native": "0.81.5",
    "react-native-web": "~0.21.0"
  }
}
`;

const MOBILE_APP_JSON = `{
  "expo": {
    "name": "Mavly App",
    "slug": "mavly-app",
    "version": "0.1.0",
    "orientation": "portrait",
    "scheme": "mavly-app",
    "userInterfaceStyle": "light",
    "newArchEnabled": true,
    "plugins": ["expo-router"],
    "web": {
      "bundler": "metro"
    }
  }
}
`;

const MOBILE_BABEL_CONFIG_JS = `module.exports = function (api) {
  api.cache(true);
  return {
    presets: ["babel-preset-expo"],
  };
};
`;

const MOBILE_APP_LAYOUT_TSX = `import { Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";

export default function RootLayout() {
  return (
    <>
      <StatusBar style="dark" />
      <Stack screenOptions={{ headerShown: false }} />
    </>
  );
}
`;

const MOBILE_APP_INDEX_TSX = `import {
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";

const starterFacts = [
  {
    title: "Expo Router",
    detail: "File-based screens live in app/.",
  },
  {
    title: "React Native Web",
    detail: "The same components render in a browser.",
  },
  {
    title: "Mavly starter",
    detail: "Describe the app in the chat to replace this screen.",
  },
];

export default function HomeScreen() {
  return (
    <SafeAreaView style={styles.safeArea}>
      <ScrollView contentContainerStyle={styles.container}>
        <Text style={styles.eyebrow}>MAVLY STARTER</Text>
        <Text style={styles.title}>Your app is ready</Text>
        <Text style={styles.body}>
          This is the default screen for a new Mavly app project. Describe the
          mobile app you want in the chat and Mavly builds it on this Expo and
          React Native Web starter.
        </Text>
        <View style={styles.list}>
          {starterFacts.map((fact) => (
            <View key={fact.title} style={styles.card}>
              <Text style={styles.cardTitle}>{fact.title}</Text>
              <Text style={styles.cardDetail}>{fact.detail}</Text>
            </View>
          ))}
        </View>
        <Text style={styles.footer}>
          The AI replaces this screen with the app you describe.
        </Text>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: "#FFFFFF",
  },
  container: {
    flexGrow: 1,
    gap: 16,
    paddingHorizontal: 24,
    paddingVertical: 40,
  },
  eyebrow: {
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 2,
    color: "#737373",
  },
  title: {
    fontSize: 30,
    fontWeight: "700",
    color: "#171717",
  },
  body: {
    fontSize: 15,
    lineHeight: 24,
    color: "#525252",
  },
  list: {
    gap: 12,
    marginTop: 8,
  },
  card: {
    borderWidth: 1,
    borderColor: "#E5E5E5",
    borderRadius: 12,
    backgroundColor: "#FAFAFA",
    padding: 14,
    gap: 4,
  },
  cardTitle: {
    fontSize: 14,
    fontWeight: "600",
    color: "#171717",
  },
  cardDetail: {
    fontSize: 13,
    lineHeight: 20,
    color: "#525252",
  },
  footer: {
    marginTop: 8,
    fontSize: 13,
    color: "#737373",
  },
});
`;

const MOBILE_README_MD = `# Mavly app

A mobile app project created with Mavly. It is an Expo Router application written
in TypeScript and rendered in the browser through React Native Web.

## Project structure

- \`app/_layout.tsx\` — the root Expo Router layout.
- \`app/index.tsx\` — the home screen. Mavly replaces it with the requested app.
- \`app.json\` — the Expo configuration, including the Metro web bundler.
- \`babel.config.js\` — the Babel configuration using \`babel-preset-expo\`.
- \`package.json\` — dependencies and the \`dev\`, \`start\` and \`build\` scripts.
- \`.mavly/\` — Mavly's server-owned control files. They must not be edited.

## Commands

- \`npm install\` — install dependencies.
- \`npm run dev\` — start the web preview (Expo web).
- \`npm start\` — start the Expo development server.
- \`npm run build\` — export the web build.

## How Mavly changes this project

Mavly generates source files from your chat requests and stores them in the
project's file records. The Expo, Babel and manifest configuration is managed by
Mavly: dependency additions are merged into \`package.json\`, and the configuration
files are preserved. Add screens under \`app/\` (Expo Router) and components under
\`components/\` or \`src/components/\`.

Use React Native primitives (\`View\`, \`Text\`, \`ScrollView\`, \`Pressable\`,
\`TextInput\`, \`StyleSheet\`) rather than HTML elements, so the same source runs on
web and native.

Do not add \`.env\` files, credentials, lockfiles, build output or \`node_modules\`.
`;

export interface StarterFile {
  path: string;
  content: string;
}

/**
 * The complete website starter inventory, in dependency order.
 *
 * The two `.mavly` control files are included because every website project owns
 * them from creation; their content comes from `project-rules/rules.ts`, so there
 * is still one source of truth for the rules text.
 */
const WEBSITE_STARTER_FILES: readonly StarterFile[] = [
  { path: "package.json", content: PACKAGE_JSON },
  { path: "tsconfig.json", content: TSCONFIG_JSON },
  { path: "next.config.ts", content: NEXT_CONFIG_TS },
  { path: "postcss.config.mjs", content: POSTCSS_CONFIG_MJS },
  { path: "app/layout.tsx", content: APP_LAYOUT_TSX },
  { path: "app/page.tsx", content: APP_PAGE_TSX },
  { path: "app/globals.css", content: APP_GLOBALS_CSS },
  { path: "README.md", content: README_MD },
  { path: STARTER_MARKER_PATH, content: STARTER_MARKER_CONTENT },
  { path: AGENT_RULES_PATH, content: AGENT_RULES_CONTENT },
  { path: AGENT_WORK_PATH, content: AGENT_WORK_INITIAL_CONTENT },
];

/**
 * The complete Expo Router starter inventory. It satisfies
 * `EXPO_REQUIRED_CREATE_PATHS` (`package.json`, `app.json`, `app/_layout.tsx`,
 * `app/index.tsx`, `README.md`) and the runtime's Expo web detection (an Expo
 * dependency, `react-native-web`, an `app.json` and a router entry).
 */
const MOBILE_STARTER_FILES: readonly StarterFile[] = [
  { path: "package.json", content: MOBILE_PACKAGE_JSON },
  { path: "app.json", content: MOBILE_APP_JSON },
  { path: "babel.config.js", content: MOBILE_BABEL_CONFIG_JS },
  { path: "app/_layout.tsx", content: MOBILE_APP_LAYOUT_TSX },
  { path: "app/index.tsx", content: MOBILE_APP_INDEX_TSX },
  { path: "README.md", content: MOBILE_README_MD },
  { path: STARTER_MARKER_PATH, content: MOBILE_STARTER_MARKER_CONTENT },
  { path: AGENT_RULES_PATH, content: AGENT_RULES_CONTENT },
  { path: AGENT_WORK_PATH, content: AGENT_WORK_INITIAL_CONTENT },
];

function inventoryFor(profile: StarterProfile): readonly StarterFile[] {
  return profile === "mobile" ? MOBILE_STARTER_FILES : WEBSITE_STARTER_FILES;
}

/**
 * The files a fresh website project receives. Android has no web starter: its
 * source contract is separate and unchanged, so this returns an empty list.
 */
export function starterFilesFor(projectType: StarterProjectType): StarterFile[] {
  if (projectType !== "website") return [];
  return WEBSITE_STARTER_FILES.map((file) => ({ ...file }));
}

/** The files an Expo (React Native Web) project receives. */
export function mobileStarterFiles(): StarterFile[] {
  return MOBILE_STARTER_FILES.map((file) => ({ ...file }));
}

/** One starter file by path, or null when the path is not starter content. */
export function starterFileFor(
  profile: StarterProfile,
  path: string,
): StarterFile | null {
  const file = inventoryFor(profile).find((entry) => entry.path === path);
  return file ? { ...file } : null;
}

/** Every starter path for one profile, for inventory checks and prompt text. */
export function starterPaths(profile: StarterProfile = "website"): string[] {
  return inventoryFor(profile).map((file) => file.path);
}

export interface StarterMarker {
  version: number;
  framework: string;
  profile: StarterProfile;
  packageManager: string | null;
  tailwind: string | null;
}

function profileForFramework(framework: unknown): StarterProfile | null {
  if (framework === STARTER_FRAMEWORK) return "website";
  if (framework === MOBILE_STARTER_FRAMEWORK) return "mobile";
  return null;
}

/** Parse the persisted marker. Malformed or unknown content is not a starter. */
export function parseStarterMarker(content: unknown): StarterMarker | null {
  if (typeof content !== "string" || !content.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const profile = profileForFramework(record.framework);
  if (!profile) return null;
  const version = Number(record.version);
  if (!Number.isInteger(version) || version < 1) return null;
  return {
    version,
    framework: record.framework as string,
    profile,
    packageManager:
      typeof record.packageManager === "string" ? record.packageManager : null,
    tailwind: typeof record.tailwind === "string" ? record.tailwind : null,
  };
}

/** True when the persisted files carry a valid starter marker of either profile. */
export function isStarterProject(
  files: readonly { path: string; content: string }[],
): boolean {
  return starterProfileOf(files) !== null;
}

/** Which starter profile seeded the project, or null for a non-starter project. */
export function starterProfileOf(
  files: readonly { path: string; content: string }[],
): StarterProfile | null {
  const marker = files.find((file) => file.path === STARTER_MARKER_PATH);
  if (!marker) return null;
  return parseStarterMarker(marker.content)?.profile ?? null;
}

/**
 * Completion evidence written by the run engine, not by a model and not by the
 * starter: `updateProjectWorkState` appends one `- Run: <id>` entry only after a
 * successful, statically checked generation.
 */
const WORK_LOG_ENTRY = /(?:^|\n)- Run: [0-9a-zA-Z-]{8,}/;

export function hasCompletedGeneration(
  files: readonly { path: string; content: string }[],
): boolean {
  const work = files.find((file) => file.path === AGENT_WORK_PATH);
  return work ? WORK_LOG_ENTRY.test(work.content) : false;
}

/**
 * Resolve the generation mode.
 *
 * The ordinary rule is unchanged: a project is `update` once every required
 * create path exists. A starter-seeded project is the exception — the starter
 * supplies those paths before the first generation, so required-path presence is
 * not proof that the app was built. Until the server-written work log shows a
 * completed run, the first generation stays `create`.
 */
export function resolveStarterAwareGenerationMode(input: {
  projectType: StarterProjectType;
  /** Every required create path for the profile is already persisted. */
  requiredPathsComplete: boolean;
  files: readonly { path: string; content: string }[];
}): "create" | "update" {
  if (
    input.projectType === "website" &&
    starterProfileOf(input.files) !== null &&
    !hasCompletedGeneration(input.files)
  ) {
    return "create";
  }
  return input.requiredPathsComplete ? "update" : "create";
}

/** Local control-path check that matches `project-rules/rules.ts`. */
function isControlPath(path: string): boolean {
  const normalized = path.trim().replaceAll("\\", "/").replace(/^\.\//, "").toLowerCase();
  return normalized === ".mavly" || normalized.startsWith(".mavly/");
}

/**
 * The starter files that can be removed safely: they still have the exact
 * server-authored content, so no user or model work is discarded. Control files
 * are never in this list; the caller removes the marker separately.
 *
 * Only the website inventory is ever removed this way: a project converts from
 * the Next.js starter to Expo, never the other way around.
 */
export function pristineStarterRemovalPaths(
  files: readonly { path: string; content: string }[],
): string[] {
  if (starterProfileOf(files) !== "website") return [];
  const starterOnly = new Set(
    starterPaths("website").filter((path) => !isControlPath(path)),
  );
  return files
    .filter((file) => starterOnly.has(file.path))
    .filter((file) => starterFileFor("website", file.path)?.content === file.content)
    .map((file) => file.path);
}

function planSeed(
  inventory: readonly StarterFile[],
  files: readonly { path: string; content: string }[],
): StarterFile[] {
  if (starterProfileOf(files) !== null) return [];
  /**
   * A project with real source is never seeded, even if a required starter file
   * happens to be missing: that would mix a placeholder screen into a real app.
   */
  if (files.some((file) => !isControlPath(file.path))) return [];
  const present = new Set(files.map((file) => file.path));
  return inventory
    .filter((file) => !present.has(file.path))
    .map((file) => ({ ...file }));
}

/**
 * Which website starter files a seed should insert. `insertFilesIfMissing` is the
 * writer; this pure plan exists so the "never overwrite" and "never re-add a
 * deleted file" rules are testable without a database.
 */
export function planStarterSeed(input: {
  projectType: StarterProjectType;
  files: readonly { path: string; content: string }[];
}): StarterFile[] {
  if (input.projectType !== "website") return [];
  return planSeed(WEBSITE_STARTER_FILES, input.files);
}

/**
 * Which mobile starter files a seed should insert. Seeded only for a website
 * project that is about to be generated with the Expo profile; an Android
 * project never receives it.
 */
export function planMobileStarterSeed(
  files: readonly { path: string; content: string }[],
): StarterFile[] {
  return planSeed(MOBILE_STARTER_FILES, files);
}
