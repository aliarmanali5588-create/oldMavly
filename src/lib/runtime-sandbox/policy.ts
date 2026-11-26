/**
 * ═══ LIVE RUNTIME POLICY — PURE ════════════════════════════════════════════
 *
 * This phase executes ONE framework: React + Vite. Everything below is
 * deterministic and testable without a provider, a database or a network:
 *
 *   · which persisted project is a runnable React + Vite app;
 *   · the exact, fixed commands for install / dev server / build;
 *   · the provider preview host shape the workspace may embed;
 *   · bounded, redacted terminal output.
 *
 * ⚠️ NO PACKAGE SCRIPT IS EXECUTED. Mavly never runs `npm run dev` or any
 * lifecycle hook from the generated project: it runs the installed Vite binary
 * directly with fixed arguments. Dependency installation uses `--ignore-scripts`,
 * so `preinstall`/`install`/`postinstall`/`prepare` from generated code do not
 * run. The compatibility tradeoff is documented in the Phase 13 doc: a project
 * whose install genuinely needs a native build step is refused/failed honestly
 * instead of silently executing untrusted code.
 */

import type {
  RuntimeFramework,
  RuntimeProjectSupport,
  RuntimeUnsupportedReason,
} from "./types";
import {
  EXPO_CONFIG_FILES,
  detectExpoWeb,
  detectNextEntry,
  frameworkBuildCommand,
  frameworkDevCommand,
  requiredSyncFilesFor,
} from "./frameworks";
import {
  RUNTIME_DEV_LOG,
  RUNTIME_INSTALL_LOG,
  RUNTIME_PROJECT_DIR,
  type SyncSourceFile,
} from "./paths";

export { requiredSyncFilesFor };

export { RUNTIME_DEV_LOG, RUNTIME_INSTALL_LOG, RUNTIME_PROJECT_DIR };

/** Only E2B Cloud hosts are accepted for embedding. */
export const E2B_PREVIEW_DOMAIN = "e2b.app";

export const VITE_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.js",
  "vite.config.mts",
  "vite.config.mjs",
  "vite.config.cts",
  "vite.config.cjs",
] as const;

export const LOCKFILES = {
  npm: "package-lock.json",
  yarn: "yarn.lock",
  pnpm: "pnpm-lock.yaml",
  bun: "bun.lockb",
} as const;

export const NEXT_CONFIG_FILES = [
  "next.config.js",
  "next.config.mjs",
  "next.config.ts",
  "next.config.cjs",
] as const;

/**
 * Frameworks Mavly generates or imports that are NOT the one live runtime this
 * adapter can run. They are named explicitly so the workspace reports the real
 * reason instead of "package.json does not declare the vite dependency".
 */
const NON_VITE_FRAMEWORKS: ReadonlyArray<{ dependency: string; label: string }> = [
  { dependency: "nuxt", label: "Nuxt" },
  { dependency: "@sveltejs/kit", label: "SvelteKit" },
  { dependency: "astro", label: "Astro" },
  { dependency: "@remix-run/react", label: "Remix" },
  { dependency: "@angular/core", label: "Angular" },
] as const;

function unsupported(
  reason: RuntimeUnsupportedReason,
  detail: string,
): RuntimeProjectSupport {
  return {
    supported: false,
    framework: null,
    reason,
    detail,
    entryHtml: null,
    hasLockfile: false,
    lockfileStale: false,
    hasViteConfig: false,
    scriptWarnings: [],
  };
}

function dependencyMap(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/**
 * `npm ci` requires package.json and the committed lockfile to agree. A
 * server-authored dependency patch (3D Studio) updates the manifest only, so
 * the isolated install must use `npm install` for that project; the same
 * registry-source allowlist and `--ignore-scripts` still apply.
 */
function lockfileIsStale(byPath: ReadonlyMap<string, string>): boolean {
  const packageJson = byPath.get("package.json");
  const lockfile = byPath.get(LOCKFILES.npm);
  if (!packageJson || !lockfile) return false;
  try {
    const manifest = JSON.parse(packageJson) as Record<string, unknown>;
    const lock = JSON.parse(lockfile) as Record<string, unknown>;
    const packages = lock.packages as Record<string, unknown> | undefined;
    const root = packages?.[""] as Record<string, unknown> | undefined;
    /** Lockfile v1 has no `packages[""]`; its top-level `dependencies` is the root. */
    const lockedRoot = root ?? (lock.dependencies as Record<string, unknown> | undefined);
    if (!lockedRoot) return false;
    for (const section of DEPENDENCY_SECTIONS) {
      const declared = dependencyMap(manifest[section]) as Record<string, unknown>;
      const locked = dependencyMap(lockedRoot[section]) as Record<string, unknown>;
      for (const [name, spec] of Object.entries(declared)) {
        if (typeof spec !== "string") continue;
        if (typeof locked[name] !== "string") return true;
      }
    }
    return false;
  } catch {
    return false;
  }
}

function unsafeDependency(problems: readonly string[]): RuntimeProjectSupport {
  return unsupported(
    "unsafe_dependency_source",
    `package.json declares dependencies from a non-registry source (${problems.join(", ")}). The isolated runtime installs npm registry packages only, so this project keeps the static preview.`,
  );
}

/**
 * ═══ DEPENDENCY SOURCE POLICY (M9) ══════════════════════════════════════════
 *
 * `npm install --ignore-scripts` prevents install-time code from running, but it
 * does NOT prevent npm from fetching an arbitrary git repository, HTTP tarball
 * or filesystem path. A generated manifest could therefore make the sandbox
 * clone a remote source during install. The runtime accepts registry specs only
 * (semver, ranges, dist-tags, `*`, and `npm:` aliases); every other source is
 * named and refused, and the static preview stays available.
 *
 * Legitimate registry packages are unaffected. A project that genuinely needs a
 * git/tarball dependency is refused honestly rather than silently installed.
 */
const UNSAFE_DEPENDENCY_SOURCE =
  /^(?:git\+|git:|github:|gitlab:|bitbucket:|https?:|file:|link:|portal:|workspace:|\/|\.{1,2}\/)/i;

export const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "overrides",
  "resolutions",
] as const;

/** Names of dependencies whose spec points outside the npm registry. */
export function dependencySourceProblems(
  manifest: Record<string, unknown>,
): string[] {
  const problems: string[] = [];
  for (const section of DEPENDENCY_SECTIONS) {
    const entries = dependencyMap(manifest[section]);
    for (const [name, spec] of Object.entries(entries)) {
      if (typeof spec !== "string") continue;
      const value = spec.trim();
      if (!value) continue;
      if (
        UNSAFE_DEPENDENCY_SOURCE.test(value) ||
        /\.(?:tgz|tar\.gz)(?:$|[?#])/i.test(value)
      ) {
        problems.push(`${section}:${name}`);
      }
    }
  }
  return problems.slice(0, 20);
}


/**
 * The `<script type="module" src="...">` entry declared by index.html, resolved
 * to a repo-relative path. A URL, a data: URL or a path outside the project is
 * not an entry this runtime can serve.
 */
export function moduleEntryFromHtml(html: string): string | null {
  const tags = html.match(/<script\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    if (!/\btype\s*=\s*["']module["']/i.test(tag)) continue;
    const src = tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i);
    if (!src) continue;
    const value = src[1].trim();
    if (!value || /^(?:[a-z]+:)?\/\//i.test(value) || value.startsWith("data:")) continue;
    const withoutQuery = value.split(/[?#]/)[0];
    const normalized = withoutQuery.startsWith("/")
      ? withoutQuery.slice(1)
      : withoutQuery;
    if (!normalized || normalized.includes("..")) continue;
    return normalized;
  }
  return null;
}

/**
 * Detect a supported project from AUTHORITATIVE persisted files. The planner's
 * claim that a project is "vite" is never trusted on its own.
 */
export function detectRuntimeProject(files: readonly SyncSourceFile[]): RuntimeProjectSupport {
  const byPath = new Map(files.map((file) => [file.path, file.content]));

  const packageJson = byPath.get("package.json");
  if (!packageJson) {
    /**
     * ⚠️ FOUR DIFFERENT STATES MUST NOT SHARE ONE SENTENCE.
     *
     * This branch used to answer "This project has no package.json at its root"
     * for every one of them. That sentence is a DEFECT REPORT, and it was shown
     * for a project that simply had not been generated yet, for a static HTML
     * project (which must never have a manifest) and for an imported project whose
     * app lives in a subdirectory. Each is a different fact with a different
     * remedy, so each gets its own reason and detail. The lookup above is exact
     * (`project_files.path`), and no path here is rewritten — this only changes
     * what the workspace is TOLD.
     */
    if (byPath.size === 0) {
      return unsupported(
        "no_project_files",
        "This project has no saved files yet, so there is nothing to preview live. Generate or import the project first; the live preview reads the saved source.",
      );
    }

    /** A root HTML entry means this is a static site, not a Node application. */
    if (byPath.has("index.html") || byPath.has("public/index.html")) {
      return unsupported(
        "static_site",
        "This is a static HTML project, so it has no package.json — none is missing. The static preview serves these pages directly; the live runtime preview runs Node frameworks only.",
      );
    }

    /**
     * A manifest that exists under a subdirectory is an imported project layout,
     * not a lost file. Naming the path is the whole remedy: the runtime requires
     * the manifest at the project root and never moves files to find it.
     */
    const nestedManifest = [...byPath.keys()]
      .filter((path) => path.endsWith("/package.json"))
      .sort()[0];
    if (nestedManifest) {
      return unsupported(
        "nested_package_json",
        `The only package.json is at ${nestedManifest}. A live runtime preview needs it at the project root; Mavly does not move or rewrite project files.`,
      );
    }

    return unsupported(
      "missing_package_json",
      "This project has no root package.json, and a live runtime preview needs one. Add it at the project root (Mavly never generates or overwrites a manifest on its own).",
    );
  }

  let manifest: Record<string, unknown>;
  try {
    const parsed = JSON.parse(packageJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return unsupported("invalid_package_json", "package.json is not a JSON object.");
    }
    manifest = parsed as Record<string, unknown>;
  } catch {
    return unsupported("invalid_package_json", "package.json could not be parsed as JSON.");
  }

  const dependencies = {
    ...dependencyMap(manifest.dependencies),
    ...dependencyMap(manifest.devDependencies),
  };
  const sourceProblems = dependencySourceProblems(manifest);

  /**
   * Classify the declared framework BEFORE the React/Vite dependency check, so a
   * Next.js or other generated project gets an accurate eligibility reason
   * rather than a misleading "missing vite" message.
   */
  const declaredFramework = NON_VITE_FRAMEWORKS.find(
    (framework) => Boolean(dependencies[framework.dependency]),
  );
  const hasNextConfig = NEXT_CONFIG_FILES.some((file) => byPath.has(file));
  const hasNextDependency = Boolean(dependencies.next);
  if (hasNextDependency || hasNextConfig) {
    // Next.js path
    if (!dependencies.react) {
      return unsupported("missing_react_dependency", "package.json does not declare the `react` dependency.");
    }
    if (byPath.has(LOCKFILES.yarn) || byPath.has(LOCKFILES.pnpm) || byPath.has(LOCKFILES.bun)) {
      return unsupported("unsupported_package_manager", "Only npm projects are supported by the isolated runtime. yarn/pnpm/bun lockfiles are refused rather than converted.");
    }
    /**
     * A Next.js dev server needs a router entry. Without one `next dev` exits
     * immediately, which would otherwise be misreported as a startup failure.
     */
    const nextEntry = detectNextEntry([...byPath.keys()]);
    if (!nextEntry) {
      return unsupported(
        "missing_entry_module",
        "This Next.js project has no app/layout or app/page (or pages/) entry, so a dev server has nothing to render.",
      );
    }
    const scripts = dependencyMap(manifest.scripts);
    const warnings: string[] = [];
    for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
      if (typeof scripts[hook] === "string" && scripts[hook].trim()) {
        warnings.push(`package.json declares a \`${hook}\` lifecycle script; Mavly does not execute it.`);
      }
    }
    if (sourceProblems.length > 0) return unsafeDependency(sourceProblems);
    return {
      supported: true,
      framework: "nextjs",
      reason: null,
      detail: null,
      entryHtml: nextEntry,
      hasLockfile: byPath.has(LOCKFILES.npm),
      lockfileStale: lockfileIsStale(byPath),
      hasViteConfig: false,
      scriptWarnings: warnings,
    };
  }

  /**
   * ═══ EXPO + REACT NATIVE WEB ═════════════════════════════════════════════
   *
   * Expo is detected from the saved project (expo dependency or app config),
   * then proven to have a browser target, a config and a real entry point.
   * A native-only Expo app is refused with the exact missing capability rather
   * than started and left broken.
   */
  const hasExpoConfig = (EXPO_CONFIG_FILES as readonly string[]).some((path) =>
    byPath.has(path),
  );
  if (dependencies.expo || dependencies["expo-router"] || hasExpoConfig) {
    const expo = detectExpoWeb({ paths: [...byPath.keys()], dependencies });
    if (expo && "reason" in expo) {
      return unsupported(expo.reason, expo.detail);
    }
    if (expo && "framework" in expo) {
      if (!dependencies.react) {
        return unsupported(
          "missing_react_dependency",
          "package.json does not declare the `react` dependency.",
        );
      }
      if (byPath.has(LOCKFILES.yarn) || byPath.has(LOCKFILES.pnpm) || byPath.has(LOCKFILES.bun)) {
        return unsupported(
          "unsupported_package_manager",
          "Only npm projects are supported by the isolated runtime. yarn/pnpm/bun lockfiles are refused rather than converted.",
        );
      }
      const scripts = dependencyMap(manifest.scripts);
      const warnings: string[] = [];
      for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
        if (typeof scripts[hook] === "string" && scripts[hook].trim()) {
          warnings.push(`package.json declares a \`${hook}\` lifecycle script; Mavly does not execute it.`);
        }
      }
      if (sourceProblems.length > 0) return unsafeDependency(sourceProblems);
      return {
        supported: true,
        framework: "expo_web",
        reason: null,
        detail: null,
        entryHtml: expo.entry,
        hasLockfile: byPath.has(LOCKFILES.npm),
        lockfileStale: lockfileIsStale(byPath),
        hasViteConfig: false,
        scriptWarnings: warnings,
      };
    }
  }

  if (declaredFramework) {
    const label = declaredFramework.label;
    const evidence = `package.json declares ${label}`;
    return unsupported(
      "unsupported_framework",
      `${evidence}, and a live runtime preview runs React + Vite, Next.js or Expo web only. Use the static preview or the verification/deployment path for this framework.`,
    );
  }

  if (!dependencies.react) {
    return unsupported(
      "missing_react_dependency",
      "package.json does not declare the `react` dependency.",
    );
  }
  if (!dependencies.vite) {
    return unsupported(
      "missing_vite_dependency",
      "This React project does not declare the `vite` dependency; live runtime preview runs Vite only.",
    );
  }

  if (byPath.has(LOCKFILES.yarn) || byPath.has(LOCKFILES.pnpm) || byPath.has(LOCKFILES.bun)) {
    return unsupported(
      "unsupported_package_manager",
      "Only npm projects are supported by the isolated runtime. yarn/pnpm/bun lockfiles are refused rather than converted.",
    );
  }

  const indexHtml = byPath.get("index.html");
  if (!indexHtml) {
    return unsupported("missing_index_html", "This project has no root index.html entry point.");
  }

  const entry = moduleEntryFromHtml(indexHtml);
  if (!entry) {
    return unsupported(
      "missing_entry_module",
      "index.html does not reference a local `<script type=\"module\">` entry.",
    );
  }
  if (!byPath.has(entry)) {
    return unsupported(
      "missing_entry_module",
      `index.html references ${entry}, which is not part of the project.`,
    );
  }

  const scripts = dependencyMap(manifest.scripts);
  const warnings: string[] = [];
  for (const hook of ["preinstall", "install", "postinstall", "prepare"]) {
    if (typeof scripts[hook] === "string" && scripts[hook].trim()) {
      warnings.push(`package.json declares a \`${hook}\` lifecycle script; Mavly does not execute it.`);
    }
  }
  if (typeof scripts.dev === "string" && !/^\s*vite(\s|$)/.test(scripts.dev)) {
    warnings.push("package.json's `dev` script is not a plain Vite command; Mavly runs the local Vite binary directly instead.");
  }

  if (sourceProblems.length > 0) return unsafeDependency(sourceProblems);
  return {
    supported: true,
    framework: "react_vite",
    reason: null,
    detail: null,
    entryHtml: "index.html",
    hasLockfile: byPath.has(LOCKFILES.npm),
    lockfileStale: lockfileIsStale(byPath),
    hasViteConfig: VITE_CONFIG_FILES.some((file) => byPath.has(file)),
    scriptWarnings: warnings,
  };
}

// ── Fixed commands ──────────────────────────────────────────────────────────

export interface RuntimeCommand {
  command: string;
  args: readonly string[];
  cwd: string;
}

/**
 * Install dependencies with npm. `--ignore-scripts` is the security decision:
 * generated lifecycle scripts never run. `npm ci` is used only when a lockfile
 * exists, so the resolved tree matches what the project committed.
 */
export function installCommand(input: { hasLockfile: boolean; lockfileStale?: boolean }): RuntimeCommand {
  const useCi = input.hasLockfile && !input.lockfileStale;
  const args = useCi
    ? ["ci", "--ignore-scripts", "--no-audit", "--no-fund", "--no-progress"]
    : ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-progress"];
  return { command: "npm", args, cwd: RUNTIME_PROJECT_DIR };
}

/** The validated dev server. `--strictPort` makes a busy port fail instead of moving silently. */
export function devServerCommand(input: { port: number }): RuntimeCommand {
  return devServerCommandFor("react_vite", input);
}

/**
 * Framework-aware dev command. Every branch comes from
 * `frameworks.ts`; the port is the only numeric input and it is validated here.
 */
export function devServerCommandFor(
  framework: RuntimeFramework,
  input: { port: number },
): RuntimeCommand {
  if (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) {
    throw new Error("Invalid runtime port");
  }
  const fixed = frameworkDevCommand(framework, input.port);
  return { command: fixed.command, args: fixed.args, cwd: RUNTIME_PROJECT_DIR };
}

/** Next.js dev server. Binds to 0.0.0.0 so the provider preview host can reach it. */
export function nextDevServerCommand(input: { port: number }): RuntimeCommand {
  return devServerCommandFor("nextjs", input);
}

/** Expo web dev server (Metro + React Native Web). */
export function expoDevServerCommand(input: { port: number }): RuntimeCommand {
  return devServerCommandFor("expo_web", input);
}

export function buildCommand(framework?: string): RuntimeCommand {
  return buildCommandFor(
    framework === "nextjs" ? "nextjs" : framework === "expo_web" ? "expo_web" : "react_vite",
  );
}

export function buildCommandFor(framework: RuntimeFramework): RuntimeCommand {
  const fixed = frameworkBuildCommand(framework);
  return { command: fixed.command, args: fixed.args, cwd: RUNTIME_PROJECT_DIR };
}

/** A fixed command that flushes the log file; no shell interpolation is accepted. */
export function readLogCommand(logPath: string): RuntimeCommand {
  if (logPath !== RUNTIME_DEV_LOG && logPath !== RUNTIME_INSTALL_LOG) {
    throw new Error("Unknown runtime log");
  }
  return { command: "tail", args: ["-c", "65536", logPath], cwd: RUNTIME_PROJECT_DIR };
}

/** Shell-quote one already-trusted argument. The adapter calls this. */
export function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function commandLine(command: RuntimeCommand): string {
  return [command.command, ...command.args].map(quoteShellArg).join(" ");
}

// ── Preview URL ─────────────────────────────────────────────────────────────

/**
 * Validate the provider-derived host and build the URL that may be embedded.
 * A redirect target, a client-supplied URL, a different provider's domain or a
 * host with a path/query is refused. This is the only place a preview URL is
 * constructed.
 */
export function previewUrlFromProvider(
  host: string,
  expectedDomain: string = E2B_PREVIEW_DOMAIN,
): string | null {
  if (typeof host !== "string") return null;
  const trimmed = host.trim().toLowerCase();
  if (!trimmed || trimmed.length > 240) return null;
  if (trimmed.includes("/") || trimmed.includes("?") || trimmed.includes("#")) return null;
  const suffix = `.${expectedDomain.toLowerCase()}`;
  if (!trimmed.endsWith(suffix)) return null;
  const label = trimmed.slice(0, -suffix.length);
  if (!label || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return null;
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(expectedDomain.toLowerCase())) return null;
  return `https://${trimmed}`;
}

/**
 * The provider preview host for a port has the shape `<port>-<id>.e2b.app`.
 * This proves the embedded host belongs to the port Mavly started, so a host
 * for another port cannot be stored as this session's preview.
 */
export function previewHostMatchesPort(
  host: string | null | undefined,
  port: number | null | undefined,
): boolean {
  if (typeof host !== "string") return false;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) {
    return false;
  }
  const label = host.trim().toLowerCase().split(".")[0];
  return label === String(port) || label.startsWith(`${port}-`);
}

/**
 * Resolve ONE readiness redirect. A legitimate same-host provider redirect is
 * followed; any off-host destination, credential, non-HTTPS scheme or host that
 * is not an exact `*.e2b.app` host is refused. `null` means "do not follow".
 */
export function readinessRedirectTarget(
  currentUrl: string,
  location: string | null | undefined,
  expectedDomain: string = E2B_PREVIEW_DOMAIN,
): string | null {
  if (!location) return null;
  let base: URL;
  let next: URL;
  try {
    base = new URL(currentUrl);
    next = new URL(location, base);
  } catch {
    return null;
  }
  if (base.protocol !== "https:" || next.protocol !== "https:") return null;
  if (next.hostname !== base.hostname) return null;
  if (next.username || next.password) return null;
  if (!previewUrlFromProvider(next.hostname, expectedDomain)) return null;
  return next.toString();
}

/** Parse a stored preview URL back into the host that produced it, or null. */
export function previewHostFromUrl(
  url: string | null,
  expectedDomain: string = E2B_PREVIEW_DOMAIN,
): string | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) {
    return null;
  }
  if (!previewUrlFromProvider(parsed.hostname, expectedDomain)) return null;
  return parsed.hostname;
}

// ── Logs ────────────────────────────────────────────────────────────────────

const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const SECRET_PATTERN =
  /\b(?:e2b_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,})\b/g;

/**
 * Bound and redact terminal output before it is stored or shown. The last
 * bytes win: a failing install says why at the end, and unbounded logs are not
 * persisted.
 */
export function sanitizeTerminalOutput(raw: unknown, maxChars = 16_384): string {
  if (typeof raw !== "string" || !raw) return "";
  const withoutAnsi = raw.replace(ANSI_PATTERN, "");
  const lines = withoutAnsi
    .split(/\r?\n/)
    .slice(-600)
    .map((line) =>
      line
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
        .replace(SECRET_PATTERN, "[redacted-secret]")
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[redacted-jwt]")
        .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[url]")
        .slice(0, 1_000),
    )
    .filter((line) => line.length > 0);
  const joined = lines.join("\n");
  return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined;
}

/** True only when the provider confirmed outbound egress was denied. */
export function egressRestrictedFromDiagnostics(
  diagnostics: Record<string, unknown> | null | undefined,
): boolean {
  return diagnostics?.egressRestricted === true;
}

/** The truthful isolation label for a stored row. */
export function networkIsolationOf(
  diagnostics: Record<string, unknown> | null | undefined,
): "restricted" | "not_restricted" | "unknown" {
  if (!diagnostics) return "unknown";
  if (diagnostics.egressRestricted === true) return "restricted";
  if (diagnostics.egressRestricted === false) return "not_restricted";
  return "unknown";
}

/** Join additional output onto an existing bounded log. */
export function appendTerminalOutput(
  existing: string,
  addition: string,
  maxChars = 16_384,
): string {
  return sanitizeTerminalOutput([existing, addition].filter(Boolean).join("\n"), maxChars);
}

/**
 * A ready preview is proven by one server-side request to the provider host.
 * Only a 2xx/3xx answer counts; a TCP port alone is not an application.
 */
export function isReadyStatus(status: number): boolean {
  return status >= 200 && status < 400;
}
