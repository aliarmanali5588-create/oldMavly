/**
 * ═══ DEPLOYMENT LOGS ════════════════════════════════════════════════════════
 *
 * Build and runtime log retrieval, bounded and redacted, through the provider
 * abstraction.
 *
 * ── WHY LOGS ARE NOT STORED IN POSTGRES ─────────────────────────────────────
 *
 * The brief is explicit: do not duplicate unlimited provider logs in the database.
 * A build can emit tens of thousands of lines, and a table that grows with every
 * build is a table nobody can afford. Provider-native logs are the detailed record;
 * Mavly stores only the failure summary it already keeps on the attempt row.
 *
 * ── THE TWO LOG KINDS ARE NOT INTERCHANGEABLE ───────────────────────────────
 *
 * `build` is what the builder printed. `runtime` is what the application printed
 * after it started. A deployment that built fine and then crash-looped has an empty
 * build log and a very loud runtime log — showing the wrong one is how a user
 * concludes "there are no logs" about a broken app.
 *
 * ⚠️ EVERY LINE IS REDACTED. Provider logs are untrusted text that routinely
 * contains connection strings and tokens echoed by a failing process. Redaction
 * happens in the provider adapter AND again here, because a second pass is cheap
 * and a leaked secret is not.
 */

import { redactRuntimeText } from "@/lib/backend-runtime/redaction";
import type { RailwayConfig } from "@/lib/hosting/railway/config";
import { readDeploymentConfig } from "./deployment-config";
import {
  isProviderFailure,
  type DeploymentProvider,
  type ProviderLogEntry,
  type ProviderResult,
} from "./deployment-provider";
import { deploymentErrorResponse, type DeploymentErrorResponse } from "./deployment-errors";

export type DeploymentLogKind = "build" | "runtime";

export interface DeploymentLogLine {
  timestamp: string;
  message: string;
  severity: string;
}

export interface DeploymentLogPage {
  kind: DeploymentLogKind;
  deploymentId: string;
  lines: DeploymentLogLine[];
  /**
   * True when the provider returned at least as many lines as were requested, so
   * more may exist. It is NOT a total count — the provider does not report one.
   */
  truncated: boolean;
  /** The provider's own note when a log kind is unavailable for this deployment. */
  note: string | null;
}

export type DeploymentLogResult =
  | { ok: true; data: DeploymentLogPage }
  | DeploymentErrorResponse;

/**
 * Severity ordering for filtering.
 *
 * Provider severities are inconsistently cased and occasionally absent, so they are
 * normalized to lowercase and anything unrecognized sorts as `info` rather than
 * being dropped — a log line with an odd severity is still evidence.
 */
const SEVERITY_RANK: Record<string, number> = {
  error: 3,
  fatal: 3,
  warn: 2,
  warning: 2,
  info: 1,
  debug: 0,
  trace: 0,
};

function normalizeSeverity(raw: string): string {
  const value = (raw ?? "").trim().toLowerCase();
  if (!value) return "info";
  if (value === "warning") return "warn";
  return value;
}

function severityRank(raw: string): number {
  return SEVERITY_RANK[normalizeSeverity(raw)] ?? 1;
}

export interface FetchDeploymentLogsInput {
  provider: DeploymentProvider;
  railway: RailwayConfig;
  providerDeploymentId: string;
  kind: DeploymentLogKind;
  /** Requested line count. Clamped to the configured maximum. */
  limit?: number;
  /** Minimum severity to include. */
  minSeverity?: "debug" | "info" | "warn" | "error" | null;
  /** Free-text filter, forwarded to the provider for runtime logs. */
  filter?: string;
  startDate?: string;
  endDate?: string;
}

/**
 * Fetch one page of logs.
 *
 * A provider that cannot serve logs returns `CAPABILITY_UNSUPPORTED` — a truthful
 * refusal, not an empty page that reads as "there were no logs".
 */
export async function fetchDeploymentLogs(
  input: FetchDeploymentLogsInput,
): Promise<DeploymentLogResult> {
  const config = readDeploymentConfig();
  if (!config.logsEnabled) {
    return deploymentErrorResponse(
      503,
      "CAPABILITY_UNSUPPORTED",
      { message: "Deployment logs are not enabled on this deployment." },
    );
  }

  const capability =
    input.kind === "build"
      ? input.provider.capabilities.logs.build
      : input.provider.capabilities.logs.runtime;

  if (capability.state === "unsupported") {
    return deploymentErrorResponse(503, "CAPABILITY_UNSUPPORTED", {
      message:
        capability.reason ??
        "This hosting provider does not expose deployment logs.",
    });
  }

  const requested = Math.min(
    Math.max(input.limit ?? config.maxLogLines, 1),
    config.maxLogLines,
  );

  let result: ProviderResult<ProviderLogEntry[]>;
  if (input.kind === "build") {
    result = await input.provider.getBuildLogs(
      { railway: input.railway },
      { providerDeploymentId: input.providerDeploymentId, limit: requested },
    );
  } else {
    result = await input.provider.getRuntimeLogs(
      { railway: input.railway },
      {
        providerDeploymentId: input.providerDeploymentId,
        limit: requested,
        ...(input.filter ? { filter: input.filter } : {}),
        ...(input.startDate ? { startDate: input.startDate } : {}),
        ...(input.endDate ? { endDate: input.endDate } : {}),
      },
    );
  }

  if (isProviderFailure(result)) {
    return deploymentErrorResponse(result.status, result.code, {
      message: result.message,
    });
  }

  const minRank =
    input.minSeverity === null || input.minSeverity === undefined
      ? 0
      : severityRank(input.minSeverity);

  const lines = result.data
    .filter((entry) => severityRank(entry.severity) >= minRank)
    .map((entry) => ({
      timestamp: entry.timestamp,
      /**
       * Second redaction pass. The adapter already redacted; this catches anything
       * a future adapter forgets, and bounds the length again.
       */
      message: redactRuntimeText(entry.message, 2_000),
      severity: normalizeSeverity(entry.severity),
    }));

  /**
   * An empty build log is a real and common answer: the deployment never reached
   * the build stage. Saying so is more useful than an empty array.
   */
  const note =
    lines.length === 0
      ? input.kind === "build"
        ? "No build output was returned. The deployment may not have reached the build stage."
        : "No runtime output was returned. The application may not have started, or it has not logged anything yet."
      : null;

  return {
    ok: true,
    data: {
      kind: input.kind,
      deploymentId: input.providerDeploymentId,
      lines,
      truncated: result.data.length >= requested,
      note,
    },
  };
}

/**
 * A compact failure summary built from the tail of the logs.
 *
 * Used to store one actionable line on the attempt row instead of the whole log.
 * It picks the LAST error-severity line, because a build's final error is the one
 * that stopped it — an earlier warning is usually a red herring.
 */
export function summarizeFailureLogs(
  lines: readonly DeploymentLogLine[],
  maxLength = 300,
): string | null {
  if (lines.length === 0) return null;
  const errors = lines.filter((line) => severityRank(line.severity) >= 3);
  const candidate = errors.length > 0 ? errors[errors.length - 1] : lines[lines.length - 1];
  const text = redactRuntimeText(candidate.message, maxLength);
  return text || null;
}
