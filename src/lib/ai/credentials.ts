/**
 * ═══ PROVIDER CREDENTIAL HYGIENE — ONE PARSER, NO GUESSING ═══════════════════
 *
 * `OPENROUTER_API_KEY` is a server-only environment value, so Mavly cannot see
 * how it was pasted into Vercel, Railway or a local `.env.local`. In practice a
 * dashboard paste can carry a pair of surrounding quotes, a `Bearer ` prefix or
 * a trailing newline. OpenRouter answers any of those with
 *
 *   401 {"error":{"message":"User not found","code":401}}
 *
 * which looks identical to a revoked key and gives the operator nothing to act
 * on. This module turns the raw value into exactly one of three states:
 *
 *   · `missing`    — no value was provided at all;
 *   · `malformed`  — a value was provided but cannot be a key, with a reason;
 *   · `configured` — a normalized key that is safe to send.
 *
 * ⚠️ THE KEY NEVER LEAVES THIS MODULE IN A LOG OR AN ERROR STRING. The only
 * derived value that may be logged is a short SHA-256 fingerprint, which lets an
 * operator compare a deployed value with a separately verified expected
 * fingerprint without revealing either key.
 *
 * ⚠️ A MALFORMED VALUE IS NOT REPAIRED SILENTLY. Surrounding quotes, a `Bearer `
 * prefix and whitespace are removed because they are paste artifacts, never part
 * of a key. Anything else is refused locally as `CONFIGURATION` before a paid
 * request is sent.
 *
 * ⚠️ THIS IS NOT AN AUTHENTICATION CHECK. A well-formed key can still be revoked
 * or belong to a deleted account; only the provider can answer that. See
 * `src/lib/ai/provider-key-check.ts` for the bounded, non-billable probe.
 */

import { createHash } from "node:crypto";

export const OPENROUTER_API_KEY_ENV = "OPENROUTER_API_KEY";

export type OpenRouterCredentialState = "missing" | "malformed" | "configured";

export interface OpenRouterCredential {
  state: OpenRouterCredentialState;
  /** Present only for `configured`; never exported through an API response. */
  key: string | null;
  /** Short, non-reversible identifier safe for structured logs. */
  fingerprint: string | null;
  /** A user/operator-safe reason, never the key itself. */
  problem: string | null;
}

export type OpenRouterCredentialEnvironment = Readonly<
  Record<string, string | undefined>
>;

/** Remove paste artifacts that are never part of an OpenRouter key. */
export function normalizeOpenRouterKey(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let value = raw.trim();
  if (!value) return null;

  /**
   * Strip one layer of matching quotes. A dashboard or `.env` file can preserve
   * them literally; a key itself never starts and ends with the same quote.
   */
  const quoted = /^(["'])([\s\S]*)\1$/.exec(value);
  if (quoted) value = quoted[2].trim();

  value = value.replace(/^Bearer\s+/i, "").trim();
  return value || null;
}

/**
 * Why this normalized value cannot be sent as a bearer credential, or `null`.
 *
 * ⚠️ THIS DOES NOT PROVE THE KEY BELONGS TO OPENROUTER. A syntactically safe value
 * can still be revoked, belong to a deleted account or be the wrong provider's
 * token. Only the provider can answer that, which is why the explicit,
 * non-billable check in `provider-key-check.ts` exists. Rejecting a value here is
 * limited to things that cannot be a bearer token at all, so a test placeholder
 * or a future key format is not mislabelled as a broken paste.
 */
export function openRouterKeyProblem(key: string): string | null {
  if (/\s/.test(key)) return "contains whitespace or a line break";
  if (key.length < 4) return "is too short to be a credential";
  if (key.length > 512) return "is longer than any supported credential";
  if (/[^\x21-\x7E]/.test(key)) return "contains characters a bearer token cannot contain";
  return null;
}

/** A short SHA-256 prefix. Safe to log; cannot be used to reconstruct the key. */
export function credentialFingerprint(key: string): string {
  return `sha256:${createHash("sha256").update(key, "utf8").digest("hex").slice(0, 12)}`;
}

export function readOpenRouterCredential(
  env: OpenRouterCredentialEnvironment = process.env,
): OpenRouterCredential {
  const normalized = normalizeOpenRouterKey(env[OPENROUTER_API_KEY_ENV]);
  if (!normalized) {
    return { state: "missing", key: null, fingerprint: null, problem: "is not configured" };
  }

  const problem = openRouterKeyProblem(normalized);
  if (problem) {
    return {
      state: "malformed",
      key: null,
      fingerprint: null,
      problem: `${problem} after normalization`,
    };
  }

  return {
    state: "configured",
    key: normalized,
    fingerprint: credentialFingerprint(normalized),
    problem: null,
  };
}

/**
 * The operator-safe sentence stored in a run/log when the credential itself is
 * unusable. The provider's own 401 body is deliberately not included: it is
 * ambiguous between "bad paste" and "revoked key", and it is not actionable.
 */
export function openRouterCredentialError(credential: OpenRouterCredential): string {
  if (credential.state === "configured") {
    return "The OpenRouter credential is configured.";
  }
  if (credential.state === "missing") {
    return `${OPENROUTER_API_KEY_ENV} is not configured on this server.`;
  }
  return `${OPENROUTER_API_KEY_ENV} ${credential.problem}. Correct the server-only secret; no request was sent to OpenRouter.`;
}
