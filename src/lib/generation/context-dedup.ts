/**
 * Context deduplication metrics.
 *
 * The existing context engine selects a bounded file plan per invocation. This
 * pure helper measures whether the SAME source bodies are being injected again
 * across attempts, which was one of the suspected token costs in the incident.
 * It never changes what is sent; it produces evidence so the existing
 * observability layer can report repeated context instead of guessing.
 */

export interface ContextSnapshot {
  /** Stable hash of each included source body for one invocation. */
  contentHashes: readonly string[];
  /** Optional attribution for the hashes. */
  purpose?: string;
}

export interface ContextDedupReport {
  totalInclusions: number;
  uniqueContentHashes: number;
  repeatedInclusions: number;
  repeatedHashes: string[];
  /** 0 = no repetition, 1 = every inclusion was a repeat. */
  repetitionRatio: number;
}

export function measureContextRepetition(snapshots: readonly ContextSnapshot[]): ContextDedupReport {
  const counts = new Map<string, number>();
  let total = 0;
  for (const snapshot of snapshots) {
    for (const hash of snapshot.contentHashes) {
      if (!hash) continue;
      total += 1;
      counts.set(hash, (counts.get(hash) ?? 0) + 1);
    }
  }
  const repeatedHashes = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([hash]) => hash)
    .sort();
  const repeatedInclusions = [...counts.values()]
    .reduce((sum, count) => sum + Math.max(0, count - 1), 0);
  return {
    totalInclusions: total,
    uniqueContentHashes: counts.size,
    repeatedInclusions,
    repeatedHashes,
    repetitionRatio: total > 0 ? repeatedInclusions / total : 0,
  };
}
