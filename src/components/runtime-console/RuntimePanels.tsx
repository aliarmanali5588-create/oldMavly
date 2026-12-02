"use client";

/**
 * Runtime Console side panels: pipeline timeline, error inspector, AI usage and
 * historical runs. Every value is read from a persisted row; a missing value is
 * rendered as an explicit "Unavailable", never as a plausible-looking zero.
 */

import type { RuntimeEvent } from "@/lib/runtime-console/contract";
import {
  derivePipelineStages,
  pipelineStageLabel,
  type PipelineStage,
} from "@/lib/runtime-console/pipeline";
import type { RuntimeFailureDiagnostics, RuntimeAttemptRecord } from "@/lib/runtime-console/diagnostics";
import type { RuntimeRunSummary } from "@/lib/runtime-console/runs";
import type { UsageRow, UsageSummary, TokenSummary } from "@/lib/runtime-console/usage";
import type { RuntimeVerificationView, RuntimeDeploymentView } from "@/lib/runtime-console/store";
import {
  formatDateTime,
  formatDuration,
  formatTokens,
  formatUsd,
  shortId,
} from "./format";

// ── Pipeline timeline ───────────────────────────────────────────────────────

export function RuntimePipeline({ events }: { events: RuntimeEvent[] }) {
  const stages = derivePipelineStages(events);
  if (stages.length === 0) {
    return <p className="rc-empty">No pipeline stage has executed for this run yet.</p>;
  }
  return (
    <ol className="rc-pipeline">
      {stages.map((stage: PipelineStage) => (
        <li key={stage.stage} className="rc-stage" data-status={stage.status}>
          <span className="rc-stage-dot" aria-hidden="true" />
          <div className="rc-stage-body">
            <span className="rc-stage-name">{pipelineStageLabel(stage.stage)}</span>
            <span className="rc-stage-state">{stage.status}</span>
            <span className="rc-stage-meta">
              {stage.eventCount} event{stage.eventCount === 1 ? "" : "s"}
              {typeof stage.durationMs === "number" ? ` · ${formatDuration(stage.durationMs)} measured` : ""}
            </span>
          </div>
        </li>
      ))}
    </ol>
  );
}

// ── Error inspector ─────────────────────────────────────────────────────────

function AttemptRow({ attempt, index }: { attempt: RuntimeAttemptRecord; index: number }) {
  return (
    <tr>
      <td>{index + 1}</td>
      <td>{attempt.attempt ?? "—"}</td>
      <td>{attempt.phase ?? "—"}</td>
      <td>{attempt.role ?? "—"}</td>
      <td>{attempt.model ? shortId(attempt.model) : "—"}</td>
      <td>{attempt.status ?? "—"}</td>
      <td>{attempt.errorCode ?? "—"}</td>
      <td>{attempt.errorClass ?? "—"}</td>
      <td>{formatDuration(attempt.latencyMs)}</td>
      <td>{formatTokens(attempt.totalTokens)}</td>
      <td>{formatUsd(attempt.costUsd)}</td>
    </tr>
  );
}

export function RuntimeErrorInspector({
  failure,
  verification,
  deployment,
}: {
  failure: RuntimeFailureDiagnostics;
  verification: RuntimeVerificationView | null;
  deployment: RuntimeDeploymentView | null;
}) {
  if (!failure.failed) {
    return (
      <div className="rc-panel-note">
        <p>No failure was recorded for this run.</p>
        {(verification || deployment) && (
          <p className="rc-muted">
            Verification and deployment state are project-scoped facts and are shown in the Usage tab.
          </p>
        )}
      </div>
    );
  }

  return (
    <div className="rc-errors">
      <div className="rc-error-headline" data-category={failure.category}>
        <span className="rc-error-category">{failure.categoryLabel}</span>
        <span className="rc-error-code">{failure.errorCode ?? failure.errorClass ?? "No error code recorded"}</span>
      </div>

      <dl className="rc-error-grid">
        <div><dt>Failed stage</dt><dd>{failure.stage ?? "Not recorded"}</dd></div>
        <div><dt>Agent</dt><dd>{failure.agent ?? "Not attributed"}</dd></div>
        <div><dt>Provider</dt><dd>{failure.provider ?? "Not attributed"}</dd></div>
        <div><dt>Model</dt><dd>{failure.model ?? "Not attributed"}</dd></div>
        <div><dt>Failure time</dt><dd>{formatDateTime(failure.failureTimestamp)}</dd></div>
        <div><dt>Attempt</dt><dd>{failure.attemptNumber ?? "Not recorded"}</dd></div>
        <div><dt>Retryable</dt><dd>{failure.retryable === null ? "Not classified" : failure.retryable ? "Yes" : "No"}</dd></div>
        <div><dt>Run duration</dt><dd>{formatDuration(failure.requestDurationMs)}</dd></div>
        <div><dt>Checkpoints kept</dt><dd>{failure.checkpoint ?? "Not recorded"}</dd></div>
        <div><dt>Request id</dt><dd><code>{failure.requestId ?? "Not recorded"}</code></dd></div>
      </dl>

      <section className="rc-error-section">
        <h4>Reported message</h4>
        <p className="rc-error-message">{failure.message ? failure.message : "No message was persisted."}</p>
      </section>

      {failure.stack && (
        <section className="rc-error-section">
          <h4>Sanitized stack (server-captured)</h4>
          <pre className="rc-stack">{failure.stack}</pre>
        </section>
      )}

      <section className="rc-error-section">
        <h4>Retry history ({failure.retryHistory.length} recorded provider call{failure.retryHistory.length === 1 ? "" : "s"})</h4>
        {failure.retryHistory.length === 0 ? (
          <p className="rc-muted">No provider attempt was recorded for this run.</p>
        ) : (
          <div className="rc-table-wrap">
            <table className="rc-table">
              <thead>
                <tr>
                  <th>#</th><th>Attempt</th><th>Phase</th><th>Role</th><th>Model</th>
                  <th>HTTP</th><th>Error code</th><th>Class</th><th>Latency</th>
                  <th>Tokens</th><th>Cost</th>
                </tr>
              </thead>
              <tbody>
                {failure.retryHistory.map((attempt, index) => (
                  <AttemptRow key={`attempt-${index}`} attempt={attempt} index={index} />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {(verification || deployment) && (
        <section className="rc-error-section">
          <h4>Downstream state (project-scoped)</h4>
          <dl className="rc-error-grid">
            {verification && (
              <>
                <div><dt>Verification</dt><dd>{verification.status}</dd></div>
                <div><dt>Build</dt><dd>{verification.buildPassed === null ? "Unavailable" : verification.buildPassed ? "Passed" : "Failed"}</dd></div>
                <div><dt>Runtime</dt><dd>{verification.runtimeStarted === null ? "Unavailable" : verification.runtimeStarted ? "Started" : "Not started"}</dd></div>
                <div><dt>Health</dt><dd>{verification.healthPassed === null ? "Unavailable" : verification.healthPassed ? "Passed" : "Failed"}</dd></div>
                {/**
                 * ⚠️ THE SCREENSHOT IS EVIDENCE, NOT A VERDICT. It is shown when
                 * one was captured and its absence is explained when it was not,
                 * so "no image" never reads as "nothing was checked".
                 */}
                {verification.screenshot?.status === "captured" ? (
                  <div className="rc-screenshot">
                    <dt>Rendered</dt>
                    <dd>
                      <img
                        src={`data:${verification.screenshot.contentType};base64,${verification.screenshot.base64}`}
                        alt="The generated site's first screen, captured from the running build"
                        className="rc-screenshot-image"
                        loading="lazy"
                      />
                      <span className="rc-muted">
                        {verification.screenshot.bytes.toLocaleString()} bytes, captured from the running build.
                      </span>
                    </dd>
                  </div>
                ) : (
                  <div>
                    <dt>Rendered</dt>
                    <dd>
                      {verification.screenshot?.status === "unavailable"
                        ? `No screenshot: ${verification.screenshot.reason.replace(/_/g, " ")}.`
                        : "No screenshot was captured."}
                    </dd>
                  </div>
                )}
              </>
            )}
            {deployment && (
              <>
                <div><dt>Deployment</dt><dd>{deployment.status} ({deployment.provider})</dd></div>
                <div><dt>Last published</dt><dd>{formatDateTime(deployment.lastPublishedAt)}</dd></div>
              </>
            )}
          </dl>
          <p className="rc-muted">
            These rows are not bound to this run and are shown for context only. They never prove this run deployed.
          </p>
        </section>
      )}
    </div>
  );
}

// ── AI usage ────────────────────────────────────────────────────────────────

function TokenCell({ summary }: { summary: TokenSummary }) {
  if (summary.value === null) return <span className="rc-unknown">Unavailable</span>;
  return (
    <>
      {formatTokens(summary.value)}
      {summary.partial && <span className="rc-partial"> ({summary.unknownRequests} unknown)</span>}
    </>
  );
}

function UsageTotalsGrid({ totals }: { totals: UsageSummary["overall"] }) {
  return (
    <dl className="rc-usage-grid">
      <div><dt>Requests</dt><dd>{totals.requests}</dd></div>
      <div><dt>Prompt tokens</dt><dd><TokenCell summary={totals.promptTokens} /></dd></div>
      <div><dt>Completion tokens</dt><dd><TokenCell summary={totals.completionTokens} /></dd></div>
      <div><dt>Total tokens</dt><dd><TokenCell summary={totals.totalTokens} /></dd></div>
      <div><dt>Reasoning tokens</dt><dd><TokenCell summary={totals.reasoningTokens} /></dd></div>
      <div><dt>Cached read</dt><dd><TokenCell summary={totals.cachedReadTokens} /></dd></div>
      <div>
        <dt>Provider-reported cost</dt>
        <dd>{totals.reportedCostUsd === null ? <span className="rc-unknown">Unavailable</span> : formatUsd(totals.reportedCostUsd)}</dd>
      </div>
      <div>
        <dt>Estimated (rate card)</dt>
        <dd>{totals.estimatedCostUsd === null ? <span className="rc-unknown">Unavailable</span> : `~${formatUsd(totals.estimatedCostUsd)}`}</dd>
      </div>
      <div><dt>Cost unknown</dt><dd>{totals.unknownCostRequests} request{totals.unknownCostRequests === 1 ? "" : "s"}</dd></div>
      <div><dt>Measured AI time</dt><dd>{formatDuration(totals.durationMs)}</dd></div>
    </dl>
  );
}

export function RuntimeUsagePanel({
  usage,
  verification,
  deployment,
}: {
  usage: {
    summary: UsageSummary;
    rows: UsageRow[];
    available: boolean;
    reviewUsageAvailable: boolean;
  };
  verification: RuntimeVerificationView | null;
  deployment: RuntimeDeploymentView | null;
}) {
  if (!usage.available) {
    return (
      <p className="rc-empty">
        Per-request AI usage could not be read for this run. No cost or token value is fabricated.
      </p>
    );
  }
  if (!usage.summary.available) {
    return (
      <div className="rc-panel-note">
        <p>No per-request usage row exists for this run.</p>
        <p className="rc-muted">
          A run that made no provider call has no usage. A call whose usage could not be recorded stays unknown.
        </p>
      </div>
    );
  }

  return (
    <div className="rc-usage">
      <UsageTotalsGrid totals={usage.summary.overall} />

      <section className="rc-usage-section">
        <h4>By agent</h4>
        <div className="rc-table-wrap">
          <table className="rc-table">
            <thead>
              <tr><th>Agent</th><th>Requests</th><th>Total tokens</th><th>Reported cost</th><th>Unknown cost</th></tr>
            </thead>
            <tbody>
              {usage.summary.byAgent.map((group) => (
                <tr key={`agent-${group.key}`}>
                  <td>{group.label}</td>
                  <td>{group.totals.requests}</td>
                  <td><TokenCell summary={group.totals.totalTokens} /></td>
                  <td>{group.totals.reportedCostUsd === null ? <span className="rc-unknown">Unavailable</span> : formatUsd(group.totals.reportedCostUsd)}</td>
                  <td>{group.totals.unknownCostRequests}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rc-usage-section">
        <h4>By model</h4>
        <div className="rc-table-wrap">
          <table className="rc-table">
            <thead>
              <tr><th>Model</th><th>Requests</th><th>Total tokens</th><th>Reported cost</th></tr>
            </thead>
            <tbody>
              {usage.summary.byModel.map((group) => (
                <tr key={`model-${group.key}`}>
                  <td>{group.label}</td>
                  <td>{group.totals.requests}</td>
                  <td><TokenCell summary={group.totals.totalTokens} /></td>
                  <td>{group.totals.reportedCostUsd === null ? <span className="rc-unknown">Unavailable</span> : formatUsd(group.totals.reportedCostUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rc-usage-section">
        <h4>Per request</h4>
        <div className="rc-table-wrap">
          <table className="rc-table">
            <thead>
              <tr>
                <th>Time</th><th>Agent</th><th>Stage</th><th>Model</th>
                <th>Prompt</th><th>Completion</th><th>Total</th>
                <th>Source</th><th>Cost</th><th>Latency</th>
              </tr>
            </thead>
            <tbody>
              {usage.rows.map((row) => (
                <tr key={row.id}>
                  <td>{formatDateTime(row.startedAt ?? row.endedAt)}</td>
                  <td>{row.agent}</td>
                  <td>{row.stage ?? "—"}</td>
                  <td>{row.model ? shortId(row.model) : "—"}</td>
                  <td>{formatTokens(row.promptTokens)}</td>
                  <td>{formatTokens(row.completionTokens)}</td>
                  <td>{formatTokens(row.totalTokens)}</td>
                  <td>{row.costSource ?? "unavailable"}</td>
                  <td>
                    {row.actualCostUsd !== null
                      ? formatUsd(row.actualCostUsd)
                      : row.estimatedCostUsd !== null
                        ? `~${formatUsd(row.estimatedCostUsd)}`
                        : <span className="rc-unknown">Unavailable</span>}
                  </td>
                  <td>{formatDuration(row.latencyMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!usage.reviewUsageAvailable && (
          <p className="rc-muted">Review-agent usage is unavailable because its table is not present in this deployment.</p>
        )}
      </section>

      {(verification || deployment) && (
        <section className="rc-usage-section">
          <h4>Verification and deployment (project-scoped)</h4>
          <dl className="rc-usage-grid">
            {verification && (
              <>
                <div><dt>Verification status</dt><dd>{verification.status}</dd></div>
                <div><dt>Build passed</dt><dd>{verification.buildPassed === null ? "Unavailable" : verification.buildPassed ? "Yes" : "No"}</dd></div>
                <div><dt>Runtime started</dt><dd>{verification.runtimeStarted === null ? "Unavailable" : verification.runtimeStarted ? "Yes" : "No"}</dd></div>
                <div><dt>Health passed</dt><dd>{verification.healthPassed === null ? "Unavailable" : verification.healthPassed ? "Yes" : "No"}</dd></div>
              </>
            )}
            {deployment && (
              <>
                <div><dt>Deployment provider</dt><dd>{deployment.provider}</dd></div>
                <div><dt>Deployment status</dt><dd>{deployment.status}</dd></div>
                <div><dt>Last published</dt><dd>{formatDateTime(deployment.lastPublishedAt)}</dd></div>
              </>
            )}
          </dl>
        </section>
      )}
    </div>
  );
}

// ── Historical runs ────────────────────────────────────────────────────────

export function RuntimeHistoryPanel({
  runs,
  loading,
  hasMore,
  error,
  selectedRunId,
  onSelect,
  onLoadMore,
  onReload,
}: {
  runs: RuntimeRunSummary[];
  loading: boolean;
  hasMore: boolean;
  error: { message: string } | null;
  selectedRunId: string | null;
  onSelect: (runId: string) => void;
  onLoadMore: () => void;
  onReload: () => void;
}) {
  if (error) {
    return (
      <div className="rc-panel-note">
        <p>{error.message}</p>
        <button type="button" className="rc-btn" onClick={onReload}>Retry</button>
      </div>
    );
  }
  if (runs.length === 0) {
    return <p className="rc-empty">{loading ? "Loading generation history…" : "No generation run has been recorded for this project."}</p>;
  }

  return (
    <div className="rc-history">
      <div className="rc-table-wrap">
        <table className="rc-table">
          <thead>
            <tr>
              <th>Started</th><th>Status</th><th>Stage</th><th>Request</th>
              <th>Duration</th><th>Files</th><th>Checks</th><th>Tokens</th><th>Cost</th><th>Error</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => (
              <tr
                key={run.runId}
                data-selected={run.runId === selectedRunId}
                onClick={() => onSelect(run.runId)}
                tabIndex={0}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") onSelect(run.runId);
                }}
              >
                <td>{formatDateTime(run.startedAt)}</td>
                <td><span className="rc-run-status" data-status={run.status}>{run.status}</span></td>
                <td>{run.stage}</td>
                <td><code>{run.requestId ? shortId(run.requestId) : "—"}</code></td>
                <td>{formatDuration(run.durationMs)}</td>
                <td>{run.filesWritten}</td>
                <td>{run.checkpointCount}</td>
                <td>{formatTokens(run.totalTokens)}</td>
                <td>{run.costKnown ? formatUsd(run.reportedCostUsd) : <span className="rc-unknown">Unavailable</span>}</td>
                <td>{run.errorCode ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="rc-history-footer">
        {hasMore && (
          <button type="button" className="rc-btn" onClick={onLoadMore} disabled={loading}>
            {loading ? "Loading…" : "Load older runs"}
          </button>
        )}
        <button type="button" className="rc-btn" onClick={onReload} disabled={loading}>Refresh</button>
      </div>
    </div>
  );
}
