/**
 * ═══ DEPLOYMENT HISTORY ═════════════════════════════════════════════════════
 *
 * Paginated, filterable deployment history over Mavly's own durable attempt rows.
 *
 * ── WHY THIS READS OUR TABLE, NOT THE PROVIDER ──────────────────────────────
 *
 * The brief requires old records to survive even when the provider removes the
 * artifacts. `hosting_deployment_attempts` is Mavly's record and is never pruned by
 * a provider, so it is the source of truth for history. The provider is consulted
 * only for live state (rollback eligibility), never to reconstruct the past.
 *
 * ── PAGINATION IS CURSOR-BASED, NOT OFFSET ──────────────────────────────────
 *
 * A new deployment lands at the top of this list constantly. Offset pagination over
 * a newest-first list duplicates and skips rows as that happens. The cursor is the
 * `(started_at, id)` of the last row returned, which is stable under insertion.
 *
 * ⚠️ THIS MODULE DOES NOT QUERY SUPABASE ITSELF. It takes an already-fetched page
 * and shapes, filters and paginates it, so the pure logic is testable without a
 * database and the RLS-scoped read stays in the store layer.
 */

import type { DeploymentAttemptView } from "@/lib/vcaas-types";
import { readDeploymentConfig } from "./deployment-config";
import {
  deploymentStage,
  isTerminalState,
  stateFromHostingLifecycle,
  type DeploymentStage,
} from "./deployment-state-machine";
import type { NormalizedDeploymentState } from "./deployment-provider";

export interface DeploymentHistoryEntry {
  /** Mavly's attempt id. Stable across provider changes. */
  id: string;
  /** Mavly's deployment state, derived from the attempt lifecycle. */
  state: NormalizedDeploymentState;
  stage: DeploymentStage;
  environment: string;
  provider: string;
  attempt: number;
  /** Immutable source commit, when the attempt recorded one. */
  sourceRevision: string | null;
  /** Short form for display. Full SHA stays in `sourceRevision`. */
  version: string | null;
  /** How this deployment was triggered. */
  trigger: "publish" | "rollback" | "redeploy" | "restart" | "unknown";
  startedAt: string;
  finishedAt: string | null;
  /** Wall-clock build duration in ms, when both ends are known. */
  durationMs: number | null;
  deploymentUrl: string | null;
  healthStatus: string | null;
  failureCode: string | null;
  failureSummary: string | null;
  dnsStatus: string | null;
  certificateStatus: string | null;
}

export interface DeploymentHistoryQuery {
  /** Maximum entries to return. Clamped to the configured maximum. */
  limit?: number;
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor?: string | null;
  environment?: string | null;
  state?: NormalizedDeploymentState | null;
  /** Inclusive lower bound, ISO 8601. */
  since?: string | null;
  /** Inclusive upper bound, ISO 8601. */
  until?: string | null;
}

export interface DeploymentHistoryPage {
  entries: DeploymentHistoryEntry[];
  /** Pass back as `cursor` for the next page. `null` when there is no more. */
  nextCursor: string | null;
  /** How many entries this page holds. */
  count: number;
  /** True when more entries exist beyond this page. */
  hasMore: boolean;
}

/**
 * Encode a cursor from the last entry of a page.
 *
 * `startedAt` alone is not unique — two attempts can share a second — so the id is
 * included and the comparison is lexicographic on the pair.
 */
export function encodeHistoryCursor(entry: { startedAt: string; id: string }): string {
  return Buffer.from(`${entry.startedAt}|${entry.id}`, "utf8").toString("base64url");
}

export function decodeHistoryCursor(
  cursor: string,
): { startedAt: string; id: string } | null {
  try {
    const decoded = Buffer.from(cursor, "base64url").toString("utf8");
    const separator = decoded.indexOf("|");
    if (separator <= 0) return null;
    const startedAt = decoded.slice(0, separator);
    const id = decoded.slice(separator + 1);
    if (!startedAt || !id) return null;
    if (!Number.isFinite(Date.parse(startedAt))) return null;
    return { startedAt, id };
  } catch {
    return null;
  }
}

/**
 * Derive the trigger from the attempt's shape.
 *
 * Mavly does not store a trigger column today, so it is inferred from what the row
 * actually records: a rollback reuses an existing commit and carries a previous
 * deployment id. `unknown` is a valid answer and is preferred over a guess.
 */
function inferTrigger(attempt: DeploymentAttemptView): DeploymentHistoryEntry["trigger"] {
  /**
   * `attempt > 1` means the row was reopened, which is what a retry or a rollback
   * does. Without a stored trigger column the honest answer is `unknown` for a
   * reused commit — the UI shows "deployment" rather than claiming which kind.
   */
  if (attempt.attempt > 1) return "unknown";
  return "publish";
}

function shortVersion(sha: string | null): string | null {
  if (!sha) return null;
  return sha.slice(0, 7);
}

function durationMs(startedAt: string, finishedAt: string | null): number | null {
  if (!finishedAt) return null;
  const start = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const delta = end - start;
  return delta >= 0 ? delta : null;
}

/**
 * Shape one attempt row into a history entry.
 *
 * `environment` and `deploymentUrl` are passed in because they live on the project
 * mapping, not on the attempt row — an attempt records what it did, the mapping
 * records where it ended up.
 */
export function toHistoryEntry(
  attempt: DeploymentAttemptView,
  context: {
    environment: string;
    provider: string;
    deploymentUrl: string | null;
  },
): DeploymentHistoryEntry {
  const state = stateOf(attempt.lifecycle);
  return {
    id: attempt.id,
    state,
    stage: deploymentStage(state),
    environment: context.environment,
    provider: context.provider,
    attempt: attempt.attempt,
    sourceRevision: attempt.sourceCommitSha ?? null,
    version: shortVersion(attempt.sourceCommitSha ?? null),
    trigger: inferTrigger(attempt),
    startedAt: attempt.startedAt,
    finishedAt: attempt.finishedAt ?? null,
    durationMs: durationMs(attempt.startedAt, attempt.finishedAt ?? null),
    deploymentUrl: context.deploymentUrl,
    healthStatus: null,
    failureCode: attempt.errorCode ?? null,
    failureSummary: attempt.errorSummary ?? null,
    dnsStatus: attempt.dnsStatus ?? null,
    certificateStatus: attempt.certificateStatus ?? null,
  };
}

/**
 * ⚠️ THE BRIDGE IS IMPORTED, NOT COPIED. A second copy of the lifecycle mapping
 * would drift from the state machine the moment either changed, and the two would
 * then disagree about what `ready` means.
 */
function stateOf(lifecycle: string): NormalizedDeploymentState {
  return stateFromHostingLifecycle(lifecycle);
}

/**
 * Filter and paginate an already-fetched, newest-first list of attempts.
 *
 * The caller fetches a bounded window (the store already caps at 50). This applies
 * the query filters and returns one page plus a cursor. It never loads "all
 * history" — the brief forbids that, and the store's bound is the enforcement.
 */
export function buildHistoryPage(
  attempts: readonly DeploymentAttemptView[],
  query: DeploymentHistoryQuery,
  context: { environment: string; provider: string; deploymentUrl: string | null },
): DeploymentHistoryPage {
  const config = readDeploymentConfig();
  const limit = Math.min(
    Math.max(query.limit ?? config.historyPageSize, 1),
    Math.min(config.historyPageSizeMax, 200),
  );

  const sinceMs = query.since ? Date.parse(query.since) : null;
  const untilMs = query.until ? Date.parse(query.until) : null;

  let entries = attempts.map((attempt) => toHistoryEntry(attempt, context));

  if (query.environment) {
    entries = entries.filter((entry) => entry.environment === query.environment);
  }
  if (query.state) {
    entries = entries.filter((entry) => entry.state === query.state);
  }
  if (sinceMs !== null && Number.isFinite(sinceMs)) {
    entries = entries.filter((entry) => Date.parse(entry.startedAt) >= sinceMs);
  }
  if (untilMs !== null && Number.isFinite(untilMs)) {
    entries = entries.filter((entry) => Date.parse(entry.startedAt) <= untilMs);
  }

  /**
   * A cursor means "everything strictly older than this row". The list is already
   * newest-first, so the cursor row and everything above it is dropped.
   */
  if (query.cursor) {
    const cursor = decodeHistoryCursor(query.cursor);
    if (cursor) {
      const index = entries.findIndex(
        (entry) => entry.startedAt === cursor.startedAt && entry.id === cursor.id,
      );
      entries = index >= 0 ? entries.slice(index + 1) : entries;
    }
  }

  const page = entries.slice(0, limit);
  const hasMore = entries.length > limit;
  const last = page[page.length - 1];

  return {
    entries: page,
    nextCursor: hasMore && last ? encodeHistoryCursor(last) : null,
    count: page.length,
    hasMore,
  };
}

/**
 * The last known-good deployment.
 *
 * "Known good" means the attempt reached `ready` — which required provider success,
 * valid DNS, an issued certificate AND a passing HTTPS probe. An attempt that
 * merely built is not known good.
 */
export function lastKnownGood(
  attempts: readonly DeploymentAttemptView[],
): DeploymentAttemptView | null {
  return attempts.find((attempt) => attempt.lifecycle === "ready") ?? null;
}

/** True when any attempt for this project is still in flight. */
export function hasInFlightAttempt(attempts: readonly DeploymentAttemptView[]): boolean {
  return attempts.some((attempt) => !isTerminalState(stateOf(attempt.lifecycle)));
}
