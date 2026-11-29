/**
 * ═══ LAYER D — ADAPTIVE QUALITY PROFILES ═════════════════════════════════════
 *
 * Which checks should run for THIS project and THIS change.
 *
 * ═══⚠️ THE HARD PROBLEM IS NOT SELECTING CHECKS. IT IS NOT LYING ABOUT THEM. ══
 *
 * Three different things can stop a check from running, and they mean completely
 * different things to a user:
 *
 *   - the project cannot support it       → NOT_SUPPORTED  ("no build tooling")
 *   - the check is applicable but off     → SKIPPED        ("not in this profile")
 *   - it was selected but never executed  → NOT_RUN        ("the sandbox was busy")
 *
 * A profile decides what is *wanted*. Capability decides what is *possible*. A
 * check is only ever planned when both agree, and when they disagree the reason is
 * recorded rather than the check silently vanishing.
 *
 * ═══⚠️ MANDATORY CHECKS CANNOT BE PROFILE-SHOPPED AWAY ═══════════════════════
 *
 * Security and source-contract checks are mandatory at every profile level. A
 * caller cannot ask for "minimal" and get a report that never looked for a leaked
 * API key. `mandatoryChecks` is applied after profile selection, not before, so
 * nothing can remove it.
 *
 * Pure. No I/O, no clock reads.
 */

import type { CheckType } from "./contracts";
import { CHECK_TYPES } from "./contracts";

export const QUALITY_PROFILE_VERSION = 1 as const;

/* ═══════════════════════════════════════════════════════════════════════════
 * PROFILES
 * ═══════════════════════════════════════════════════════════════════════════ */

export const PROFILE_LEVELS = ["minimal", "standard", "comprehensive"] as const;
export type ProfileLevel = (typeof PROFILE_LEVELS)[number];

export function isProfileLevel(value: unknown): value is ProfileLevel {
  return typeof value === "string" && (PROFILE_LEVELS as readonly string[]).includes(value);
}

/**
 * ⚠️ SECURITY AND SOURCE CONTRACT ARE IN EVERY PROFILE.
 *
 * A leaked credential is not a "comprehensive-tier" concern. Neither is a missing
 * entry point: if `app/page.tsx` was never written, no amount of build verification
 * makes the project correct. These two are the floor.
 */
export const MANDATORY_CHECKS: readonly CheckType[] = ["source_contract", "security"];

const PROFILE_CHECKS: Record<ProfileLevel, readonly CheckType[]> = {
  minimal: ["source_contract", "dependency", "security"],
  standard: [
    "source_contract",
    "dependency",
    "type_structure",
    "build",
    "runtime_startup",
    "api_integration",
    "security",
  ],
  comprehensive: [
    "source_contract",
    "dependency",
    "type_structure",
    "build",
    "runtime_startup",
    "api_integration",
    "responsive",
    "visual",
    "accessibility",
    "security",
  ],
};

export function checksForProfile(level: ProfileLevel): readonly CheckType[] {
  return PROFILE_CHECKS[level];
}

/* ═══════════════════════════════════════════════════════════════════════════
 * CAPABILITY — WHAT THIS PROJECT CAN ACTUALLY BE CHECKED FOR
 * ═══════════════════════════════════════════════════════════════════════════ */

/**
 * What the environment can do. Supplied by the caller from real configuration,
 * never guessed: a `false` here is what turns a check into `NOT_SUPPORTED`
 * instead of a silent pass.
 */
export interface QualityCapabilities {
  /** A package manifest with a build script exists. */
  buildTooling: boolean;
  /** A dev/start script exists and the runtime is a supported framework. */
  runtimeStartup: boolean;
  /** The project exposes API routes worth probing. */
  apiSurface: boolean;
  /** Browser automation is available AND permitted. */
  browserAutomation: boolean;
  /** Screenshot capture is available. */
  screenshots: boolean;
  /** The sandbox provider is configured and ready. */
  sandboxReady: boolean;
}

export const NO_CAPABILITIES: QualityCapabilities = {
  buildTooling: false,
  runtimeStartup: false,
  apiSurface: false,
  browserAutomation: false,
  screenshots: false,
  sandboxReady: false,
};

/**
 * ⚠️ EACH CHECK NAMES THE CAPABILITY IT NEEDS. `null` means "always possible",
 * which is true only for the deterministic source-level checks.
 */
const REQUIRED_CAPABILITY: Record<CheckType, keyof QualityCapabilities | null> = {
  source_contract: null,
  dependency: null,
  security: null,
  type_structure: "sandboxReady",
  build: "buildTooling",
  runtime_startup: "runtimeStartup",
  api_integration: "apiSurface",
  responsive: "browserAutomation",
  visual: "screenshots",
  accessibility: "browserAutomation",
};

/* ═══════════════════════════════════════════════════════════════════════════
 * SELECTION
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface ProfileSelectionInput {
  /** Complexity signal from the Planner or Layer B task assessment. */
  complexity?: "simple" | "moderate" | "complex" | null;
  /** How many files the change touches, when known. */
  changedFileCount?: number | null;
  /** True when the change touches auth, payments, secrets or data access. */
  highRiskChange?: boolean;
  /** True for a first generation; false for an incremental edit. */
  initialGeneration?: boolean;
  /** The Reviewer may escalate. It may never de-escalate. */
  reviewerEscalation?: ProfileLevel | null;
  capabilities: QualityCapabilities;
}

export interface PlannedCheck {
  checkType: CheckType;
  /** Why this check is in the plan. Always populated. */
  reason: string;
  /** True when the check cannot run and will be recorded as NOT_SUPPORTED. */
  unsupported: boolean;
  /** The capability that is missing, when `unsupported`. */
  missingCapability: keyof QualityCapabilities | null;
  /** True when it is in the plan only because it is mandatory. */
  mandatory: boolean;
}

export interface ProfileSelection {
  schemaVersion: typeof QUALITY_PROFILE_VERSION;
  level: ProfileLevel;
  /** Human-readable justification, persisted with the run. */
  reason: string;
  planned: PlannedCheck[];
  /** Checks the profile wanted but the project cannot support. */
  unsupported: PlannedCheck[];
  /** Checks deliberately not in this profile. */
  notSelected: CheckType[];
}

const LEVEL_RANK: Record<ProfileLevel, number> = { minimal: 0, standard: 1, comprehensive: 2 };

function maxLevel(a: ProfileLevel, b: ProfileLevel): ProfileLevel {
  return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b;
}

/**
 * Choose a profile from real signals.
 *
 * ⚠️ ESCALATION ONLY. `reviewerEscalation` can raise the level and nothing in this
 * function can lower it. A Reviewer that finds a security problem must not be
 * overruled by a Planner that classified the task "simple".
 */
export function selectProfile(input: ProfileSelectionInput): ProfileSelection {
  const reasons: string[] = [];
  let level: ProfileLevel = "minimal";

  // ── Base level from complexity ────────────────────────────────────────────
  if (input.complexity === "complex") {
    level = "comprehensive";
    reasons.push("complexity=complex");
  } else if (input.complexity === "moderate") {
    level = "standard";
    reasons.push("complexity=moderate");
  } else if (input.complexity === "simple") {
    level = "minimal";
    reasons.push("complexity=simple");
  } else {
    // ⚠️ UNKNOWN COMPLEXITY DEFAULTS UP, NOT DOWN. Guessing "simple" when we do
    // not know is how a large change gets a three-check report.
    level = "standard";
    reasons.push("complexity=unknown_defaulted_standard");
  }

  // ── First generation is always at least standard ──────────────────────────
  if (input.initialGeneration && LEVEL_RANK[level] < LEVEL_RANK.standard) {
    level = "standard";
    reasons.push("initial_generation");
  }

  // ── High-risk change escalates to comprehensive ───────────────────────────
  if (input.highRiskChange) {
    level = maxLevel(level, "comprehensive");
    reasons.push("high_risk_change");
  }

  // ── Wide change escalates ─────────────────────────────────────────────────
  const changed = input.changedFileCount ?? 0;
  if (changed >= 20) {
    level = maxLevel(level, "comprehensive");
    reasons.push(`changed_files=${changed}`);
  } else if (changed >= 6) {
    level = maxLevel(level, "standard");
    reasons.push(`changed_files=${changed}`);
  }

  // ── Reviewer escalation, never de-escalation ──────────────────────────────
  if (input.reviewerEscalation) {
    const escalated = maxLevel(level, input.reviewerEscalation);
    if (escalated !== level) {
      reasons.push(`reviewer_escalated=${input.reviewerEscalation}`);
    }
    level = escalated;
  }

  // ── Build the plan ────────────────────────────────────────────────────────
  const wanted = new Set<CheckType>(checksForProfile(level));
  for (const mandatory of MANDATORY_CHECKS) wanted.add(mandatory);

  const planned: PlannedCheck[] = [];
  const unsupported: PlannedCheck[] = [];

  for (const checkType of CHECK_TYPES) {
    if (!wanted.has(checkType)) continue;

    const capability = REQUIRED_CAPABILITY[checkType];
    const mandatory = MANDATORY_CHECKS.includes(checkType);
    const available = capability === null || input.capabilities[capability] === true;

    const entry: PlannedCheck = {
      checkType,
      reason: mandatory
        ? "mandatory"
        : available
          ? `profile=${level}`
          : `profile=${level};capability_missing=${String(capability)}`,
      unsupported: !available,
      missingCapability: available ? null : capability,
      mandatory,
    };

    if (available) planned.push(entry);
    else unsupported.push(entry);
  }

  const notSelected = CHECK_TYPES.filter((checkType) => !wanted.has(checkType));

  return {
    schemaVersion: QUALITY_PROFILE_VERSION,
    level,
    reason: reasons.join(";"),
    planned,
    unsupported,
    notSelected: [...notSelected],
  };
}

/**
 * ⚠️ A MANDATORY CHECK THAT IS UNSUPPORTED IS A `BLOCKED` QUALITY STATE, NOT A
 * PASS. If security cannot be checked because the sandbox is down, the project is
 * not verified — it is unverified, and saying so is the whole job.
 */
export function blockedMandatoryChecks(selection: ProfileSelection): PlannedCheck[] {
  return selection.unsupported.filter((entry) => entry.mandatory);
}

/**
 * The effective profile after capability filtering, for logging and reporting.
 * Returns the checks that will actually attempt to run.
 */
export function effectiveChecks(selection: ProfileSelection): CheckType[] {
  return selection.planned.map((entry) => entry.checkType);
}
