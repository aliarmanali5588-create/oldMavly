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

const DEFAULT_OVERHEAD_TOKENS = 1_200;
const DEFAULT_USABLE_FRACTION = 0.85;
const DEFAULT_BYTES_PER_TOKEN = 3;

/** Estimate the response tokens needed to emit one file completely. */
export function estimateFileOutputTokens(
  file: PlannedFile,
  config: OutputBudgetConfig,
): number {
  const bytesPerToken = Math.max(1, Math.floor(config.bytesPerToken ?? DEFAULT_BYTES_PER_TOKEN));
  const body = Math.ceil(Math.max(0, file.estimatedBytes) / bytesPerToken);
  // Per-file JSON keys, path and escaping margin.
  const perFileOverhead = 120;
  return body + perFileOverhead;
}

/**
 * Build a file-aware output plan. Oversized files are never silently sent: they
 * are returned in `decomposePaths` so the existing planner can split them into
 * smaller components or a targeted diff before any provider call.
 */
export function planFileOutput(
  files: readonly PlannedFile[],
  config: OutputBudgetConfig,
): FileOutputPlan {
  const overhead = Math.max(0, Math.floor(config.responseOverheadTokens ?? DEFAULT_OVERHEAD_TOKENS));
  const fraction = Math.max(0.1, Math.min(1, config.usableFraction ?? DEFAULT_USABLE_FRACTION));
  const usableOutputTokens = Math.max(1, Math.floor(config.modelMaxOutputTokens * fraction) - overhead);
  const maxGroupBytes = Math.max(1, Math.floor(config.maxGroupBytes ?? 48_000));
  const maxGroupFiles = Math.max(1, Math.floor(config.maxGroupFiles ?? 8));

  const estimates = files.map((file) => {
    const estimatedOutputTokens = estimateFileOutputTokens(file, config);
    const oversized = estimatedOutputTokens > usableOutputTokens;
    return {
      path: file.path,
      estimatedBytes: file.estimatedBytes,
      estimatedOutputTokens,
      oversized,
      suggestedParts: oversized ? Math.ceil(estimatedOutputTokens / Math.max(1, Math.floor(usableOutputTokens * 0.7))) : 1,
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
      usableOutputTokens,
      maxFileOutputTokens: usableOutputTokens,
      maxGroupBytes,
      maxGroupFiles,
    },
  };
}
