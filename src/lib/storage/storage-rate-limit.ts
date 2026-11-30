/**
 * ═══ UNIFIED STORAGE — BEST-EFFORT PER-INSTANCE RATE LIMIT (PURE) ═══════════
 *
 * This is a process-local sliding window, exactly like the existing image
 * admission window. It is a speed bump, not a shared limit: a multi-instance
 * deployment can multiply it. The database quota is the durable limit and the
 * only one the system claims.
 *
 * ⚠️ DO NOT DESCRIBE THIS AS A DISTRIBUTED RATE LIMIT.
 */

export type StorageRateAction = "init" | "complete" | "download" | "delete" | "publish";

export interface StorageRateConfig {
  limit: number;
  windowMs: number;
}

export const STORAGE_RATE_LIMITS: Record<StorageRateAction, StorageRateConfig> = {
  init: { limit: 30, windowMs: 60_000 },
  complete: { limit: 60, windowMs: 60_000 },
  download: { limit: 120, windowMs: 60_000 },
  delete: { limit: 30, windowMs: 60_000 },
  publish: { limit: 20, windowMs: 60_000 },
};

const buckets = new Map<string, number[]>();

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

export function consumeStorageRateLimit(input: {
  userId: string;
  action: StorageRateAction;
  now?: number;
  config?: StorageRateConfig;
}): RateLimitResult {
  const config = input.config ?? STORAGE_RATE_LIMITS[input.action];
  const now = input.now ?? Date.now();
  const key = `${input.userId}:${input.action}`;
  const cutoff = now - config.windowMs;

  const timestamps = (buckets.get(key) ?? []).filter((value) => value > cutoff);
  if (timestamps.length >= config.limit) {
    const oldest = timestamps[0] ?? now;
    buckets.set(key, timestamps);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.max(1, Math.ceil((oldest + config.windowMs - now) / 1000)),
    };
  }

  timestamps.push(now);
  buckets.set(key, timestamps);

  // Bound memory in a long-lived process without a background timer.
  if (buckets.size > 5_000) {
    for (const [storedKey, values] of buckets) {
      if (values.every((value) => value <= cutoff)) buckets.delete(storedKey);
    }
  }

  return {
    allowed: true,
    remaining: Math.max(0, config.limit - timestamps.length),
    retryAfterSeconds: 0,
  };
}

/** Test seam only: clear every window. */
export function resetStorageRateLimits(): void {
  buckets.clear();
}
