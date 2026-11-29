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
 * answer "may this account use `google/gemini-3.8-flash`", and those are
 * different questions: a valid key can belong to an account that has no access
 * to a particular model. Routing on the first answer alone is how a deployment
 * ends up sending a request it cannot serve.
 *
 * This module asks the second question, against OpenRouter's own per-account
 * model listing (`/api/v1/models/user`), which is:
 *
 *   · non-billable — it is a listing, not a completion;
 *   · authoritative — it is the account's actual entitlement, not a public
 *     catalog that every account can see;
 *   · exact — it answers for ONE model id, not for "some model".
 *
 * ⚠️ THE ANSWER IS A STATUS, NOT A BOOLEAN. "Not configured", "rejected the
 * key", "rate-limited" and "does not list the model" are four different
 * operator problems with four different fixes, and collapsing them into
 * `false` is what makes a fail-closed system impossible to diagnose.
 *
 * ⚠️ IT IS PER MODEL. Mavly routes five approved models. A check that only ever
 * answered for the generation engine would let an unrouted model appear
 * verified. `modelId` defaults to the generation engine so existing callers and
 * the worker's durable verification record are unchanged.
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
  /** The model this answer is about. */
  modelId: string;
  status: ProviderModelCheckStatus;
  verified: boolean;
  detail: string;
  httpStatus: number | null;
  credentialFingerprint: string | null;
}

function result(
  credential: OpenRouterCredential,
  modelId: string,
  status: ProviderModelCheckStatus,
  detail: string,
  httpStatus: number | null = null,
): ProviderModelCheck {
  return {
    modelId,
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

/**
 * Ask the provider whether the configured account may use ONE exact model.
 *
 * `modelId` is a selector, never caller-supplied free text: callers pass an id
 * that already came from an approved catalog entry.
 */
export async function checkOpenRouterModelAccess(
  env: OpenRouterCredentialEnvironment = process.env,
  fetchImpl: typeof fetch = fetch,
  modelId: string = ENGINEERING_MODEL_ID,
): Promise<ProviderModelCheck> {
  const credential = readOpenRouterCredential(env);
  if (credential.state === "missing") {
    return result(
      credential,
      modelId,
      "not_configured",
      `${OPENROUTER_API_KEY_ENV} is not configured on this server.`,
    );
  }
  if (credential.state === "malformed" || !credential.key) {
    return result(
      credential,
      modelId,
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
      modelId,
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
     * this operation). Both stay `unauthorized` because the database contract
     * constrains the status vocabulary, but the sentence an operator reads must
     * not collapse them: rotating a good key does not fix a permission refusal,
     * and asking support for scope does not fix a revoked key.
     */
    return result(
      credential,
      modelId,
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
      modelId,
      "rate_limited",
      "OpenRouter rate-limited the model-access check. Try again shortly.",
      response.status,
    );
  }
  if (!response.ok) {
    return result(
      credential,
      modelId,
      "provider_error",
      `OpenRouter answered the model-access check with HTTP ${response.status}.`,
      response.status,
    );
  }

  const body = await boundedBody(response);
  if (body === null) {
    return result(
      credential,
      modelId,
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
      modelId,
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
      modelId,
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
      (entry as { id?: unknown }).id === modelId,
  );
  return available
    ? result(
        credential,
        modelId,
        "available",
        `OpenRouter lists ${modelId} as available to this runtime's account.`,
        response.status,
      )
    : result(
        credential,
        modelId,
        "unavailable",
        `OpenRouter does not list ${modelId} as available to this runtime's account.`,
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
 * So the answer is cached per credential AND per model for a short window:
 *
 *   · A POSITIVE ANSWER IS CACHED for `ACCESS_TTL_MS`. Entitlement does not
 *     change between two batches of the same run.
 *   · A NEGATIVE ANSWER IS CACHED for the same window, so a revoked key does not
 *     get retried on every attempt, but also does not stay broken forever.
 *   · THE CACHE IS KEYED BY CREDENTIAL FINGERPRINT + MODEL ID, so rotating the
 *     key or routing a different role invalidates the relevant answer instead of
 *     carrying a stale verdict across.
 *   · CONCURRENT CALLERS FOR THE SAME PAIR SHARE ONE IN-FLIGHT REQUEST, so a
 *     burst of attempts costs one listing call rather than one each.
 *
 * ⚠️ THIS IS NOT A MODEL FALLBACK. A failed check still fails the request. The
 * cache only avoids re-asking the same question about the same key and model.
 */

const ACCESS_TTL_MS = 60_000;

interface CachedAccess {
  fingerprint: string;
  modelId: string;
  expiresAt: number;
  check: ProviderModelCheck;
}

function cacheKey(fingerprint: string, modelId: string): string {
  return `${fingerprint}:${modelId}`;
}

let cachedAccess: Map<string, CachedAccess> = new Map();
let inFlightAccess: Map<string, Promise<ProviderModelCheck>> = new Map();

/** Test seam: clears the cache so a test can observe a fresh provider call. */
export function resetOpenRouterModelAccessCache(): void {
  cachedAccess = new Map();
  inFlightAccess = new Map();
}

export async function cachedOpenRouterModelAccess(
  env: OpenRouterCredentialEnvironment = process.env,
  fetchImpl: typeof fetch = fetch,
  modelId: string = ENGINEERING_MODEL_ID,
): Promise<ProviderModelCheck> {
  const credential = readOpenRouterCredential(env);

  /**
   * A missing or malformed key needs no network call and no cache: the answer is
   * local, cheap and must never be masked by a previously cached success.
   */
  if (credential.state !== "configured" || !credential.key) {
    return checkOpenRouterModelAccess(env, fetchImpl, modelId);
  }

  const fingerprint = createHash("sha256").update(credential.key, "utf8").digest("hex");
  const key = cacheKey(fingerprint, modelId);

  const cached = cachedAccess.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.check;

  const inFlight = inFlightAccess.get(key);
  if (inFlight) return inFlight;

  const promise = checkOpenRouterModelAccess(env, fetchImpl, modelId)
    .then((check) => {
      cachedAccess.set(key, { fingerprint, modelId, expiresAt: Date.now() + ACCESS_TTL_MS, check });
      return check;
    })
    .finally(() => {
      if (inFlightAccess.get(key) === promise) inFlightAccess.delete(key);
    });

  inFlightAccess.set(key, promise);
  return promise;
}
