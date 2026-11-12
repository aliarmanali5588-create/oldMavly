/**
 * ═══ IS THE CONFIGURED OPENROUTER KEY ACCEPTED? (NON-BILLABLE) ════════════════
 *
 * A generation run is an expensive way to discover that the provider credential
 * was revoked: the run reaches the manifest call, OpenRouter answers
 * `401 {"error":{"message":"User not found"}}`, and the user sees a failure they
 * cannot act on.
 *
 * OpenRouter exposes `GET /api/v1/key`, which authenticates the key and returns
 * its own metadata without creating a completion or charging tokens. This module
 * calls exactly that fixed URL with a bounded timeout and returns a classification
 * plus a small, non-secret summary.
 *
 * ⚠️ FIXED ORIGIN, NEVER A CALLER-SUPPLIED URL. No redirects, no retries, one
 * small response cap, and the key is never echoed in the result.
 *
 * ⚠️ THIS PROVES AUTHENTICATION ONLY. A valid key can still hit a rate limit, a
 * model restriction or an exhausted balance; those are reported by the generation
 * path, not invented here.
 */

import {
  OPENROUTER_API_KEY_ENV,
  readOpenRouterCredential,
  type OpenRouterCredential,
} from "./credentials";

const OPENROUTER_KEY_URL = "https://openrouter.ai/api/v1/key";
const CHECK_TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 64 * 1024;

export type ProviderKeyCheckStatus =
  | "valid"
  | "unauthorized"
  | "rate_limited"
  | "provider_error"
  | "unreachable"
  | "not_configured"
  | "malformed";

export interface ProviderKeyCheck {
  status: ProviderKeyCheckStatus;
  /** A short, secret-free explanation for the operator. */
  detail: string;
  httpStatus: number | null;
  /** Safe provider metadata, when the provider returned it. */
  label: string | null;
  isFreeTier: boolean | null;
  usageUsd: number | null;
  limitUsd: number | null;
  fingerprint: string | null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringOf(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 120) : null;
}

function base(credential: OpenRouterCredential): Omit<ProviderKeyCheck, "status" | "detail"> {
  return {
    httpStatus: null,
    label: null,
    isFreeTier: null,
    usageUsd: null,
    limitUsd: null,
    fingerprint: credential.fingerprint,
  };
}

export async function checkOpenRouterKey(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderKeyCheck> {
  const credential = readOpenRouterCredential(env);
  if (credential.state === "missing") {
    return {
      status: "not_configured",
      detail: `${OPENROUTER_API_KEY_ENV} is not configured on this server.`,
      ...base(credential),
    };
  }
  if (credential.state === "malformed" || !credential.key) {
    return {
      status: "malformed",
      detail: `${OPENROUTER_API_KEY_ENV} ${credential.problem}. No request was sent to OpenRouter.`,
      ...base(credential),
    };
  }

  let response: Response;
  try {
    response = await fetchImpl(OPENROUTER_KEY_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${credential.key}`,
        Accept: "application/json",
      },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch (error) {
    const timeout =
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError");
    return {
      status: "unreachable",
      detail: timeout
        ? `OpenRouter did not answer the credential check within ${CHECK_TIMEOUT_MS / 1_000} s.`
        : "OpenRouter could not be reached for the credential check.",
      ...base(credential),
    };
  }

  const text = await response.text().catch(() => "");
  const bounded = text.slice(0, MAX_BODY_BYTES);
  let payload: unknown = null;
  try {
    payload = bounded ? JSON.parse(bounded) : null;
  } catch {
    // Keep the status; a proxy may have answered with non-JSON text.
  }

  if (response.status === 401 || response.status === 403) {
    return {
      status: "unauthorized",
      detail:
        `OpenRouter rejected the configured key (HTTP ${response.status}). ` +
        `Rotate ${OPENROUTER_API_KEY_ENV} in every server runtime that executes generation ` +
        "(Vercel and the Railway worker service) with a key from the same OpenRouter account.",
      ...base(credential),
      httpStatus: response.status,
    };
  }
  if (response.status === 429) {
    return {
      status: "rate_limited",
      detail: "OpenRouter rate-limited the credential check. Try again shortly.",
      ...base(credential),
      httpStatus: response.status,
    };
  }
  if (!response.ok) {
    return {
      status: "provider_error",
      detail: `OpenRouter answered the credential check with HTTP ${response.status}.`,
      ...base(credential),
      httpStatus: response.status,
    };
  }

  const data =
    payload && typeof payload === "object" && "data" in payload
      ? (payload as { data?: unknown }).data
      : payload;
  const record =
    data && typeof data === "object" && !Array.isArray(data)
      ? (data as Record<string, unknown>)
      : {};

  return {
    status: "valid",
    detail: "OpenRouter accepted the configured key.",
    httpStatus: response.status,
    label: stringOf(record.label),
    isFreeTier: typeof record.is_free_tier === "boolean" ? record.is_free_tier : null,
    usageUsd: finiteNumber(record.usage),
    limitUsd: finiteNumber(record.limit),
    fingerprint: credential.fingerprint,
  };
}
