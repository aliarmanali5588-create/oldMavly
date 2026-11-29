/**
 * ═══ PROJECT INVENTORY — WHAT THIS PROJECT ACTUALLY IS ═══════════════════════
 *
 * Everything else in Layer C is derived from this module's output. It answers
 * four questions deterministically, from the project's own saved files:
 *
 *   1. Which files are real source, and which are noise?
 *   2. What KIND of file is each one (route, component, service, migration, ...)?
 *   3. What is this project (framework, language, runtime, dependencies)?
 *   4. Which version of the project was this analysis taken from?
 *
 * ═══⚠️ IT DOES NOT READ A DATABASE, A MODEL OR THE NETWORK ══════════════════
 *
 * The caller supplies the files it already read. That is deliberate: the
 * existing `loadEngineeringContext` already reads the authoritative file set and
 * already hashes it. A second reader would be a second source of truth, and the
 * two would disagree the first time a file changed mid-run.
 *
 * ═══⚠️ EXCLUSION IS A SECURITY BOUNDARY, NOT TIDINESS ═══════════════════════
 *
 * `node_modules`, build output and lockfiles are excluded because analysing them
 * is expensive and meaningless. But `.env*`, key material and credential files
 * are excluded for a harder reason: their CONTENT must never reach a prompt, a
 * log line or a context document. This module never reads content for those
 * paths — it records the path as excluded and moves on.
 *
 * ═══⚠️ A HASH IS EVIDENCE, NOT A CLAIM OF FRESHNESS ═════════════════════════
 *
 * `inventoryVersion` is a hash of the file set. Two inventories with the same
 * version describe the same source. It says nothing about whether that source is
 * deployed, built or correct — only that it is the same bytes.
 *
 * Pure: no I/O, no clock, no model.
 */

import { createHash } from "node:crypto";

export const PROJECT_INVENTORY_VERSION = 1 as const;

/** What a file is for. Used by retrieval to pick role-relevant evidence. */
export const FILE_ROLES = [
  "route",          // an API handler or a page route
  "page",           // a rendered page
  "component",      // a UI component
  "service",        // server-side logic
  "data-access",    // database access layer
  "migration",      // a SQL migration
  "schema",         // a schema/type definition
  "config",         // build/runtime configuration
  "style",          // CSS / theme
  "test",           // a test file
  "documentation",  // README, docs
  "asset",          // image, font, static file
  "other",
] as const;
export type FileRole = (typeof FILE_ROLES)[number];

export function isFileRole(value: unknown): value is FileRole {
  return typeof value === "string" && (FILE_ROLES as readonly string[]).includes(value);
}

/**
 * Why a path was left out of the inventory.
 *
 * ⚠️ `secret` IS SEPARATE FROM `noise` ON PURPOSE. Both are excluded from
 * analysis, but only one is a security decision, and an operator reading the
 * exclusion list needs to be able to tell them apart.
 */
export const EXCLUSION_REASONS = [
  "secret",
  "dependency",
  "build_output",
  "cache",
  "lockfile",
  "binary",
  "too_large",
] as const;
export type ExclusionReason = (typeof EXCLUSION_REASONS)[number];

export interface ExcludedPath {
  path: string;
  reason: ExclusionReason;
}

export interface InventoryFile {
  path: string;
  /** SHA-256 of the content, lowercase hex. */
  hash: string;
  /** UTF-8 byte length of the content. */
  bytes: number;
  role: FileRole;
  /** The file's extension without the dot, lowercased. Empty for none. */
  extension: string;
  /** How many lines the file has, for cost estimation. */
  lines: number;
}

export interface ProjectMetadata {
  projectId: string;
  /** The framework the file set implies, or null when it cannot be determined. */
  framework: string | null;
  language: string | null;
  runtime: string | null;
  /** Declared package dependencies, names only. Never a version range body. */
  dependencies: string[];
  /** True when a package manifest was found and parsed. */
  hasManifest: boolean;
}

export interface ProjectInventory {
  schemaVersion: typeof PROJECT_INVENTORY_VERSION;
  projectId: string;
  /** Hash of the whole file set: same version means same source. */
  inventoryVersion: string;
  metadata: ProjectMetadata;
  files: InventoryFile[];
  excluded: ExcludedPath[];
  /** Counts by role, for cost and coverage reporting. */
  roleCounts: Partial<Record<FileRole, number>>;
  totalBytes: number;
  notes: string[];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * EXCLUSION RULES
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ SECRETS ARE MATCHED FIRST AND BY NAME. A `.env` file must be excluded even
 * if it is 40 bytes and looks like configuration, because its content is the one
 * thing that must never be summarised into a context document.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  /(^|\/)\.env(\.|$)/i,
  /(^|\/)\.env$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /(^|\/)id_rsa/i,
  /(^|\/)id_ed25519/i,
  /(^|\/)\.npmrc$/i,
  /(^|\/)\.netrc$/i,
  /(^|\/)secrets?\.(json|ya?ml|toml)$/i,
  /(^|\/)credentials?\.(json|ya?ml|toml)$/i,
];

const NOISE_PATTERNS: readonly { pattern: RegExp; reason: ExclusionReason }[] = [
  { pattern: /(^|\/)node_modules\//, reason: "dependency" },
  { pattern: /(^|\/)\.next\//, reason: "build_output" },
  { pattern: /(^|\/)dist\//, reason: "build_output" },
  { pattern: /(^|\/)build\//, reason: "build_output" },
  { pattern: /(^|\/)out\//, reason: "build_output" },
  { pattern: /(^|\/)\.turbo\//, reason: "cache" },
  { pattern: /(^|\/)\.cache\//, reason: "cache" },
  { pattern: /(^|\/)coverage\//, reason: "build_output" },
  { pattern: /(^|\/)\.git\//, reason: "cache" },
  { pattern: /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/, reason: "lockfile" },
  { pattern: /\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|zip|gz|pdf)$/i, reason: "binary" },
];

/** Files above this size are not analysed; their path is still recorded. */
export const MAX_ANALYSED_BYTES = 512 * 1024;

export function exclusionReasonFor(path: string, bytes?: number): ExclusionReason | null {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(normalized)) return "secret";
  }
  for (const rule of NOISE_PATTERNS) {
    if (rule.pattern.test(normalized)) return rule.reason;
  }
  if (typeof bytes === "number" && bytes > MAX_ANALYSED_BYTES) return "too_large";
  return null;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * FILE CLASSIFICATION
 * ═══════════════════════════════════════════════════════════════════════════ */

const TEST_PATTERN = /(^|\/)(__tests__|tests?)\/|\.(test|spec)\.[cm]?[jt]sx?$/i;
const MIGRATION_PATTERN = /(^|\/)migrations?\/.*\.sql$/i;
const DOC_PATTERN = /(^|\/)(README|CHANGELOG|CONTRIBUTING|LICENSE)(\.[a-z]+)?$/i;
const STYLE_PATTERN = /\.(css|scss|sass|less)$/i;
const CONFIG_PATTERN =
  /(^|\/)(package\.json|tsconfig[^/]*\.json|next\.config\.[cm]?[jt]s|vite\.config\.[cm]?[jt]s|tailwind\.config\.[cm]?[jt]s|postcss\.config\.[cm]?[jt]s|expo\.config\.[cm]?[jt]s|app\.json|app\.config\.[cm]?[jt]s|gradle[^/]*|settings\.gradle\.kts|build\.gradle\.kts|AndroidManifest\.xml|\.eslintrc[^/]*|\.prettierrc[^/]*)$/i;

const API_ROUTE_PATTERN = /(^|\/)(app|pages)\/.*\/(route|api)\.[cm]?[jt]s$/i;
const API_LEGACY_PATTERN = /(^|\/)pages\/api\/.*\.[cm]?[jt]s$/i;
const PAGE_PATTERN = /(^|\/)(app|pages)\/.*\/(page|layout|template|loading|error|not-found)\.[cm]?[jt]sx?$/i;

const DATA_ACCESS_PATTERN = /(^|\/)(db|database|supabase|queries|repositories)\//i;
const SERVICE_PATTERN = /(^|\/)(services?|server|lib\/server|api-lib)\//i;
const COMPONENT_PATTERN = /(^|\/)(components?|ui|views|screens)\//i;

/**
 * Role classification, most specific first.
 *
 * ⚠️ ORDER IS THE ALGORITHM. A test file under `app/api/**` is a TEST, not a
 * route: if the route rule ran first it would be inventoried as an API contract
 * and the project would appear to expose an endpoint it does not.
 */
export function classifyFileRole(path: string): FileRole {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");

  if (TEST_PATTERN.test(normalized)) return "test";
  if (MIGRATION_PATTERN.test(normalized)) return "migration";
  if (DOC_PATTERN.test(normalized)) return "documentation";
  if (API_ROUTE_PATTERN.test(normalized) || API_LEGACY_PATTERN.test(normalized)) return "route";
  if (PAGE_PATTERN.test(normalized)) return "page";
  if (STYLE_PATTERN.test(normalized)) return "style";
  if (CONFIG_PATTERN.test(normalized)) return "config";
  if (DATA_ACCESS_PATTERN.test(normalized)) return "data-access";
  if (SERVICE_PATTERN.test(normalized)) return "service";
  if (COMPONENT_PATTERN.test(normalized)) return "component";
  if (/\.(sql|prisma)$/i.test(normalized)) return "schema";
  if (/\.d\.ts$/i.test(normalized)) return "schema";
  return "other";
}

function extensionOf(path: string): string {
  const match = /\.([A-Za-z0-9]+)$/.exec(path);
  return match ? match[1]!.toLowerCase() : "";
}

/* ═══════════════════════════════════════════════════════════════════════════
 * METADATA DERIVATION
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Framework detection from the file set, not from a config value.
 *
 * ⚠️ IT REPORTS `null` WHEN IT CANNOT TELL. Guessing "next" because a project has
 * a `src/app` folder would mislabel a Vite app that happens to use that name, and
 * every downstream extractor would then apply the wrong rules.
 */
export function detectFramework(paths: readonly string[]): string | null {
  const has = (pattern: RegExp): boolean => paths.some((path) => pattern.test(path));

  if (has(/(^|\/)next\.config\.[cm]?[jt]s$/i) || has(/(^|\/)app\/.*\/page\.[cm]?[jt]sx?$/i)) {
    return "next";
  }
  if (has(/(^|\/)expo\.config\.[cm]?[jt]s$/i) || has(/(^|\/)app\.json$/i) && has(/(^|\/)App\.[cm]?[jt]sx?$/i)) {
    return "expo";
  }
  if (has(/(^|\/)vite\.config\.[cm]?[jt]s$/i)) return "vite";
  if (has(/(^|\/)AndroidManifest\.xml$/i)) return "android";
  if (has(/(^|\/)package\.json$/i)) return "node";
  return null;
}

export function detectLanguage(paths: readonly string[]): string | null {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const extension = extensionOf(path);
    const language =
      extension === "ts" || extension === "tsx" ? "typescript"
      : extension === "js" || extension === "jsx" || extension === "mjs" || extension === "cjs" ? "javascript"
      : extension === "sql" ? "sql"
      : extension === "css" || extension === "scss" || extension === "sass" || extension === "less" ? "css"
      : null;
    if (language) counts.set(language, (counts.get(language) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [language, count] of counts) {
    if (count > bestCount) {
      best = language;
      bestCount = count;
    }
  }
  return best;
}

/**
 * Declared dependency NAMES from a package manifest.
 *
 * ⚠️ NAMES ONLY, NEVER VERSION RANGES. A version range is noise in a prompt and
 * a range like `"^1.0.0"` tells an agent nothing it can act on. The name is what
 * matters: "this project uses razorpay" is the fact worth carrying.
 */
export function parseManifestDependencies(content: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const manifest = parsed as Record<string, unknown>;
  const names = new Set<string>();
  for (const key of ["dependencies", "devDependencies", "peerDependencies"]) {
    const block = manifest[key];
    if (!block || typeof block !== "object") continue;
    for (const name of Object.keys(block as Record<string, unknown>)) {
      if (name.length > 0 && name.length <= 120) names.add(name);
    }
  }
  return [...names].sort().slice(0, 200);
}

/* ═══════════════════════════════════════════════════════════════════════════
 * INVENTORY CONSTRUCTION
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface InventoryInput {
  projectId: string;
  files: readonly { path: string; content: string }[];
}

/**
 * Build the inventory.
 *
 * ⚠️ THE VERSION HASH USES SORTED PATHS AND A NUL SEPARATOR, matching
 * `hashSource` in `mavly/source-hash.ts`. Two inventories of the same source
 * must produce the same version regardless of the order the files arrived in,
 * and a path/content boundary must be unambiguous.
 */
export function buildProjectInventory(input: InventoryInput): ProjectInventory {
  const notes: string[] = [];
  const files: InventoryFile[] = [];
  const excluded: ExcludedPath[] = [];
  const roleCounts: Partial<Record<FileRole, number>> = {};
  let totalBytes = 0;

  const ordered = [...input.files].sort((a, b) => a.path.localeCompare(b.path));

  for (const file of ordered) {
    const path = file.path.replace(/\\/g, "/").replace(/^\.\//, "");
    const bytes = Buffer.byteLength(file.content, "utf8");
    const reason = exclusionReasonFor(path, bytes);
    if (reason) {
      /**
       * ⚠️ THE CONTENT IS NEVER TOUCHED FOR AN EXCLUDED PATH. Not hashed, not
       * counted, not summarised. For a secret that is the whole point; for a
       * binary it is simply wasted work.
       */
      excluded.push({ path, reason });
      continue;
    }

    const role = classifyFileRole(path);
    const hash = createHash("sha256").update(file.content, "utf8").digest("hex");
    const lines = file.content.length === 0 ? 0 : file.content.split("\n").length;

    files.push({ path, hash, bytes, role, extension: extensionOf(path), lines });
    roleCounts[role] = (roleCounts[role] ?? 0) + 1;
    totalBytes += bytes;
  }

  const versionHash = createHash("sha256");
  for (const file of files) {
    versionHash.update(file.path);
    versionHash.update("\u0000");
    versionHash.update(file.hash);
    versionHash.update("\u0000");
  }

  const paths = files.map((file) => file.path);
  const manifest = ordered.find((file) => /(^|\/)package\.json$/.test(file.path));
  const dependencies = manifest ? parseManifestDependencies(manifest.content) : [];
  if (!manifest) notes.push("no_package_manifest");

  const metadata: ProjectMetadata = {
    projectId: input.projectId,
    framework: detectFramework(paths),
    language: detectLanguage(paths),
    runtime: dependencies.includes("next") ? "node" : dependencies.includes("expo") ? "react-native" : null,
    dependencies,
    hasManifest: manifest !== undefined,
  };
  if (!metadata.framework) notes.push("framework_not_determined");

  const secretCount = excluded.filter((entry) => entry.reason === "secret").length;
  if (secretCount > 0) notes.push(`secret_paths_excluded=${secretCount}`);

  return {
    schemaVersion: PROJECT_INVENTORY_VERSION,
    projectId: input.projectId,
    inventoryVersion: versionHash.digest("hex"),
    metadata,
    files,
    excluded,
    roleCounts,
    totalBytes,
    notes,
  };
}

/** Files of one or more roles, in path order. */
export function filesByRole(
  inventory: ProjectInventory,
  roles: readonly FileRole[],
): InventoryFile[] {
  const wanted = new Set(roles);
  return inventory.files.filter((file) => wanted.has(file.role));
}

/** A single file's record, or null. */
export function inventoryFile(inventory: ProjectInventory, path: string): InventoryFile | null {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  return inventory.files.find((file) => file.path === normalized) ?? null;
}

/**
 * Whether two inventories describe the same source.
 *
 * ⚠️ THIS IS THE ONLY FRESHNESS TEST THAT IS ACTUALLY RELIABLE. Comparing
 * timestamps is not: a file can be rewritten with identical content, and a clock
 * can move backwards. The version hash answers the real question.
 */
export function sameSource(a: ProjectInventory, b: ProjectInventory): boolean {
  return a.inventoryVersion === b.inventoryVersion;
}

/** Paths added, removed or changed between two inventories. */
export function inventoryDiff(
  previous: ProjectInventory,
  next: ProjectInventory,
): { added: string[]; removed: string[]; changed: string[]; unchanged: string[] } {
  const before = new Map(previous.files.map((file) => [file.path, file.hash]));
  const after = new Map(next.files.map((file) => [file.path, file.hash]));

  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];

  for (const [path, hash] of after) {
    const prior = before.get(path);
    if (prior === undefined) added.push(path);
    else if (prior !== hash) changed.push(path);
    else unchanged.push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) removed.push(path);
  }

  return {
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort(),
    unchanged: unchanged.sort(),
  };
}
