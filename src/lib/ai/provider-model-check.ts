import { createHash } from "node:crypto";

import {
  OPENROUTER_API_KEY_ENV,
  readOpenRouterCredential,
  type OpenRouterCredential,
  type OpenRouterCredentialEnvironment,
} from "./credentials";
import { ENGINEERING_MODEL_ID } from "./models";

/**
 * ═══ EXACT-MODEL ACCESS, ASKED OF THE PROVIDER ══════════════════════════════
 *
 * `src/lib/ai/provider-key-check.ts` answers "is this key alive". It does not
 * answer "may this account use `deepseek/deepseek-v4.1-flash`", and those are
 * different questions: a valid key can belong to an account that has no access
 * to the approved model. Routing on the first answer alone is how a deployment
 * ends up sending a request it cannot serve.
 *
 * This module asks the second question, against OpenRouter's own per-account
 * model listing (`/api/v1/models/user`), which is:
 *
 *   · non-billable — it is a listing, not a completion;
 *   · authoritative — it is the account's actual entitlement, not a public
 *     catalog that every account can see;
 *   · exact — it answers for one model id, not for "some model".
 *
 * ⚠️ THE ANSWER IS A STATUS, NOT A BOOLEAN. "Not configured", "rejected the
 * key", "rate-limited" and "does not list the model" are four different
 * operator problems with four different fixes, and collapsing them into
 * `false` is what makes a fail-closed system impossible to diagnose.
 *
 * ⚠️ THIS MAKES A NETWORK CALL. Callers that run once per request must not use
 * it as a hot-path gate without a cache; the durable generation worker and the
 * provider-check route are the intended callers. `cachedOpenRouterModelAccess()`
 * below is the cached form, and it is what the per-attempt chat path uses.
 */

const OPENROUTER_USER_MODELS_URL = "https://openrouter.ai/api/v1/models/user";
const CHECK_TIMEOUT_MS = 8_000;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export type ProviderModelCheckStatus =
  | "available"
  | "unavailable"
  | "unauthorized"
  | "rate_limited"
  | "provider_error"
  | "unreachable"
  | "not_configured"
  | "malformed";

export interface ProviderModelCheck {
  modelId: typeof ENGINEERING_MODEL_ID;
  status: ProviderModelCheckStatus;
  verified: boolean;
  detail: string;
  httpStatus: number | null;
  credentialFingerprint: string | null;
}

function result(
  credential: OpenRouterCredential,
  status: ProviderModelCheckStatus,
  detail: string,
  httpStatus: number | null = null,
): ProviderModelCheck {
  return {
    modelId: ENGINEERING_MODEL_ID,
    status,
    verified: status === "available",
    detail,
    httpStatus,
    credentialFingerprint: credential.fingerprint,
  };
}

async function boundedBody(response: Response): Promise<string | null> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) return null;
  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

export async function checkOpenRouterModelAccess(
  env: OpenRouterCredentialEnvironment = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderModelCheck> {
  const credential = readOpenRouterCredential(env);
  if (credential.state === "missing") {
    return result(
      credential,
      "not_configured",
      `${OPENROUTER_API_KEY_ENV} is not configured on this server.`,
    );
  }
  if (credential.state === "malformed" || !credential.key) {
    return result(
      credential,
      "malformed",
      `${OPENROUTER_API_KEY_ENV} ${credential.problem}. No request was sent to OpenRouter.`,
    );
  }

  let response: Response;
  try {
    response = await fetchImpl(OPENROUTER_USER_MODELS_URL, {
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
    return result(
      credential,
      "unreachable",
      timeout
        ? `OpenRouter did not answer the model-access check within ${CHECK_TIMEOUT_MS / 1_000} s.`
        : "OpenRouter could not be reached for the model-access check.",
    );
  }

  if (response.status === 401 || response.status === 403) {
    /**
     * ⚠️ 401 AND 403 ARE DIFFERENT OPERATOR PROBLEMS.
     *
     * OpenRouter documents them separately for this endpoint: 401 is
     * "authentication required or invalid credentials" (a missing, revoked or
     * wrong-account key) while 403 is "authentication successful but
     * insufficient permissions" (the key is real but is not allowed to perform
     * this operation). Both stay `unauthorized` because the database contract in
     * migrations 68/86 constrains the status vocabulary, but the sentence an
     * operator reads must not collapse them: rotating a good key does not fix a
     * permission refusal, and asking support for scope does not fix a revoked
     * key. The HTTP status is kept in `httpStatus` so the worker event can show
     * which one actually happened.
     */
    return result(
      credential,
      "unauthorized",
      response.status === 403
        ? "OpenRouter accepted this runtime's key but refused to list the account's models (HTTP 403). " +
            "The credential is valid but is not permitted to perform this operation."
        : "OpenRouter rejected this runtime's key (HTTP 401). " +
            "The credential is missing, invalid, revoked or belongs to a different account.",
      response.status,
    );
  }
  if (response.status === 429) {
    return result(
      credential,
      "rate_limited",
      "OpenRouter rate-limited the model-access check. Try again shortly.",
      response.status,
    );
  }
  if (!response.ok) {
    return result(
      credential,
      "provider_error",
      `OpenRouter answered the model-access check with HTTP ${response.status}.`,
      response.status,
    );
  }

  const body = await boundedBody(response);
  if (body === null) {
    return result(
      credential,
      "provider_error",
      "OpenRouter's model-access response could not be read within the response limits.",
      response.status,
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch {
    return result(
      credential,
      "provider_error",
      "OpenRouter returned an invalid model-access response.",
      response.status,
    );
  }

  const data =
    payload && typeof payload === "object" && "data" in payload
      ? (payload as { data?: unknown }).data
      : null;
  if (!Array.isArray(data)) {
    return result(
      credential,
      "provider_error",
      "OpenRouter's model-access response did not contain a model list.",
      response.status,
    );
  }

  const available = data.some(
    (entry) =>
      entry !== null &&
      typeof entry === "object" &&
      "id" in entry &&
      (entry as { id?: unknown }).id === ENGINEERING_MODEL_ID,
  );
  return available
    ? result(
        credential,
        "available",
        `OpenRouter lists ${ENGINEERING_MODEL_ID} as available to this runtime's account.`,
        response.status,
      )
    : result(
        credential,
        "unavailable",
        `OpenRouter does not list ${ENGINEERING_MODEL_ID} as available to this runtime's account.`,
        response.status,
      );
}

/**
 * ═══ THE CACHED GATE FOR PER-ATTEMPT CALLERS ════════════════════════════════
 *
 * `chatCompletion()` runs once per provider attempt, and a single generation run
 * can make many. Calling the uncached check there would add an 8-second network
 * round trip to every attempt — and, worse, turn a transient listing failure into
 * a failed generation that has nothing to do with the request.
 *
 * So the answer is cached per credential for a short window:
 *
 *   · A POSITIVE ANSWER IS CACHED for `ACCESS_TTL_MS`. Entitlement does not
 *     change between two batches of the same run.
 *   · A NEGATIVE ANSWER IS CACHED for the same window, so a revoked key does not
 *     get retried on every attempt, but also does not stay broken forever.
 *   · THE CACHE IS KEYED BY CREDENTIAL FINGERPRINT, so rotating the key
 *     invalidates the cached answer instead of carrying a stale verdict across.
 *   · CONCURRENT CALLERS SHARE ONE IN-FLIGHT REQUEST, so a burst of attempts
 *     costs one listing call rather than one each.
 *
 * ⚠️ THIS IS NOT A MODEL FALLBACK. A failed check still fails the request. The
 * cache only avoids re-asking the same question about the same key.
 */

const ACCESS_TTL_MS = 60_000;

interface CachedAccess {
  fingerprint: string;
  expiresAt: number;
  check: ProviderModelCheck;
}

let cachedAccess: CachedAccess | null = null;
let inFlightAccess: { fingerprint: string; promise: Promise<ProviderModelCheck> } | null = null;

/** Test seam: clears the cache so a test can observe a fresh provider call. */
export function resetOpenRouterModelAccessCache(): void {
  cachedAccess = null;
  inFlightAccess = null;
}

export async function cachedOpenRouterModelAccess(
  env: OpenRouterCredentialEnvironment = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderModelCheck> {
  const credential = readOpenRouterCredential(env);

  /**
   * A missing or malformed key needs no network call and no cache: the answer is
   * local, cheap and must never be masked by a previously cached success.
   */
  if (credential.state !== "configured" || !credential.key) {
    return checkOpenRouterModelAccess(env, fetchImpl);
  }

  const fingerprint = createHash("sha256").update(credential.key, "utf8").digest("hex");
  if (cachedAccess && cachedAccess.fingerprint === fingerprint && cachedAccess.expiresAt > Date.now()) {
    return cachedAccess.check;
  }

  if (inFlightAccess && inFlightAccess.fingerprint === fingerprint) {
    return inFlightAccess.promise;
  }

  const promise = checkOpenRouterModelAccess(env, fetchImpl)
    .then((check) => {
      cachedAccess = { fingerprint, expiresAt: Date.now() + ACCESS_TTL_MS, check };
      return check;
    })
    .finally(() => {
      if (inFlightAccess?.promise === promise) inFlightAccess = null;
    });

  inFlightAccess = { fingerprint, promise };
  return promise;
}
