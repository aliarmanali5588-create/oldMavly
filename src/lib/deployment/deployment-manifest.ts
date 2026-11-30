/**
 * ═══ DEPLOYMENT MANIFEST ════════════════════════════════════════════════════
 *
 * The immutable description of what a deployment deploys.
 *
 * ── WHY A MANIFEST AND NOT JUST A COMMIT SHA ────────────────────────────────
 *
 * The commit SHA already binds a deployment to exact source. The manifest adds what
 * the SHA cannot say on its own: which framework Mavly built with, which commands
 * it ran, which environment the deployment targets, and a hash of the file set as
 * Mavly saw it. That is what makes a deployment auditable after the fact — "we
 * deployed commit abc123 with the next-app-router profile into production" is a
 * verifiable claim; "we deployed abc123" is not.
 *
 * ── IMMUTABILITY ────────────────────────────────────────────────────────────
 *
 * A manifest is computed once, at the moment the source snapshot is taken, and is
 * never recomputed for an existing deployment. If the source changes, that is a new
 * deployment with a new manifest. Recomputing would let a recorded deployment
 * silently describe different source than it actually built.
 */

import { createHash } from "node:crypto";

export interface DeploymentManifest {
  /** Manifest format version. Bumped only for an incompatible shape change. */
  version: 1;
  /** The Mavly project. */
  projectId: string;
  /** The environment this deployment targets. */
  environment: string;
  /** The framework Mavly built with. */
  framework: string;
  buildCommand: string;
  startCommand: string;
  /**
   * SHA-256 over the sorted `path\0sha256(content)` pairs of the deployed file set.
   *
   * This is Mavly's own fingerprint of the source it handed the provider. It is
   * independent of the git commit, so a mismatch between the two is evidence that
   * something changed in between — which is exactly what it is for.
   */
  sourceHash: string;
  /** How many files the deployment contains. */
  fileCount: number;
  /** Total bytes across those files. */
  totalBytes: number;
  /** The git commit the provider was asked to deploy, when known. */
  sourceRevision: string | null;
  /** When the manifest was computed. */
  createdAt: string;
}

export interface ManifestInput {
  projectId: string;
  environment: string;
  framework: string;
  buildCommand: string;
  startCommand: string;
  files: ReadonlyArray<{ path: string; content: string }>;
  sourceRevision?: string | null;
  now?: () => number;
}

/**
 * Compute the source hash.
 *
 * Sorted by path so the hash is independent of directory-walk order, and each entry
 * is `path\0sha256(content)` so a rename changes the hash even when the bytes are
 * identical.
 */
export function computeSourceHash(
  files: ReadonlyArray<{ path: string; content: string }>,
): string {
  const hash = createHash("sha256");
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const file of sorted) {
    const contentHash = createHash("sha256").update(file.content, "utf8").digest("hex");
    hash.update(`${file.path}\0${contentHash}\n`, "utf8");
  }
  return hash.digest("hex");
}

/** Build an immutable manifest for one deployment. */
export function buildDeploymentManifest(input: ManifestInput): DeploymentManifest {
  const now = input.now ?? Date.now;
  return {
    version: 1,
    projectId: input.projectId,
    environment: input.environment,
    framework: input.framework,
    buildCommand: input.buildCommand,
    startCommand: input.startCommand,
    sourceHash: computeSourceHash(input.files),
    fileCount: input.files.length,
    totalBytes: input.files.reduce(
      (total, file) => total + Buffer.byteLength(file.content, "utf8"),
      0,
    ),
    sourceRevision: input.sourceRevision ?? null,
    createdAt: new Date(now()).toISOString(),
  };
}

/**
 * Validate a manifest read back from storage.
 *
 * A stored manifest is data, and data can be wrong. This refuses a shape the rest of
 * the system cannot rely on rather than trusting it.
 */
export function isDeploymentManifest(value: unknown): value is DeploymentManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const manifest = value as Record<string, unknown>;
  return (
    manifest.version === 1 &&
    typeof manifest.projectId === "string" &&
    manifest.projectId.length > 0 &&
    typeof manifest.environment === "string" &&
    typeof manifest.framework === "string" &&
    typeof manifest.buildCommand === "string" &&
    typeof manifest.startCommand === "string" &&
    typeof manifest.sourceHash === "string" &&
    /^[a-f0-9]{64}$/.test(manifest.sourceHash) &&
    typeof manifest.fileCount === "number" &&
    Number.isFinite(manifest.fileCount) &&
    typeof manifest.totalBytes === "number" &&
    Number.isFinite(manifest.totalBytes) &&
    (manifest.sourceRevision === null || typeof manifest.sourceRevision === "string") &&
    typeof manifest.createdAt === "string"
  );
}

/**
 * Compare a stored manifest against freshly-read source.
 *
 * Used by redeploy: if the source on disk no longer matches the manifest the
 * deployment recorded, a "redeploy" would deploy something different from what the
 * user is looking at. That is reported, not silently accepted.
 */
export function manifestMatchesSource(
  manifest: DeploymentManifest,
  files: ReadonlyArray<{ path: string; content: string }>,
): { matches: boolean; reason: string | null } {
  const hash = computeSourceHash(files);
  if (hash === manifest.sourceHash) {
    return { matches: true, reason: null };
  }
  return {
    matches: false,
    reason:
      "The project source has changed since this deployment was built, so redeploying it would not deploy what you are looking at. Publish a new deployment instead.",
  };
}
