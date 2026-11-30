/**
 * File-aware output budgeting.
 *
 * The login incident showed a single planned file (`app/login/page.tsx`) that
 * could not fit in one provider response even after a compact retry. Existing
 * recovery normalized `finish_reason: length` correctly, but only AFTER the
 * provider had been paid for an impossible request.
 *
 * This pure module moves the decision before the call:
 *
 *   · estimate each planned file's output, including structured-response
 *     overhead;
 *   · compare against the model's real maximum minus a safety reserve;
 *   · mark oversized files for decomposition into smaller dependency-aware
 *     groups instead of asking the model for an impossible single response;
 *   · group the remaining files within a byte ceiling.
 *
 * It never calls a provider, never writes files, and never changes an existing
 * verified checkpoint. It is advisory input to the existing batch planner.
 */

export interface PlannedFile {
  path: string;
  /** Existing or estimated source bytes for the file. */
  estimatedBytes: number;
}

export interface OutputBudgetConfig {
  /** Provider's hard maximum output tokens for the chosen model. */
  modelMaxOutputTokens: number;
  /** Tokens reserved for JSON envelope, keys and prose around file bodies. */
  responseOverheadTokens?: number;
  /** Safety margin below the hard ceiling. Default 0.85. */
  usableFraction?: number;
  /** Approximate bytes per output token. Default 3. */
  bytesPerToken?: number;
  /** Maximum estimated bytes for one generation group. Default 48k. */
  maxGroupBytes?: number;
  /** Maximum number of files in one group. Default 8. */
  maxGroupFiles?: number;
  /**
   * The ceiling ONE provider call will actually request.
   *
   * ⚠️ THIS IS NOT `modelMaxOutputTokens`. The batch call requests its own
   * scaled ceiling, and the two were inconsistent: the preflight compared a
   * 48 KB group against the model's 24k maximum while the request was capped at
   * 12k tokens (~36 KB). A 36–57 KB stylesheet therefore passed the preflight
   * and could never fit the call it was sent in, which is exactly the failure
   * that produced `OUTPUT_LIMIT` twice on `app/globals.css`. Pass the real
   * per-call ceiling here so the check and the request agree.
   */
  effectiveOutputTokens?: number;
}

export interface FileOutputEstimate {
  path: string;
  estimatedBytes: number;
  estimatedOutputTokens: number;
  /** True when this file cannot fit in one response and must be decomposed. */
  oversized: boolean;
  /** Suggested component count when oversized. */
  suggestedParts: number;
}

export interface FileOutputPlan {
  estimates: FileOutputEstimate[];
  /** Oversized paths that must be decomposed before generation. */
  decomposePaths: string[];
  /** Safe files grouped within the byte/file ceilings. */
  groups: string[][];
  /** Files excluded from groups because they need decomposition first. */
  deferredPaths: string[];
  config: {
    usableOutputTokens: number;
    maxFileOutputTokens: number;
    maxGroupBytes: number;
    maxGroupFiles: number;
  };
}

export const DEFAULT_OVERHEAD_TOKENS = 1_200;
export const DEFAULT_USABLE_FRACTION = 0.85;
export const DEFAULT_BYTES_PER_TOKEN = 3;
/** Smallest ceiling worth asking for; below this a request is not useful. */
export const MIN_OUTPUT_TOKENS = 2_000;

/**
 * Tokens a single response may actually use for file bodies.
 *
 * The hard model maximum is not spendable output: it must keep a safety margin
 * and leave room for the JSON envelope that carries the files. Everything that
 * decides whether a file can be generated in one response derives the number
 * from here, so the preflight and the requested `max_tokens` cannot drift.
 */
export function usableOutputTokens(
  modelMaxOutputTokens: number,
  config: Pick<OutputBudgetConfig, "responseOverheadTokens" | "usableFraction"> = {},
): number {
  const overhead = Math.max(0, Math.floor(config.responseOverheadTokens ?? DEFAULT_OVERHEAD_TOKENS));
  const fraction = Math.max(0.1, Math.min(1, config.usableFraction ?? DEFAULT_USABLE_FRACTION));
  const max = Number.isFinite(modelMaxOutputTokens) ? Math.max(0, modelMaxOutputTokens) : 0;
  /**
   * ⚠️ Never floor this at a "useful" minimum: a small model would then be asked
   * for more than it can return. The minimum belongs to the request builder,
   * which clamps to this ceiling — not to the ceiling itself.
   */
  return Math.max(1, Math.floor(max * fraction) - overhead);
}

/**
 * Output tokens needed to emit `bytes` of file bodies completely, including the
 * per-response envelope reserve. That reserve is paid once per response, so a
 * caller that knows how many files it is asking for still only needs this.
 */
export function outputTokensForBytes(
  bytes: number,
  config: Pick<OutputBudgetConfig, "responseOverheadTokens" | "bytesPerToken"> = {},
): number {
  const bytesPerToken = Math.max(1, Math.floor(config.bytesPerToken ?? DEFAULT_BYTES_PER_TOKEN));
  const overhead = Math.max(0, Math.floor(config.responseOverheadTokens ?? DEFAULT_OVERHEAD_TOKENS));
  const body = Math.ceil(Math.max(0, bytes) / bytesPerToken);
  return body + overhead;
}

/**
 * The ceiling to request for one response carrying `bytes` of source.
 *
 * Scaled to the work, never above what the model can really spend, and never
 * below the smallest useful request. A tiny file keeps a small ceiling; a large
 * one gets everything the model has instead of being silently clamped to a
 * fraction of it.
 */
export function outputCeilingForBytes(
  bytes: number,
  modelMaxOutputTokens: number,
  config: Pick<OutputBudgetConfig, "responseOverheadTokens" | "usableFraction" | "bytesPerToken"> = {},
): number {
  const usable = usableOutputTokens(modelMaxOutputTokens, config);
  const needed = outputTokensForBytes(bytes, config);
  return Math.min(usable, Math.max(Math.min(MIN_OUTPUT_TOKENS, usable), needed));
}

/**
 * Estimate the response tokens needed to emit one file completely.
 *
 * ⚠️ THIS IS THE SAME CONTRACT AS THE REQUEST, NOT A SECOND ONE. It used to add
 * a 120-token "per-file" margin while `outputTokensForBytes` reserved 1,200 for
 * the response envelope. Two reserves for one response let a file be declared
 * feasible by this helper and infeasible by the group helper with identical
 * input — the 8.1 KB–11.3 KB band that passed preflight and then truncated.
 *
 * A single file IS one response, so its requirement is exactly the response
 * requirement. Callers that sum a group must NOT add these together; they call
 * `outputTokensForBytes(groupBytes)` so the envelope is paid once.
 */
export function estimateFileOutputTokens(
  file: PlannedFile,
  config: OutputBudgetConfig,
): number {
  return outputTokensForBytes(file.estimatedBytes, config);
}

/**
 * ═══ ONE OUTPUT-BUDGET CONTRACT ═════════════════════════════════════════════
 *
 * Every decision about whether a file can be generated in one response derives
 * from the three functions above:
 *
 *   usableOutputTokens(modelMax)        → what the model may really spend
 *   outputTokensForBytes(bytes)         → what one response needs for `bytes`
 *   outputCeilingForBytes(bytes, model) → what one request should ask for
 *
 * The provider adapter clamps the request to `model.maxOutputTokens`, so a
 * caller must pass the model that will ACTUALLY execute the request. Passing the
 * engine model for a batch that a different coder model will write is the defect
 * this contract exists to prevent.
 */

/**
 * Build a file-aware output plan. Oversized files are never silently sent: they
 * are returned in `decomposePaths` so the existing planner can split them into
 * smaller components or a targeted diff before any provider call.
 *
 * `groups` is advisory. Production grouping is `buildLegacyBatches` +
 * `partitionCoderBatch` in `agent.ts`; this plan's job is the feasibility check.
 */
export function planFileOutput(
  files: readonly PlannedFile[],
  config: OutputBudgetConfig,
): FileOutputPlan {
  const usable = usableOutputTokens(config.modelMaxOutputTokens, config);
  // The per-call ceiling is what the file must fit, not the model's maximum.
  const perCallCeiling = Math.max(
    1,
    Math.min(
      usable,
      Math.floor(config.effectiveOutputTokens ?? usable),
    ),
  );
  const maxGroupBytes = Math.max(1, Math.floor(config.maxGroupBytes ?? 48_000));
  const maxGroupFiles = Math.max(1, Math.floor(config.maxGroupFiles ?? 8));

  const estimates = files.map((file) => {
    const estimatedOutputTokens = estimateFileOutputTokens(file, config);
    const oversized = estimatedOutputTokens > perCallCeiling;
    return {
      path: file.path,
      estimatedBytes: file.estimatedBytes,
      estimatedOutputTokens,
      oversized,
      suggestedParts: oversized ? Math.ceil(estimatedOutputTokens / Math.max(1, Math.floor(perCallCeiling * 0.7))) : 1,
    };
  });

  const decomposePaths = estimates.filter((item) => item.oversized).map((item) => item.path);
  const deferredPaths = new Set(decomposePaths);
  const safe = estimates.filter((item) => !deferredPaths.has(item.path));

  const groups: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;
  for (const item of safe) {
    if (current.length > 0 && (current.length >= maxGroupFiles || currentBytes + item.estimatedBytes > maxGroupBytes)) {
      groups.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item.path);
    currentBytes += item.estimatedBytes;
  }
  if (current.length > 0) groups.push(current);

  return {
    estimates,
    decomposePaths,
    groups,
    deferredPaths: [...deferredPaths],
    config: {
      usableOutputTokens: usable,
      maxFileOutputTokens: perCallCeiling,
      maxGroupBytes,
      maxGroupFiles,
    },
  };
}
