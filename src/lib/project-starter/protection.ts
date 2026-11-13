/**
 * ═══ STARTER CONFIGURATION PROTECTION — SERVER-SIDE, DETERMINISTIC ═══════════
 *
 * A starter owns the project's toolchain. A model may add a dependency, but it
 * may not replace the framework configuration with its own copy: that is how a
 * Next.js project becomes a half-Vite project, an Expo project loses its Metro
 * web bundler, a manifest loses its build script (and the verification contract
 * with it), or a lockfile/workspaces block appears that the runtime cannot
 * install.
 *
 * The rules, per starter profile:
 *
 *   website  · `package.json`       — keep the persisted manifest, merge only
 *              dependency entries the model added. Core toolchain versions and
 *              scripts are never taken from the model.
 *            · `tsconfig.json`      — keep the persisted content.
 *            · `next.config.ts`     — keep the persisted content.
 *            · `postcss.config.mjs` — keep the persisted content.
 *
 *   mobile   · `package.json`       — the same dependency-only merge, with the
 *              Expo/React Native core versions protected.
 *            · `app.json`           — keep the persisted Expo configuration.
 *            · `babel.config.js`    — keep the persisted Babel configuration.
 *
 * A managed path is also removed from a planned deletion list: a model that
 * decides to "clean up" the manifest would otherwise take the toolchain with it.
 *
 * This module is PURE so the merge and the refusal are testable without a
 * database, a provider or a browser.
 */

import {
  STARTER_CORE_DEPENDENCIES,
  coreDependenciesFor,
  managedConfigPathsFor,
  starterFileFor,
  type StarterProfile,
} from "./starter";

export interface ProtectionFile {
  path: string;
  content: string;
}

export type ProtectionProfile = "website" | "expo" | "android";

export interface ProtectBatchInput {
  profile: ProtectionProfile;
  /** Which starter seeded this project, or null for a non-starter project. */
  starterProfile: StarterProfile | null;
  /** Files persisted before this run (the same baseline the model was given). */
  existingFiles: readonly ProtectionFile[];
  /** Files this run already persisted, so a later batch sees the merged state. */
  generatedSoFar: ReadonlyMap<string, string>;
  /** The batch the model returned. */
  files: readonly ProtectionFile[];
}

export interface ProtectBatchResult {
  files: ProtectionFile[];
  /** Short, user-safe statements about what Mavly preserved. Deduplicated by the caller. */
  notes: string[];
}

function isManagedConfig(profile: StarterProfile, path: string): boolean {
  return managedConfigPathsFor(profile).includes(path);
}

/**
 * The starter profile protection should use, or null.
 *
 * Protection applies only when the starter profile and the generation profile
 * describe the same project type: a website starter is protected for a website
 * run, a mobile starter for an Expo run. Android never uses a starter.
 */
function effectiveStarterProfile(input: {
  profile: ProtectionProfile;
  starterProfile: StarterProfile | null;
}): StarterProfile | null {
  if (input.starterProfile === "website") {
    return input.profile === "website" ? "website" : null;
  }
  if (input.starterProfile === "mobile") {
    return input.profile === "expo" ? "mobile" : null;
  }
  return null;
}

function parseObject(content: string | null | undefined): Record<string, unknown> | null {
  if (typeof content !== "string" || !content.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function stringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [name, spec] of Object.entries(value as Record<string, unknown>)) {
    if (typeof spec === "string" && spec.trim()) out[name] = spec.trim();
  }
  return out;
}

function sortedRecord(value: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.keys(value).sort()) out[name] = value[name];
  return out;
}

export interface ManifestMergeResult {
  content: string;
  added: string[];
  /** Core entries the model tried to change; the persisted version won. */
  kept: string[];
}

/**
 * Merge a model-authored manifest into the persisted one.
 *
 * ⚠️ ONLY `dependencies` AND `devDependencies` ARE READ FROM THE MODEL. Scripts,
 * workspaces, packageManager, engines, overrides and resolutions are never taken
 * from generated text — the runtime and verification contracts depend on them.
 * A dependency the starter/platform owns keeps its persisted version.
 */
export function mergeStarterManifest(
  persistedContent: string,
  modelContent: string,
  coreDependencies: readonly string[] = STARTER_CORE_DEPENDENCIES,
): ManifestMergeResult {
  const persisted = parseObject(persistedContent);
  const model = parseObject(modelContent);
  if (!model) {
    return { content: persistedContent, added: [], kept: [] };
  }

  const core = new Set<string>(coreDependencies);
  const base: Record<string, unknown> = persisted ? { ...persisted } : {};
  const baseDependencies = stringRecord(base.dependencies);
  const baseDevDependencies = stringRecord(base.devDependencies);
  const modelDependencies = stringRecord(model.dependencies);
  const modelDevDependencies = stringRecord(model.devDependencies);

  const added: string[] = [];
  const kept: string[] = [];

  const mergedDependencies: Record<string, string> = { ...baseDependencies };
  for (const [name, spec] of Object.entries(modelDependencies)) {
    /**
     * ⚠️ A CORE DEPENDENCY IS NEVER ADDED OR CHANGED FROM GENERATED TEXT. Moving
     * `next` (or `expo`) into devDependencies, or downgrading React, would break
     * the build and the runtime contract; only the persisted manifest decides
     * where and at which version the toolchain lives.
     */
    if (core.has(name)) {
      if (baseDependencies[name] && baseDependencies[name] !== spec) kept.push(name);
      continue;
    }
    if (mergedDependencies[name] !== spec) added.push(name);
    mergedDependencies[name] = spec;
  }

  const mergedDevDependencies: Record<string, string> = { ...baseDevDependencies };
  for (const [name, spec] of Object.entries(modelDevDependencies)) {
    if (core.has(name)) {
      if (baseDevDependencies[name] && baseDevDependencies[name] !== spec) kept.push(name);
      continue;
    }
    if (mergedDevDependencies[name] !== spec) added.push(name);
    mergedDevDependencies[name] = spec;
  }

  if (Object.keys(mergedDependencies).length > 0) {
    base.dependencies = sortedRecord(mergedDependencies);
  }
  if (Object.keys(mergedDevDependencies).length > 0) {
    base.devDependencies = sortedRecord(mergedDevDependencies);
  }

  return {
    content: `${JSON.stringify(base, null, 2)}\n`,
    added: [...new Set(added)].sort(),
    kept: [...new Set(kept)].sort(),
  };
}

function currentContentFor(
  path: string,
  input: ProtectBatchInput,
  starterProfile: StarterProfile,
): string | null {
  const generated = input.generatedSoFar.get(path);
  if (typeof generated === "string") return generated;
  const persisted = input.existingFiles.find((file) => file.path === path);
  if (persisted) return persisted.content;
  const starter = starterFileFor(starterProfile, path);
  return starter ? starter.content : null;
}

/**
 * Apply starter configuration protection to one validated batch.
 *
 * It never throws and never drops an unrelated file. A managed path is replaced
 * with the persisted content (or the starter's), and the reason is returned as a
 * note rather than being hidden.
 */
export function protectStarterBatchFiles(input: ProtectBatchInput): ProtectBatchResult {
  const starterProfile = effectiveStarterProfile(input);
  if (!starterProfile) {
    return { files: input.files.map((file) => ({ ...file })), notes: [] };
  }

  const files: ProtectionFile[] = [];
  const notes: string[] = [];

  for (const file of input.files) {
    if (!isManagedConfig(starterProfile, file.path)) {
      files.push({ ...file });
      continue;
    }

    const current = currentContentFor(file.path, input, starterProfile);

    if (file.path === "package.json" && current) {
      const merged = mergeStarterManifest(
        current,
        file.content,
        coreDependenciesFor(starterProfile),
      );
      files.push({ path: file.path, content: merged.content });
      const details = [
        merged.added.length > 0
          ? `merged dependency addition${merged.added.length === 1 ? "" : "s"}: ${merged.added.slice(0, 8).join(", ")}`
          : "",
        merged.kept.length > 0
          ? `kept the project's version of: ${merged.kept.slice(0, 8).join(", ")}`
          : "",
      ].filter(Boolean);
      notes.push(
        details.length > 0
          ? `Mavly kept the starter package.json and ${details.join("; ")}.`
          : "Mavly kept the starter package.json; the model's copy changed no dependency the project allows it to change.",
      );
      continue;
    }

    if (!current) {
      /** No persisted or starter content exists, so there is nothing to protect. */
      files.push({ ...file });
      continue;
    }

    files.push({ path: file.path, content: current });
    notes.push(`Mavly kept its managed ${file.path}; generated source cannot replace it.`);
  }

  return { files, notes: [...new Set(notes)] };
}

/**
 * Remove managed configuration paths from a planned deletion list. A model that
 * decides to "clean up" the manifest or the config would otherwise take the
 * project's toolchain with it.
 */
export function protectStarterDeletions(input: {
  profile: ProtectionProfile;
  starterProfile: StarterProfile | null;
  deletedPaths: readonly string[];
}): { deletedPaths: string[]; blocked: string[] } {
  const starterProfile = effectiveStarterProfile(input);
  if (!starterProfile) {
    return { deletedPaths: [...input.deletedPaths], blocked: [] };
  }
  const blocked = input.deletedPaths.filter((path) =>
    isManagedConfig(starterProfile, path),
  );
  return {
    deletedPaths: input.deletedPaths.filter(
      (path) => !isManagedConfig(starterProfile, path),
    ),
    blocked,
  };
}
