/**
 * ═══ MAVLY MCP — RATE LIMITING ══════════════════════════════════════════════
 *
 * Per-principal, per-tool limits, built on the repository's existing window limiter
 * (`src/lib/integrations/rate-limit.ts`) rather than a second implementation.
 *
 * ── WHY IN-PROCESS AND NOT THE DATABASE ─────────────────────────────────────
 *
 * Migration 23's `consume_integration_rate_limit` is payment-scoped: its operation
 * column is constrained to `order_create` and `payment_verify`. Reusing it would mean
 * widening a payment control's constraint, which is not a change to make for an
 * unrelated feature.
 *
 * So this is in-process, and the limitation is stated rather than hidden: it is
 * per-instance, so N instances allow N times the limit. That is the same trade-off
 * `src/lib/hosting/publish-limits.ts` already makes.
 *
 * ⚠️ A DURABLE LIMITER IS A FOLLOW-UP, NOT A PRETENDED CAPABILITY.
 */

import { createWindowLimiter, type LimitDecision, type WindowLimiter } from "@/lib/integrations/rate-limit";

export interface McpRateLimitInput {
  principalId: string;
  toolName: string;
  limit: number;
  windowSeconds: number;
}

export interface McpRateLimiter {
  /** Consume one invocation for this principal and tool. */
  consume(input: McpRateLimitInput, now?: number): LimitDecision;
  reset(): void;
}

/**
 * One limiter per (principal, tool) pair.
 *
 * ⚠️ KEYING BY TOOL AS WELL AS PRINCIPAL is deliberate: a client cannot exhaust its
 * budget on a cheap read tool and then be unable to deploy. Each tool has its own
 * window, so limits are per-operation rather than per-connection.
 */
export function createMcpRateLimiter(): McpRateLimiter {
  const limiters = new Map<string, WindowLimiter>();

  return {
    consume(input: McpRateLimitInput, now = Date.now()): LimitDecision {
      const key = `${input.principalId}::${input.toolName}`;
      let limiter = limiters.get(key);
      if (!limiter) {
        limiter = createWindowLimiter({
          perKeyLimit: input.limit,
          perKeyWindowMs: input.windowSeconds * 1000,
          // The per-key limit is the real control; the global bound here is a
          // backstop against unbounded key growth, not a second policy.
          globalLimit: input.limit * 100,
          globalWindowMs: input.windowSeconds * 1000,
        });
        limiters.set(key, limiter);
      }
      return limiter.consume(input.principalId, now);
    },
    reset(): void {
      limiters.clear();
    },
  };
}

/**
 * A global limiter across all principals, to bound total work on the instance.
 *
 * ⚠️ A BACKSTOP, NOT A SUBSTITUTE FOR THE PER-PRINCIPAL LIMIT. It exists so many
 * distinct principals cannot collectively saturate the instance.
 */
export function createGlobalMcpLimiter(limit: number, windowSeconds: number): WindowLimiter {
  return createWindowLimiter({
    perKeyLimit: limit,
    perKeyWindowMs: windowSeconds * 1000,
    globalLimit: limit,
    globalWindowMs: windowSeconds * 1000,
  });
}
