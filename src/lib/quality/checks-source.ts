/**
 * ═══ LAYER D — SOURCE CONTRACT AND DEPENDENCY CHECKS ═════════════════════════
 *
 * The two checks that need no sandbox, no model and no network. They are the floor
 * of every profile because they catch the failures that make every later check
 * meaningless: a missing entry point, a broken import, a file that was never
 * written.
 *
 * ═══⚠️ IT REUSES LAYER C, IT DOES NOT RE-DERIVE ══════════════════════════════
 *
 * `buildProjectInventory` already classifies files and hashes them.
 * `buildDependencyGraph` already parses imports and — critically — already
 * distinguishes an unresolved INTERNAL specifier (`low`) from an external package
 * (`external`). Re-implementing that distinction here would give Mavly two
 * different answers to "is this import broken?", and the wrong one would win
 * whichever ran second.
 *
 * ═══⚠️ A FILE EXISTING IS NOT A CONTRACT BEING SATISFIED ═════════════════════
 *
 * This module checks structure: the entry point exists, it is not empty, the
 * manifest parses, the imports resolve. It cannot check that the page renders or
 * that the handler returns the right shape. Every result it produces says so in
 * `limitations`, because a `PASSED` here means "the skeleton is sound", and a user
 * reading it as "the app works" is the exact failure this layer exists to prevent.
 *
 * Pure. No I/O, no model calls, no clock reads.
 */

import type { QualityCheckResult, EvidenceReference, CheckStatus, Severity } from "./contracts";
import { QUALITY_CONTRACT_VERSION } from "./contracts";
import type { ProjectInventory } from "@/lib/intelligence/project-inventory";
import { buildProjectInventory, inventoryFile } from "@/lib/intelligence/project-inventory";
import type { DependencyGraph } from "@/lib/intelligence/dependency-graph";
import { buildDependencyGraph, findCycles } from "@/lib/intelligence/dependency-graph";

export const SOURCE_CHECK_VERSION = 1 as const;

export interface SourceCheckInput {
  projectId: string;
  runId: string;
  verificationAttemptId: string;
  /** The exact revision being checked. Required — a pass without one is refused. */
  projectRevision: string;
  files: readonly { path: string; content: string }[];
  /** Paths that must exist for this project type. From the generation contract. */
  requiredPaths?: readonly string[];
  /** Paths the acceptance criteria named, when the Planner produced any. */
  expectedPaths?: readonly string[];
  /** Files the run was authorized to write. Anything else is an unauthorized write. */
  authorizedPaths?: readonly string[] | null;
  now?: string;
}

/* ═══════════════════════════════════════════════════════════════════════════
 * RESULT BUILDER
 * ═══════════════════════════════════════════════════════════════════════════ */

function baseResult(input: SourceCheckInput, checkType: QualityCheckResult["checkType"]) {
  return {
    schemaVersion: QUALITY_CONTRACT_VERSION,
    checkId: `${input.verificationAttemptId}:${checkType}`,
    runId: input.runId,
    projectId: input.projectId,
    verificationAttemptId: input.verificationAttemptId,
    checkType,
    startedAt: input.now ?? null,
    completedAt: input.now ?? null,
    durationMs: 0,
    tool: "static-parser",
    commandReference: null,
    exitCode: null,
    projectRevision: input.projectRevision,
    verifiedBy: "quality-engine",
    verificationMethod: "static_source_inspection" as const,
  };
}

function evidence(input: SourceCheckInput, label: string): EvidenceReference {
  return {
    kind: "static_source_inspection",
    label,
    reference: `revision:${input.projectRevision}`,
    projectRevision: input.projectRevision,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * STAGE 1 — SOURCE CONTRACT
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface SourceContractOutcome {
  result: QualityCheckResult;
  inventory: ProjectInventory;
}

/**
 * Validate the generated source against the expected structure.
 *
 * Checks, in order of severity:
 *   - required paths exist            (critical — the app cannot start)
 *   - required paths are not empty    (critical — a stub is not an implementation)
 *   - the manifest parses             (high — nothing installs without it)
 *   - expected paths from criteria    (medium — a feature may be missing)
 *   - no unauthorized writes          (high — a generation contract breach)
 */
export function runSourceContractCheck(input: SourceCheckInput): SourceContractOutcome {
  const inventory = buildProjectInventory({
    projectId: input.projectId,
    files: input.files,
  });
  const known = new Set(input.files.map((file) => file.path));
  const base = baseResult(input, "source_contract");

  const missingRequired = (input.requiredPaths ?? []).filter((path) => !known.has(path));
  const missingExpected = (input.expectedPaths ?? []).filter((path) => !known.has(path));

  /**
   * ⚠️ EMPTY REQUIRED FILES ARE A FAILURE, NOT A WARNING. A zero-byte
   * `app/page.tsx` satisfies "the file exists" and renders nothing. That is the
   * precise gap between a written file and a working application.
   */
  const emptyRequired = (input.requiredPaths ?? []).filter((path) => {
    const file = input.files.find((candidate) => candidate.path === path);
    return file ? file.content.trim().length === 0 : false;
  });

  const manifest = input.files.find((file) => file.path === "package.json");
  let manifestProblem: string | null = null;
  if (!manifest) {
    manifestProblem = "no package.json";
  } else {
    try {
      const parsed = JSON.parse(manifest.content) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        manifestProblem = "package.json is not a JSON object";
      }
    } catch {
      manifestProblem = "package.json is not valid JSON";
    }
  }

  /**
   * ⚠️ UNAUTHORIZED WRITES ARE A CONTRACT BREACH. The generation engine is the only
   * authorized writer; a file appearing outside its declared set means something
   * else wrote to the project. That is a security finding, not a style note.
   */
  const unauthorized = input.authorizedPaths
    ? input.files
        .map((file) => file.path)
        .filter((path) => !input.authorizedPaths!.includes(path))
    : [];

  const failures: string[] = [];
  const limitations: string[] = [
    "Structure only: no file was executed, compiled or rendered.",
    "A present file is not proof that its behaviour is correct.",
  ];

  if (missingRequired.length > 0) {
    failures.push(`missing required: ${missingRequired.slice(0, 8).join(", ")}`);
  }
  if (emptyRequired.length > 0) {
    failures.push(`empty required: ${emptyRequired.slice(0, 8).join(", ")}`);
  }
  if (manifestProblem) failures.push(manifestProblem);
  if (unauthorized.length > 0) {
    failures.push(`unauthorized writes: ${unauthorized.slice(0, 8).join(", ")}`);
  }
  if (missingExpected.length > 0) {
    failures.push(`missing expected: ${missingExpected.slice(0, 8).join(", ")}`);
  }

  const status: CheckStatus = failures.length === 0 ? "PASSED" : "FAILED";
  const severity: Severity =
    missingRequired.length > 0 || emptyRequired.length > 0
      ? "critical"
      : unauthorized.length > 0 || manifestProblem
        ? "high"
        : missingExpected.length > 0
          ? "medium"
          : "info";

  return {
    inventory,
    result: {
      ...base,
      status,
      severity,
      evidence: [evidence(input, `${input.files.length} files inspected`)],
      affectedFiles: [
        ...missingRequired,
        ...emptyRequired,
        ...unauthorized,
        ...missingExpected,
      ].slice(0, 40),
      summary:
        status === "PASSED"
          ? `${input.files.length} files present; structure matches the contract.`
          : failures.join("; ").slice(0, 400),
      failureDetails: failures.length > 0 ? failures.join("\n").slice(0, 2_000) : null,
      limitations,
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * STAGE 2 — DEPENDENCY VALIDATION
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface DependencyOutcome {
  result: QualityCheckResult;
  graph: DependencyGraph;
}

/**
 * Validate that the import graph is internally consistent.
 *
 * ⚠️ THE CONFIDENCE FIELD IS THE WHOLE CHECK. Layer C's graph already tells us:
 *   - `low`      → an internal specifier that resolved to nothing. BROKEN.
 *   - `external` → a package import. Not broken; may still be undeclared.
 *   - `high`/`medium` → resolved.
 *
 * Treating `low` as `external` is the specific bug this check exists to catch: a
 * deleted file would look like a third-party package and the project would pass.
 */
export function runDependencyCheck(input: SourceCheckInput): DependencyOutcome {
  const inventory = buildProjectInventory({
    projectId: input.projectId,
    files: input.files,
  });
  const graph = buildDependencyGraph({
    files: input.files,
    inventory,
  });
  const base = baseResult(input, "dependency");

  const broken = graph.edges.filter((edge) => edge.confidence === "low");
  const external = graph.edges.filter((edge) => edge.confidence === "external");

  /**
   * ⚠️ AN UNDECLARED PACKAGE IMPORT IS A REAL DEFECT: the build fails on a fresh
   * install. It is checked against the manifest's declared dependencies, names
   * only — never a version range body.
   */
  const declared = new Set(inventory.metadata.dependencies);
  const undeclared = external.filter((edge) => {
    const name = edge.specifier.startsWith("@")
      ? edge.specifier.split("/").slice(0, 2).join("/")
      : edge.specifier.split("/")[0];
    // Node builtins and relative specifiers are never declared.
    if (!name || name.startsWith(".") || name.startsWith("node:")) return false;
    return !declared.has(name);
  });

  const cycles = findCycles(graph, 5);
  const incomplete = graph.incomplete;

  const failures: string[] = [];
  if (broken.length > 0) {
    failures.push(
      `unresolved internal imports: ${[...new Set(broken.map((edge) => edge.from))].slice(0, 8).join(", ")}`,
    );
  }
  if (undeclared.length > 0) {
    failures.push(
      `undeclared packages: ${[...new Set(undeclared.map((edge) => edge.specifier))].slice(0, 8).join(", ")}`,
    );
  }

  /**
   * ⚠️ INCOMPLETE ANALYSIS IS NOT A PASS. A file with `import(variable)` cannot be
   * fully resolved, so the graph is partial. Reporting `PASSED` would claim a
   * completeness the analysis does not have.
   */
  const limitations: string[] = [
    "Static import parsing only: runtime-resolved and aliased paths may be missed.",
  ];
  if (incomplete.length > 0) {
    limitations.push(`incomplete analysis for ${incomplete.length} file(s) with dynamic imports.`);
  }
  if (cycles.length > 0) {
    limitations.push(`${cycles.length} import cycle(s) detected; not necessarily a defect.`);
  }

  const status: CheckStatus =
    failures.length > 0 ? "FAILED" : incomplete.length > 0 ? "UNKNOWN" : "PASSED";

  return {
    graph,
    result: {
      ...base,
      status,
      severity: broken.length > 0 ? "high" : undeclared.length > 0 ? "medium" : "info",
      evidence: [evidence(input, `${graph.edges.length} import edges resolved`)],
      affectedFiles: [
        ...new Set([...broken.map((edge) => edge.from), ...undeclared.map((edge) => edge.from)]),
      ].slice(0, 40),
      summary:
        status === "PASSED"
          ? `${graph.edges.length} imports resolved; no broken internal references.`
          : status === "UNKNOWN"
            ? `Imports resolved, but ${incomplete.length} file(s) could not be fully analysed.`
            : failures.join("; ").slice(0, 400),
      failureDetails: failures.length > 0 ? failures.join("\n").slice(0, 2_000) : null,
      limitations,
    },
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * HELPERS
 * ═══════════════════════════════════════════════════════════════════════════ */

/** True when a path exists in the inventory and is not excluded. */
export function inventoryHasFile(inventory: ProjectInventory, path: string): boolean {
  return inventoryFile(inventory, path) !== null;
}
