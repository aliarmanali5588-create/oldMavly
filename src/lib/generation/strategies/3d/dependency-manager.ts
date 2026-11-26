/**
 * Customer-project dependency manager.
 *
 * It inspects the generated project's manifest and lockfile, reuses compatible
 * registry dependencies, and returns an additive manifest patch. Installation
 * itself is performed later by the existing isolated runtime sandbox using its
 * fixed `npm ci|install --ignore-scripts` command. This module never installs
 * into Mavly's own root package and never executes generated code on the host.
 */

import { parsePackageManifest } from "@/lib/runtime/manifest";
import { dependencySourceProblems } from "@/lib/runtime-sandbox/policy";

export interface Required3DPackage {
  name: string;
  /** Pinned compatible range for the generated customer project. */
  version: string;
  peers: Record<string, string>;
  reason: string;
}

/**
 * Versions are pinned to the platform's verified compatible set. React 19.3.1
 * satisfies Fiber >=19 <19.4, Drei ^19, and Motion ^18||^19; Three 0.187.0
 * satisfies Fiber >=0.156 and Drei >=0.159.
 */
export const REQUIRED_3D_PACKAGES: readonly Required3DPackage[] = [
  {
    name: "motion",
    version: "^14.14.0",
    peers: { react: "^18.0.0 || ^19.0.0", "react-dom": "^18.0.0 || ^19.0.0" },
    reason: "React animation and interaction layer",
  },
  {
    name: "three",
    version: "^0.187.0",
    peers: {},
    reason: "3D rendering engine",
  },
  {
    name: "@react-three/fiber",
    version: "^9.8.2",
    peers: { react: ">=19 <19.4", "react-dom": ">=19 <19.4", three: ">=0.156" },
    reason: "React renderer for Three.js",
  },
  {
    name: "@react-three/drei",
    version: "^10.7.9",
    peers: { "@react-three/fiber": "^9.0.0", react: "^19", "react-dom": "^19", three: ">=0.159" },
    reason: "Reusable 3D helpers and controls",
  },
  {
    name: "gsap",
    version: "^3.15.1",
    peers: {},
    reason: "Complex animation timelines",
  },
];

export type DependencyDecision =
  | { action: "reuse"; name: string; version: string }
  | { action: "add"; name: string; version: string }
  | { action: "reuse-incompatible"; name: string; version: string; reason: string };

export interface DependencyPlan {
  ok: boolean;
  reason?: string;
  decisions: DependencyDecision[];
  manifestContent: string | null;
  lockfilePresent: boolean;
  packageManager: string | null;
  added: string[];
}

const SEMVER_NUMBER = /^[^0-9]*(\d+)\.(\d+)\.(\d+)/;

interface Version {
  major: number;
  minor: number;
  patch: number;
}

function versionOf(spec: string): Version | null {
  const match = SEMVER_NUMBER.exec(spec.trim());
  return match
    ? { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
    : null;
}

/**
 * Conservative compatibility check for the exact pinned ranges used here.
 * `^0.x.y` is treated as the same 0.x minor line, matching npm's semver rule;
 * `>=a <b` checks both bounds. Anything outside these forms fails closed.
 */
function satisfiesRange(installed: string, required: string): boolean {
  const actual = versionOf(installed);
  if (!actual) return false;
  const parts = required.split("||").map((part) => part.trim());
  return parts.some((part) => {
    const lower = /^>=?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(part);
    const upper = /<\s*=?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(part);
    const caret = /^\^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(part);
    if (caret) {
      const major = Number(caret[1]);
      const minor = caret[2] === undefined ? null : Number(caret[2]);
      if (major !== actual.major) return false;
      if (major === 0 && minor !== null) return actual.minor === minor;
      return true;
    }
    if (lower) {
      const floor = {
        major: Number(lower[1]),
        minor: lower[2] === undefined ? 0 : Number(lower[2]),
        patch: lower[3] === undefined ? 0 : Number(lower[3]),
      };
      const atLeast =
        actual.major > floor.major ||
        (actual.major === floor.major &&
          (actual.minor > floor.minor || (actual.minor === floor.minor && actual.patch >= floor.patch)));
      if (!atLeast) return false;
      if (upper) {
        const ceiling = {
          major: Number(upper[1]),
          minor: upper[2] === undefined ? 0 : Number(upper[2]),
          patch: upper[3] === undefined ? 0 : Number(upper[3]),
        };
        return (
          actual.major < ceiling.major ||
          (actual.major === ceiling.major &&
            (actual.minor < ceiling.minor || (actual.minor === ceiling.minor && actual.patch < ceiling.patch)))
        );
      }
      return true;
    }
    const exact = versionOf(part);
    return Boolean(exact && exact.major === actual.major && exact.minor === actual.minor && exact.patch === actual.patch);
  });
}

function lockfileFor(files: readonly { path: string; content: string }[]): { present: boolean; content: string | null } {
  const preferred = files.find((file) => file.path === "package-lock.json");
  if (preferred) return { present: true, content: preferred.content };
  const npmShrinkwrap = files.find((file) => file.path === "npm-shrinkwrap.json");
  if (npmShrinkwrap) return { present: true, content: npmShrinkwrap.content };
  return { present: false, content: null };
}

function lockfileHasPackage(content: string | null, name: string): boolean {
  if (!content) return false;
  return content.includes(`"node_modules/${name}"`) || content.includes(`"${name}":`);
}

/**
 * A transitive lockfile entry is not a declared dependency. Installing a 3D
 * package that is only present transitively would leave the generated manifest
 * without a direct declaration, so it must be added explicitly instead.
 */
function declaredVersion(
  manifest: { dependencies: Record<string, string>; devDependencies: Record<string, string> },
  name: string,
): string | null {
  return manifest.dependencies[name] ?? manifest.devDependencies[name] ?? null;
}

/**
 * Produce an additive dependency patch for the customer project.
 * Existing compatible packages are reused; incompatible versions are reported
 * rather than silently overwritten. Non-registry specs are refused.
 */
export function plan3DDependencies(
  files: readonly { path: string; content: string }[],
): DependencyPlan {
  const parsed = parsePackageManifest(files);
  if (!parsed.ok) {
    // `strict: false` disables discriminated-union narrowing on `ok`, so read
    // the failure fields through an explicit cast instead.
    const problem = parsed as { code: string; summary: string };
    return {
      ok: false,
      reason: `${problem.code}: ${problem.summary}`,
      decisions: [],
      manifestContent: null,
      lockfilePresent: false,
      packageManager: null,
      added: [],
    };
  }
  const manifest = parsed.manifest;
  const unsafe = dependencySourceProblems({
    dependencies: manifest.dependencies,
    devDependencies: manifest.devDependencies,
  });
  if (unsafe.length > 0) {
    return {
      ok: false,
      reason: `Non-registry dependency sources are not allowed in the isolated runtime: ${unsafe.join(", ")}.`,
      decisions: [],
      manifestContent: null,
      lockfilePresent: false,
      packageManager: manifest.packageManager,
      added: [],
    };
  }

  const lockfile = lockfileFor(files);
  const reactVersion = manifest.dependencies.react ?? manifest.devDependencies.react ?? "19.3.1";
  const reactDomVersion = manifest.dependencies["react-dom"] ?? manifest.devDependencies["react-dom"] ?? reactVersion;
  const decisions: DependencyDecision[] = [];
  const additions: Record<string, string> = {};

  for (const required of REQUIRED_3D_PACKAGES) {
    const installed =
      declaredVersion(manifest, required.name) ??
      (lockfileHasPackage(lockfile.content, required.name) ? required.version : null);
    if (!installed) {
      additions[required.name] = required.version;
      decisions.push({ action: "add", name: required.name, version: required.version });
      continue;
    }
    if (!satisfiesRange(installed, required.version)) {
      decisions.push({
        action: "reuse-incompatible",
        name: required.name,
        version: installed,
        reason: `Expected major compatible with ${required.version}.`,
      });
      continue;
    }
    decisions.push({ action: "reuse", name: required.name, version: installed });
  }

  if (!satisfiesRange(reactVersion, ">=19.0.0 <19.4.0") || !satisfiesRange(reactDomVersion, ">=19.0.0 <19.4.0")) {
    return {
      ok: false,
      reason: `React Three Fiber 9 requires React >=19 <19.4; this project declares ${reactVersion} / ${reactDomVersion}.`,
      decisions,
      manifestContent: null,
      lockfilePresent: lockfile.present,
      packageManager: manifest.packageManager,
      added: [],
    };
  }

  const packageFile = files.find((file) => file.path === "package.json");
  if (!packageFile) {
    return {
      ok: false,
      reason: "package.json is missing.",
      decisions,
      manifestContent: null,
      lockfilePresent: lockfile.present,
      packageManager: manifest.packageManager,
      added: [],
    };
  }
  let parsedOriginal: Record<string, unknown>;
  try {
    parsedOriginal = JSON.parse(packageFile.content) as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      reason: "package.json is not valid JSON.",
      decisions,
      manifestContent: null,
      lockfilePresent: lockfile.present,
      packageManager: manifest.packageManager,
      added: [],
    };
  }
  const dependencies = { ...(parsedOriginal.dependencies as Record<string, string> | undefined ?? {}) };
  for (const [name, version] of Object.entries(additions)) dependencies[name] = version;
  const manifestContent = `${JSON.stringify({ ...parsedOriginal, dependencies: Object.fromEntries(Object.entries(dependencies).sort()) }, null, 2)}\n`;

  return {
    ok: true,
    decisions,
    manifestContent,
    lockfilePresent: lockfile.present,
    packageManager: manifest.packageManager,
    added: Object.keys(additions).sort(),
  };
}
