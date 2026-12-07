/**
 * ═══ GENERATION ENGINE CONTRACT — VERSIONED, PROVIDER-NEUTRAL, PURE ══════════
 *
 * The independent generation engine is a separate service. This module is the
 * ONLY thing both sides share: the request Mavly sends, the result it accepts,
 * and the rule that decides whether that result is a successful website.
 *
 * ⚠️ THE ENGINE IS NOT OPENHANDS. OpenHands is the engine's *implementation*
 * detail today. If it is replaced, this contract must not change; a different
 * agent runtime that satisfies it is a drop-in at the adapter boundary.
 *
 * ⚠️ A RESULT IS NOT SUCCESS BECAUSE THE AGENT SAID SO. `engineOutcomeIsSuccess`
 * is the single authority. It requires materialized files AND all four
 * verification checks. An agent that returns "completed" with a failing build
 * is a failure here, regardless of what the engine reported.
 *
 * ⚠️ NOTHING HERE TOUCHES I/O, THE CLOCK, A MODEL OR A DATABASE. It is pure so
 * the acceptance rule can be unit-tested without a provider.
 */

/**
 * Bumped only for a breaking change. The engine must echo it back exactly; a
 * mismatch is refused rather than guessed at, so a half-deployed pair cannot
 * silently reinterpret a field.
 */
export const ENGINE_CONTRACT_VERSION = "2026-12-06.v1" as const;

/** The only project shape the engine may generate today. */
export const ENGINE_PROJECT_TYPE = "website" as const;

/** The only framework profile Mavly can build and verify. */
export const ENGINE_FRAMEWORKS = ["next-app-router", "react-vite"] as const;
export type EngineFramework = (typeof ENGINE_FRAMEWORKS)[number];

/**
 * A closed failure vocabulary. Every value is safe to show an operator, and
 * none of them can carry provider text, a stack trace or a secret.
 */
export const ENGINE_FAILURE_CLASSES = [
  "not_configured",
  "unavailable",
  "invalid_input",
  "quota_exceeded",
  "agent_failed",
  "agent_timeout",
  "install_failed",
  "build_failed",
  "runtime_failed",
  "health_failed",
  "cancelled",
  "cleanup_failed",
  "internal",
] as const;
export type EngineFailureClass = (typeof ENGINE_FAILURE_CLASSES)[number];

export type EngineStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type EngineCheckStatus = "passed" | "failed" | "skipped" | "not_run";

export interface EngineLimits {
  /** Total wall clock the engine may spend, from claim to result. */
  maxWallClockMs: number;
  /** Provider-request ceiling. A cap on paid calls, not a target. */
  maxProviderAttempts: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface EngineRequestV1 {
  contractVersion: typeof ENGINE_CONTRACT_VERSION;
  /** Server-derived. Never accepted from a browser. */
  projectId: string;
  runId: string;
  /** The user's request, already trimmed and bounded by the caller. */
  prompt: string;
  projectType: typeof ENGINE_PROJECT_TYPE;
  framework: EngineFramework;
  /**
   * The approved model. The engine may not substitute another: its declared
   * catalogue is `deepseek/deepseek-v4.1-flash` through OpenRouter, server-only.
   */
  model: { id: string; provider: "openrouter" };
  limits: EngineLimits;
  /**
   * Stable across retries of the SAME logical run. A repeated submission with
   * an identical key must return the first run, not start a second paid one.
   */
  idempotencyKey: string;
}

export interface EngineFileV1 {
  path: string;
  content: string;
  /** UTF-8 byte length as computed by the engine; re-checked on arrival. */
  bytes: number;
}

export interface EngineCheckV1 {
  status: EngineCheckStatus;
  /** Bounded, redacted diagnostic. Never a full build log. */
  detail: string | null;
  durationMs: number | null;
}

export interface EngineVerificationV1 {
  install: EngineCheckV1;
  build: EngineCheckV1;
  runtime: EngineCheckV1;
  health: EngineCheckV1;
}

export interface EngineUsageV1 {
  providerRequests: number;
  promptTokens: number | null;
  completionTokens: number | null;
  /** Provider-reported only. `null` with `costKnown: false` when unavailable. */
  costUsd: number | null;
  costKnown: boolean;
}

export interface EngineTimingV1 {
  totalMs: number | null;
  initMs: number | null;
  agentMs: number | null;
  installMs: number | null;
  buildMs: number | null;
  runtimeMs: number | null;
  healthMs: number | null;
  cleanupMs: number | null;
}

export interface EngineFailureV1 {
  class: EngineFailureClass;
  message: string;
  detail?: string;
}

export interface EngineResultV1 {
  contractVersion: typeof ENGINE_CONTRACT_VERSION;
  status: EngineStatus;
  files: EngineFileV1[];
  verification: EngineVerificationV1;
  usage: EngineUsageV1;
  timing: EngineTimingV1;
  failure: EngineFailureV1 | null;
  /**
   * True only when the engine durably scheduled or completed provider cleanup.
   * A result with `cleanupScheduled: false` cannot be accepted as success: an
   * orphan sandbox is an operational defect, not a warning.
   */
  cleanupScheduled: boolean;
}

/** The engine's answer to "may this project be generated by the engine?" */
export const ENGINE_INELIGIBLE_REASONS = [
  "flag_disabled",
  "cohort_mismatch",
  "opted_out",
  "not_a_website",
  "not_a_new_project",
  "framework_unsupported",
  "has_attachments",
  "has_design_reference",
  "engine_unconfigured",
  "prompt_empty",
  "prompt_too_long",
] as const;
export type EngineIneligibleReason = (typeof ENGINE_INELIGIBLE_REASONS)[number];

// ── Validation ───────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegative(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function sanitizeDiagnostic(value: string, limit: number): string {
  return value
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "$1 [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "[redacted]")
    .replace(/\be2b_[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, "[redacted]")
    .slice(0, limit);
}

function isCheckStatus(value: unknown): value is EngineCheckStatus {
  return value === "passed" || value === "failed" || value === "skipped" || value === "not_run";
}

function isFailureClass(value: unknown): value is EngineFailureClass {
  return typeof value === "string" && (ENGINE_FAILURE_CLASSES as readonly string[]).includes(value);
}

function isStatus(value: unknown): value is EngineStatus {
  return (
    value === "queued" ||
    value === "running" ||
    value === "completed" ||
    value === "failed" ||
    value === "cancelled"
  );
}

function isFramework(value: unknown): value is EngineFramework {
  return typeof value === "string" && (ENGINE_FRAMEWORKS as readonly string[]).includes(value);
}

function parseCheck(value: unknown): EngineCheckV1 | null {
  if (!isRecord(value)) return null;
  if (!isCheckStatus(value.status)) return null;
  if (value.detail !== null && typeof value.detail !== "string") return null;
  if (value.durationMs !== null && !isNonNegativeInteger(value.durationMs)) return null;
  const detail =
    typeof value.detail === "string" ? sanitizeDiagnostic(value.detail, 2_000) : null;
  const durationMs = isNonNegativeInteger(value.durationMs) ? value.durationMs : null;
  return { status: value.status, detail, durationMs };
}

function parseFile(value: unknown, maxFileBytes: number): EngineFileV1 | null {
  if (!isRecord(value)) return null;
  if (typeof value.path !== "string" || value.path.length === 0) return null;
  if (
    value.path.length > 512 ||
    value.path.startsWith("/") ||
    value.path.includes("\\") ||
    value.path.includes(":") ||
    /[\u0000-\u001f\u007f]/.test(value.path) ||
    value.path.split("/").some((part) => part === "" || part === "." || part === "..")
  ) {
    return null;
  }
  const pathSegments = value.path.split("/").map((part) => part.toLowerCase());
  const basename = pathSegments[pathSegments.length - 1];
  if (
    pathSegments.some((part) =>
      [".mavly", ".git", "node_modules", ".next", ".vercel"].includes(part),
    ) ||
    basename === ".env" ||
    basename.startsWith(".env.") ||
    [".npmrc", ".pypirc", "credentials", "id_rsa", "id_ed25519"].includes(basename) ||
    /\.(pem|key|p12|pfx|keystore)$/.test(basename)
  ) {
    return null;
  }
  if (typeof value.content !== "string") return null;
  if (!isNonNegativeInteger(value.bytes)) return null;
  const bytes = Buffer.byteLength(value.content, "utf8");
  if (bytes > maxFileBytes || bytes !== value.bytes) return null;
  return { path: value.path, content: value.content, bytes };
}

/**
 * Strict parse of a result body. Returns `null` for ANY malformed field rather
 * than a partially valid object: a half-parsed result could persist half a
 * website, which is worse than a bounded failure.
 */
export function parseEngineResult(
  value: unknown,
  limits: Pick<
    EngineLimits,
    "maxFiles" | "maxFileBytes" | "maxTotalBytes" | "maxProviderAttempts"
  >,
): EngineResultV1 | null {
  if (!isRecord(value)) return null;
  if (value.contractVersion !== ENGINE_CONTRACT_VERSION) return null;
  if (!isStatus(value.status)) return null;
  if (typeof value.cleanupScheduled !== "boolean") return null;

  if (!Array.isArray(value.files)) return null;
  const rawFiles = value.files;
  if (rawFiles.length > limits.maxFiles) return null;
  const files: EngineFileV1[] = [];
  const paths = new Set<string>();
  let totalBytes = 0;
  for (const raw of rawFiles) {
    const file = parseFile(raw, limits.maxFileBytes);
    if (!file) return null;
    if (paths.has(file.path)) return null;
    paths.add(file.path);
    totalBytes += file.bytes;
    if (totalBytes > limits.maxTotalBytes) return null;
    files.push(file);
  }

  if (!isRecord(value.verification)) return null;
  const install = parseCheck(value.verification.install);
  const build = parseCheck(value.verification.build);
  const runtime = parseCheck(value.verification.runtime);
  const health = parseCheck(value.verification.health);
  if (!install || !build || !runtime || !health) return null;

  if (!isRecord(value.usage)) return null;
  const providerRequests = value.usage.providerRequests;
  if (!isNonNegativeInteger(providerRequests)) return null;
  if (providerRequests > limits.maxProviderAttempts) return null;
  const parseNullableInteger = (raw: unknown): number | null | undefined => {
    if (raw === null) return null;
    if (isNonNegativeInteger(raw)) return raw;
    return undefined;
  };
  const promptTokens = parseNullableInteger(value.usage.promptTokens);
  const completionTokens = parseNullableInteger(value.usage.completionTokens);
  if (promptTokens === undefined || completionTokens === undefined) return null;
  if (typeof value.usage.costKnown !== "boolean") return null;
  const costKnown = value.usage.costKnown;
  let costUsd: number | null;
  if (costKnown) {
    if (!isNonNegative(value.usage.costUsd)) return null;
    costUsd = value.usage.costUsd;
  } else {
    if (value.usage.costUsd !== null) return null;
    costUsd = null;
  }

  if (!isRecord(value.timing)) return null;
  const timingField = (key: string): number | null | undefined => {
    const raw = value.timing[key];
    if (raw === null) return null;
    if (isNonNegativeInteger(raw)) return raw;
    return undefined;
  };
  const timing = {
    totalMs: timingField("totalMs"),
    initMs: timingField("initMs"),
    agentMs: timingField("agentMs"),
    installMs: timingField("installMs"),
    buildMs: timingField("buildMs"),
    runtimeMs: timingField("runtimeMs"),
    healthMs: timingField("healthMs"),
    cleanupMs: timingField("cleanupMs"),
  };
  if (
    timing.totalMs === undefined ||
    timing.initMs === undefined ||
    timing.agentMs === undefined ||
    timing.installMs === undefined ||
    timing.buildMs === undefined ||
    timing.runtimeMs === undefined ||
    timing.healthMs === undefined ||
    timing.cleanupMs === undefined
  ) {
    return null;
  }

  let failure: EngineFailureV1 | null = null;
  if (value.failure !== null) {
    if (!isRecord(value.failure) || !isFailureClass(value.failure.class)) return null;
    if (
      typeof value.failure.message !== "string" ||
      value.failure.message.trim().length === 0
    ) {
      return null;
    }
    if (
      value.failure.detail !== undefined &&
      value.failure.detail !== null &&
      typeof value.failure.detail !== "string"
    ) {
      return null;
    }
    failure = {
      class: value.failure.class,
      message: sanitizeDiagnostic(value.failure.message, 500),
      ...(typeof value.failure.detail === "string"
        ? { detail: sanitizeDiagnostic(value.failure.detail, 1_500) }
        : {}),
    };
  }

  if (value.status === "completed") {
    if (
      failure !== null ||
      !value.cleanupScheduled ||
      files.length === 0 ||
      providerRequests < 1 ||
      install.status !== "passed" ||
      build.status !== "passed" ||
      runtime.status !== "passed" ||
      health.status !== "passed"
    ) {
      return null;
    }
  } else if (failure === null) {
    return null;
  }
  if (
    (value.status === "cancelled" && failure?.class !== "cancelled") ||
    (value.status !== "cancelled" && failure?.class === "cancelled")
  ) {
    return null;
  }

  return {
    contractVersion: ENGINE_CONTRACT_VERSION,
    status: value.status,
    files,
    verification: { install, build, runtime, health },
    usage: { providerRequests, promptTokens, completionTokens, costUsd, costKnown },
    timing: {
      totalMs: timing.totalMs,
      initMs: timing.initMs,
      agentMs: timing.agentMs,
      installMs: timing.installMs,
      buildMs: timing.buildMs,
      runtimeMs: timing.runtimeMs,
      healthMs: timing.healthMs,
      cleanupMs: timing.cleanupMs,
    },
    failure,
    cleanupScheduled: value.cleanupScheduled,
  };
}

/** Builds a request. Server-derived ids only; the caller supplies no path. */
export function buildEngineRequest(input: {
  projectId: string;
  runId: string;
  prompt: string;
  framework: EngineFramework;
  modelId: string;
  limits: EngineLimits;
  idempotencyKey: string;
}): EngineRequestV1 {
  return {
    contractVersion: ENGINE_CONTRACT_VERSION,
    projectId: input.projectId,
    runId: input.runId,
    prompt: input.prompt,
    projectType: ENGINE_PROJECT_TYPE,
    framework: input.framework,
    model: { id: input.modelId, provider: "openrouter" },
    limits: input.limits,
    idempotencyKey: input.idempotencyKey,
  };
}

// ── Acceptance ───────────────────────────────────────────────────────────────

export interface EngineSuccessVerdict {
  success: boolean;
  /** A closed reason. Never provider text. */
  reason:
    | "ok"
    | "not_completed"
    | "no_files"
    | "install_not_passed"
    | "build_not_passed"
    | "runtime_not_passed"
    | "health_not_passed"
    | "cleanup_not_scheduled"
    | "failure_reported";
}

/**
 * ═══ THE ONLY DEFINITION OF SUCCESS ══════════════════════════════════════════
 *
 * Section 7 of the mission, encoded once:
 *   1. the agent finished (`status === "completed"` and no failure),
 *   2. files were materialized,
 *   3. install passed,
 *   4. build passed,
 *   5. runtime started,
 *   6. health passed,
 *   7. cleanup was scheduled or completed.
 *
 * Anything less is reported as a failure with the exact missing step. There is
 * no "partial success" state, and a passing build alone is never enough.
 */
export function engineOutcomeIsSuccess(result: EngineResultV1): EngineSuccessVerdict {
  if (result.failure) return { success: false, reason: "failure_reported" };
  if (result.status !== "completed") return { success: false, reason: "not_completed" };
  if (result.files.length === 0) return { success: false, reason: "no_files" };
  if (result.verification.install.status !== "passed") {
    return { success: false, reason: "install_not_passed" };
  }
  if (result.verification.build.status !== "passed") {
    return { success: false, reason: "build_not_passed" };
  }
  if (result.verification.runtime.status !== "passed") {
    return { success: false, reason: "runtime_not_passed" };
  }
  if (result.verification.health.status !== "passed") {
    return { success: false, reason: "health_not_passed" };
  }
  if (!result.cleanupScheduled) return { success: false, reason: "cleanup_not_scheduled" };
  return { success: true, reason: "ok" };
}

/** Maps a failure class to the durable run stage Mavly should record. */
export function failureClassToStage(
  failure: EngineFailureClass,
): "failed" | "retry_wait" | "cancelled" {
  if (failure === "cancelled") return "cancelled";
  // Transient infrastructure conditions are worth one bounded retry; a bad
  // prompt, a bad model answer or a failing build are not.
  if (
    failure === "unavailable" ||
    failure === "agent_timeout" ||
    failure === "cleanup_failed"
  ) {
    return "retry_wait";
  }
  return "failed";
}

export { isFramework as isEngineFramework, isStatus as isEngineStatus };
