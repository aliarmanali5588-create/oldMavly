/**
 * ═══ LIVE DOCUMENTATION — VERSION DETECTION ═════════════════════════════════
 *
 * Determines which version of a package a project actually uses, by reading its
 * manifest and lockfile. Never by asking a model.
 *
 * ── WHY THIS FILE EXISTS ────────────────────────────────────────────────────
 *
 * The failure this prevents: a project pins Next.js 14, the agent retrieves current
 * Next.js documentation, and writes an import that does not exist in 14. The build
 * fails, and the cause is invisible because the documentation looked authoritative.
 *
 * ── PRECEDENCE, AND WHY ─────────────────────────────────────────────────────
 *
 *   1. LOCKFILE  — the resolved, installed version. This is the truth.
 *   2. MANIFEST  — the declared range. Useful, but `^14.0.0` does not say 14.2.3.
 *   3. NONE      — unknown, and reported as unknown.
 *
 * A range like `^14.0.0` is NOT a version. It is returned as a range with its minimum
 * version, and the caller is told which it got. Silently treating `^14.0.0` as `14.0.0`
 * would be a small lie that produces real bugs.
 */

import type { VersionSource } from "./types";

export interface DetectedVersion {
  packageName: string;
  /** The exact version when known, otherwise the range's minimum. */
  version: string | null;
  /** The raw declared range from the manifest, when there was one. */
  declaredRange: string | null;
  /** True when `version` is a resolved version rather than a range minimum. */
  exact: boolean;
  source: VersionSource;
}

export interface VersionDetectionResult {
  versions: Map<string, DetectedVersion>;
  /** Files that were consulted, for the audit trail. */
  consulted: string[];
  warnings: string[];
}

/** Files that may declare dependency versions, in precedence order. */
export const MANIFEST_PATHS = ["package.json"] as const;
export const LOCKFILE_PATHS = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
] as const;

export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_LOCKFILE_BYTES = 4 * 1024 * 1024;

// ── Version string handling ─────────────────────────────────────────────────

/**
 * Pull the first explicit version out of a semver range.
 *
 * `^14.2.3` → `14.2.3`, `>=13 <15` → `13.0.0`, `~1.2` → `1.2.0`, `latest` → null.
 *
 * ⚠️ A RANGE IS NOT A VERSION. The caller is told `exact: false` so it can label
 * documentation as "for 14.x" rather than "for 14.2.3".
 */
export function versionFromRange(range: string): string | null {
  if (typeof range !== "string") return null;
  const trimmed = range.trim();
  if (trimmed === "" || trimmed === "*" || trimmed === "latest" || trimmed === "next") {
    return null;
  }

  // Reject protocol and alias forms outright: `npm:pkg@1`, `file:../x`, `git+https://`.
  if (/^(npm:|file:|link:|workspace:|git\+|github:|https?:)/i.test(trimmed)) return null;

  const match = trimmed.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) {
    // `14` alone is a valid major range.
    const majorOnly = trimmed.match(/(\d+)/);
    return majorOnly ? `${majorOnly[1]}.0.0` : null;
  }
  return `${match[1]}.${match[2]}.${match[3] ?? "0"}`;
}

export function majorOf(version: string | null): number | null {
  if (!version) return null;
  const match = version.match(/^(\d+)/);
  return match ? Number(match[1]) : null;
}

// ── Manifest ────────────────────────────────────────────────────────────────

export interface PackageManifest {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  optionalDependencies: Record<string, string>;
  packageManager: string | null;
}

export function parseManifest(raw: string): PackageManifest | null {
  if (Buffer.byteLength(raw, "utf8") > MAX_MANIFEST_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  // ⚠️ `typeof [] === "object"`, so an array would otherwise pass this check and
  // yield an empty manifest — a silent "no dependencies" instead of "malformed".
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;

  const record = parsed as Record<string, unknown>;
  const section = (key: string): Record<string, string> => {
    const value = record[key];
    if (!value || typeof value !== "object") return {};
    const out: Record<string, string> = {};
    for (const [name, range] of Object.entries(value as Record<string, unknown>)) {
      if (typeof range === "string") out[name] = range;
    }
    return out;
  };

  return {
    dependencies: section("dependencies"),
    devDependencies: section("devDependencies"),
    peerDependencies: section("peerDependencies"),
    optionalDependencies: section("optionalDependencies"),
    packageManager: typeof record.packageManager === "string" ? record.packageManager : null,
  };
}

// ── Lockfiles ───────────────────────────────────────────────────────────────

/**
 * Resolved versions from `package-lock.json`.
 *
 * Reads both lockfile versions: v2/v3 (`packages["node_modules/x"].version`) and v1
 * (`dependencies[x].version`).
 */
export function parsePackageLock(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  if (Buffer.byteLength(raw, "utf8") > MAX_LOCKFILE_BYTES) return out;

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return out;

  const record = parsed as Record<string, unknown>;

  const packages = record.packages;
  if (packages && typeof packages === "object") {
    for (const [path, entry] of Object.entries(packages as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const version = (entry as Record<string, unknown>).version;
      if (typeof version !== "string") continue;
      // Only top-level installs: `node_modules/<name>` with no nested path.
      const match = path.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)$/);
      if (match) out.set(match[1], version);
    }
  }

  const dependencies = record.dependencies;
  if (dependencies && typeof dependencies === "object") {
    for (const [name, entry] of Object.entries(dependencies as Record<string, unknown>)) {
      if (out.has(name)) continue;
      if (!entry || typeof entry !== "object") continue;
      const version = (entry as Record<string, unknown>).version;
      if (typeof version === "string") out.set(name, version);
    }
  }

  return out;
}

/**
 * Resolved versions from `pnpm-lock.yaml`.
 *
 * ⚠️ A LINE-ORIENTED READER, NOT A YAML PARSER. It handles the two shapes pnpm uses
 * for the packages section. It is deliberately conservative: a line it does not
 * recognise is skipped, never guessed at.
 */
export function parsePnpmLock(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  if (Buffer.byteLength(raw, "utf8") > MAX_LOCKFILE_BYTES) return out;

  for (const line of raw.split("\n")) {
    // `  /next@14.2.3:` or `  next@14.2.3:` (with optional peer suffix)
    const keyed = line.match(/^\s{2}'?\/?((?:@[^/@\s]+\/)?[^@\s']+)@([0-9][^:(\s']*)/);
    if (keyed) {
      const [, name, version] = keyed;
      if (!out.has(name)) out.set(name, version.replace(/\(.*$/, ""));
      continue;
    }
    // `      next: 14.2.3` inside a snapshots/dependencies block.
    const inline = line.match(/^\s+(?:'?((?:@[^/@\s]+\/)?[^@\s':]+)'?):\s*([0-9]+\.[0-9]+\.[0-9]+[^\s]*)$/);
    if (inline) {
      const [, name, version] = inline;
      if (!out.has(name)) out.set(name, version);
    }
  }

  return out;
}

/**
 * Resolved versions from `yarn.lock`.
 *
 * The v1 format keys entries as `"next@^14.0.0":` followed by a `version "14.2.3"`
 * line. Berry (v2+) uses `next@npm:^14.0.0:` with `version: 14.2.3`.
 */
export function parseYarnLock(raw: string): Map<string, string> {
  const out = new Map<string, string>();
  if (Buffer.byteLength(raw, "utf8") > MAX_LOCKFILE_BYTES) return out;

  const lines = raw.split("\n");
  let pendingNames: string[] = [];

  for (const line of lines) {
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;

    // An entry header is unindented and ends with a colon.
    if (!/^\s/.test(line) && line.trimEnd().endsWith(":")) {
      pendingNames = [];
      const header = line.trimEnd().slice(0, -1);
      for (const part of header.split(",")) {
        const cleaned = part.trim().replace(/^"|"$/g, "");
        const at = cleaned.lastIndexOf("@");
        if (at > 0) pendingNames.push(cleaned.slice(0, at));
      }
      continue;
    }

    const versionMatch = line.match(/^\s+version:?\s+"?([0-9][^"\s]*)"?/);
    if (versionMatch && pendingNames.length > 0) {
      for (const name of pendingNames) {
        if (!out.has(name)) out.set(name, versionMatch[1]);
      }
      pendingNames = [];
    }
  }

  return out;
}

// ── Detection ───────────────────────────────────────────────────────────────

export interface VersionDetectionInput {
  /** Reads a project file by path. Returns null when absent. */
  readFile: (path: string) => Promise<string | null>;
  /** Packages to resolve. When omitted, every dependency in the manifest is resolved. */
  packages?: readonly string[];
}

/**
 * Resolve versions for the requested packages, preferring lockfile over manifest.
 *
 * ⚠️ A PACKAGE THAT IS NOT IN THE PROJECT IS ABSENT FROM THE MAP, NOT PRESENT WITH A
 * NULL VERSION. "Not a dependency" and "a dependency whose version we could not
 * determine" are different facts.
 */
export async function detectVersions(
  input: VersionDetectionInput,
): Promise<VersionDetectionResult> {
  const warnings: string[] = [];
  const consulted: string[] = [];
  const versions = new Map<string, DetectedVersion>();

  const manifestRaw = await input.readFile("package.json");
  let manifest: PackageManifest | null = null;
  if (manifestRaw === null) {
    warnings.push("No package.json was found, so no versions could be detected.");
  } else {
    consulted.push("package.json");
    manifest = parseManifest(manifestRaw);
    if (!manifest) warnings.push("package.json could not be parsed.");
  }

  // Lockfile, highest precedence.
  let locked = new Map<string, string>();
  let lockfileUsed: string | null = null;
  for (const path of LOCKFILE_PATHS) {
    const raw = await input.readFile(path);
    if (raw === null) continue;
    consulted.push(path);
    const parsed =
      path === "package-lock.json"
        ? parsePackageLock(raw)
        : path === "pnpm-lock.yaml"
          ? parsePnpmLock(raw)
          : parseYarnLock(raw);
    if (parsed.size > 0) {
      locked = parsed;
      lockfileUsed = path;
      break;
    }
    warnings.push(`${path} was present but no resolved versions could be read from it.`);
  }

  const declared: Record<string, string> = manifest
    ? {
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
        ...manifest.devDependencies,
        ...manifest.dependencies,
      }
    : {};

  const targets =
    input.packages && input.packages.length > 0
      ? [...input.packages]
      : Object.keys(declared);

  for (const name of targets) {
    const lockedVersion = locked.get(name);
    if (lockedVersion) {
      versions.set(name, {
        packageName: name,
        version: lockedVersion,
        declaredRange: declared[name] ?? null,
        exact: true,
        source: "lockfile",
      });
      continue;
    }

    const range = declared[name];
    if (range) {
      const fromRange = versionFromRange(range);
      versions.set(name, {
        packageName: name,
        version: fromRange,
        declaredRange: range,
        exact: false,
        source: "manifest",
      });
      if (fromRange === null) {
        warnings.push(
          `${name} declares "${range}", which does not pin a version; documentation cannot be version-matched.`,
        );
      }
      continue;
    }

    // Requested but not declared anywhere.
    versions.set(name, {
      packageName: name,
      version: null,
      declaredRange: null,
      exact: false,
      source: "none",
    });
  }

  if (lockfileUsed === null && manifest) {
    warnings.push(
      "No lockfile was found; versions come from declared ranges and may not match what is installed.",
    );
  }

  return { versions, consulted, warnings };
}

/** Convenience: the version of one package, or null. */
export async function detectVersion(
  readFile: (path: string) => Promise<string | null>,
  packageName: string,
): Promise<DetectedVersion | null> {
  const result = await detectVersions({ readFile, packages: [packageName] });
  return result.versions.get(packageName) ?? null;
}
