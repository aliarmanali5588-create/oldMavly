/**
 * ═══ LAYER D — QUALITY CYCLE ORCHESTRATION ══════════════════════════════════
 *
 * One entry point that runs the deterministic checks, aggregates the state, and
 * produces a repair plan. It composes; it does not execute anything external.
 *
 * ═══⚠️ WHAT THIS MODULE DOES NOT DO ═════════════════════════════════════════
 *
 * It does not create a sandbox, run a build, start a server, open a browser, call
 * a model, write a file, or touch the database. Every one of those already exists
 * elsewhere:
 *
 *   build / runtime / health   → src/lib/sandbox/verification.ts (E2B, leased)
 *   repair generation          → src/lib/sandbox/repair.ts (existing, bounded)
 *   run state / recovery       → Layer A (recovery-coordinator.ts)
 *   agent selection / tasks    → Layer B (orchestrator.ts, task-graph.ts)
 *   project facts / freshness  → Layer C (project-intelligence.ts)
 *
 * Layer D's job is the part none of them do: decide what to check, refuse to call
 * an unexecuted check a pass, and turn a failure into an owned, bounded repair.
 *
 * ═══⚠️ THE SANDBOX CHECKS ARRIVE AS RESULTS, NOT AS CALLS ═══════════════════
 *
 * The caller runs the sandbox and hands back `QualityCheckResult` objects. That
 * keeps this module pure and testable, and it means a quality cycle cannot start a
 * sandbox by accident.
 *
 * Pure. No I/O, no model calls, no clock reads.
 */

import type { CheckType, QualityCheckResult } from "./contracts";
import { CHECK_TYPES } from "./contracts";
import type {
  ProfileSelection,
  ProfileSelectionInput,
  QualityCapabilities,
} from "./profile";
import { NO_CAPABILITIES, selectProfile } from "./profile";
import type { SourceCheckInput } from "./checks-source";
import { runDependencyCheck, runSourceContractCheck } from "./checks-source";
import type { SecurityCheckInput } from "./checks-security";
import { runSecurityCheck } from "./checks-security";
import type { QualitySummary } from "./aggregate";
import { aggregateQuality } from "./aggregate";
import type { RepairPlan } from "./repair-plan";
import { buildRepairPlan } from "./repair-plan";
import type { ProjectInventory } from "@/lib/intelligence/project-inventory";
import type { DependencyGraph } from "@/lib/intelligence/dependency-graph";

export const QUALITY_CYCLE_VERSION = 1 as const;

/* ═══════════════════════════════════════════════════════════════════════════
 * CAPABILITY DERIVATION
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ CAPABILITIES ARE DERIVED FROM THE PROJECT AND THE ENVIRONMENT, NEVER ASSUMED.
 *
 * A project with no `build` script cannot be built, and saying so is the whole
 * point. `sandboxReady` and `browserAutomation` come from real configuration the
 * caller passes in — this function does not read env vars.
 */
export function deriveCapabilities(input: {
  files: readonly { path: string; content: string }[];
  sandboxReady: boolean;
  browserAutomation: boolean;
  screenshots: boolean;
}): QualityCapabilities {
  const manifest = input.files.find((file) => file.path === "package.json");
  let hasBuild = false;
  let hasStart = false;

  if (manifest) {
    try {
      const parsed = JSON.parse(manifest.content) as {
        scripts?: Record<string, string>;
      };
      const scripts = parsed.scripts ?? {};
      hasBuild = typeof scripts.build === "string";
      hasStart = typeof scripts.dev === "string" || typeof scripts.start === "string";
    } catch {
      // An unparseable manifest supports nothing. The source-contract check will
      // report it as a failure; capability derivation must not crash on it.
    }
  }

  const hasApiSurface = input.files.some(
    (file) =>
      /^(app|src\/app)\/api\/.*\/route\.(ts|js)$/.test(file.path) ||
      /^(pages|src\/pages)\/api\/.*\.(ts|js)$/.test(file.path),
  );

  return {
    buildTooling: hasBuild && input.sandboxReady,
    runtimeStartup: hasStart && input.sandboxReady,
    apiSurface: hasApiSurface && input.sandboxReady,
    browserAutomation: input.browserAutomation,
    screenshots: input.screenshots,
    sandboxReady: input.sandboxReady,
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * CYCLE INPUT
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface QualityCycleInput {
  projectId: string;
  runId: string;
  verificationAttemptId: string;
  /** The exact revision being checked. */
  projectRevision: string;
  /** The revision the project is at now, for staleness detection. */
  currentRevision?: string | null;
  files: readonly { path: string; content: string }[];
  /** Paths that must exist for this project type. */
  requiredPaths?: readonly string[];
  /** Paths the acceptance criteria named. */
  expectedPaths?: readonly string[];
  /** Files the generation engine was authorized to write. */
  authorizedPaths?: readonly string[] | null;
  /** Profile signals. */
  profile: Omit<ProfileSelectionInput, "capabilities">;
  /** Environment capabilities. */
  environment: {
    sandboxReady: boolean;
    browserAutomation: boolean;
    screenshots: boolean;
  };
  /**
   * Results produced by the sandbox checks (build, runtime, api, browser). The
   * caller runs those and passes them in; this module never starts a sandbox.
   */
  sandboxResults?: readonly QualityCheckResult[];
  /** Defects already attempted, for duplicate-repair refusal. */
  attemptedFingerprints?: readonly string[];
  roundsCompleted?: number;
  cancelled?: boolean;
  repairing?: boolean;
  reverifying?: boolean;
  now?: string;
}

export interface QualityCycleResult {
  schemaVersion: typeof QUALITY_CYCLE_VERSION;
  selection: ProfileSelection;
  /** Deterministic checks that ran in this call. */
  deterministicResults: QualityCheckResult[];
  /** Every result considered, deterministic plus sandbox. */
  allResults: QualityCheckResult[];
  summary: QualitySummary;
  repairPlan: RepairPlan;
  inventory: ProjectInventory;
  graph: DependencyGraph;
  /** Checks the profile wanted that were not run in this call, with the reason. */
  deferred: { checkType: CheckType; reason: string }[];
  notes: string[];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * THE CYCLE
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * Run one quality cycle.
 *
 * ⚠️ THE DETERMINISTIC CHECKS ALWAYS RUN. They cost nothing, need no sandbox, and
 * they are what makes a sandbox result interpretable: a build that "passed" on a
 * project with a broken import is a build that ran on the wrong files.
 */
export function runQualityCycle(input: QualityCycleInput): QualityCycleResult {
  const notes: string[] = [];

  const capabilities = deriveCapabilities({
    files: input.files,
    sandboxReady: input.environment.sandboxReady,
    browserAutomation: input.environment.browserAutomation,
    screenshots: input.environment.screenshots,
  });

  const selection = selectProfile({ ...input.profile, capabilities });

  const sourceInput: SourceCheckInput = {
    projectId: input.projectId,
    runId: input.runId,
    verificationAttemptId: input.verificationAttemptId,
    projectRevision: input.projectRevision,
    files: input.files,
    ...(input.requiredPaths ? { requiredPaths: input.requiredPaths } : {}),
    ...(input.expectedPaths ? { expectedPaths: input.expectedPaths } : {}),
    ...(input.authorizedPaths ? { authorizedPaths: input.authorizedPaths } : {}),
    ...(input.now ? { now: input.now } : {}),
  };

  const securityInput: SecurityCheckInput = {
    projectId: input.projectId,
    runId: input.runId,
    verificationAttemptId: input.verificationAttemptId,
    projectRevision: input.projectRevision,
    files: input.files,
    ...(input.now ? { now: input.now } : {}),
  };

  const source = runSourceContractCheck(sourceInput);
  const dependency = runDependencyCheck(sourceInput);
  const security = runSecurityCheck(securityInput);

  const deterministicResults: QualityCheckResult[] = [
    source.result,
    dependency.result,
    security.result,
  ];

  const sandboxResults = [...(input.sandboxResults ?? [])];
  const allResults = [...deterministicResults, ...sandboxResults];

  /**
   * ⚠️ DEFERRED IS NOT SKIPPED. A build that the profile wanted and the sandbox
   * could run, but which this call did not produce a result for, is reported as
   * deferred so the aggregate can mark it `not_verified` rather than quietly
   * dropping it.
   */
  const produced = new Set(allResults.map((result) => result.checkType));
  const deferred: { checkType: CheckType; reason: string }[] = [];
  for (const planned of selection.planned) {
    if (produced.has(planned.checkType)) continue;
    deferred.push({
      checkType: planned.checkType,
      reason: "no_result_supplied_by_caller",
    });
  }

  const summary = aggregateQuality({
    projectId: input.projectId,
    runId: input.runId,
    verificationAttemptId: input.verificationAttemptId,
    projectRevision: input.projectRevision,
    ...(input.currentRevision !== undefined ? { currentRevision: input.currentRevision } : {}),
    results: allResults,
    selection,
    ...(input.cancelled !== undefined ? { cancelled: input.cancelled } : {}),
    ...(input.repairing !== undefined ? { repairing: input.repairing } : {}),
    ...(input.reverifying !== undefined ? { reverifying: input.reverifying } : {}),
  });

  const repairPlan = buildRepairPlan({
    runId: input.runId,
    verificationAttemptId: input.verificationAttemptId,
    projectRevision: input.projectRevision,
    results: allResults,
    authorizedPaths: input.authorizedPaths ?? input.files.map((file) => file.path),
    ...(input.attemptedFingerprints ? { attemptedFingerprints: input.attemptedFingerprints } : {}),
    ...(input.roundsCompleted !== undefined ? { roundsCompleted: input.roundsCompleted } : {}),
  });

  if (deferred.length > 0) {
    notes.push(`deferred_checks=${deferred.map((entry) => entry.checkType).join(",")}`);
  }
  if (summary.rejectedResults.length > 0) {
    notes.push(`rejected_results=${summary.rejectedResults.length}`);
  }
  if (input.files.length === 0) {
    notes.push("no_files_to_check");
  }

  return {
    schemaVersion: QUALITY_CYCLE_VERSION,
    selection,
    deterministicResults,
    allResults,
    summary,
    repairPlan,
    inventory: source.inventory,
    graph: dependency.graph,
    deferred,
    notes: [...new Set(notes)].sort(),
  };
}

/* ═══════════════════════════════════════════════════════════════════════════
 * LAYER C INVALIDATION SEAM
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * ⚠️ A REPAIR INVALIDATES PROJECT MEMORY, AND ONLY THE AFFECTED PART.
 *
 * Layer C's `planIncrementalUpdate` already maps changed paths to the artefacts
 * they invalidate. This function is the seam: it takes the paths a repair touched
 * and returns what must be re-derived. It does not re-derive anything itself, and
 * it does not touch the database — `markStaleMemory` in
 * `intelligence/project-memory-store.ts` does that, and it is the caller's job.
 */
export function pathsToInvalidate(plan: RepairPlan): string[] {
  return [...new Set(plan.tasks.flatMap((task) => task.ownedPaths))].sort();
}

/**
 * Whether a quality outcome should refresh project memory.
 *
 * ⚠️ ONLY A PASSING OR REPAIRED REVISION IS WORTH REMEMBERING. Writing memory from
 * a failed cycle would record facts about code that is about to be replaced.
 */
export function shouldRefreshMemory(summary: QualitySummary): boolean {
  return summary.state === "verified" || summary.state === "verified_with_warnings";
}

/** The default capability set, exported so a caller can be explicit about "none". */
export const DEFAULT_CAPABILITIES = NO_CAPABILITIES;

/** The check types this layer can produce without a sandbox. */
export const DETERMINISTIC_CHECK_TYPES: readonly CheckType[] = [
  "source_contract",
  "dependency",
  "security",
];

/** Every check type the layer knows about, for reporting completeness. */
export const ALL_CHECK_TYPES = CHECK_TYPES;
