import { timingSafeEqual } from "node:crypto";

export const SCHEMA_CHECK_TIMEOUT_MS = 12_000;

const NO_STORE = {
  "cache-control": "private, no-store, max-age=0",
  "content-type": "application/json; charset=utf-8",
};

const SAFE_ERROR_MESSAGES = {
  "42501": "PostgreSQL denied execution of the schema marker RPC.",
  "42883": "PostgreSQL could not resolve the schema marker function.",
  PGRST202: "PostgREST could not resolve the schema marker RPC.",
  CLIENT_NOT_CONFIGURED: "The worker Supabase client is not configured.",
  UNKNOWN: "The schema marker RPC failed.",
};
const CREDENTIAL_FORMATS = new Set([
  "missing",
  "legacy_jwt",
  "malformed_jwt",
  "supabase_secret_key",
  "supabase_publishable_key",
  "opaque_other",
]);

function failurePayload(errorMessage) {
  return {
    supabaseProjectRef: null,
    serviceRoleCredentialPresent: null,
    serviceRoleCredential: null,
    rpc: {
      success: false,
      errorCode: "UNKNOWN",
      errorMessage,
    },
  };
}

function writeJson(response, status, body) {
  response.writeHead(status, NO_STORE);
  response.end(JSON.stringify(body));
}

function isAuthorized(request, secret) {
  if (!secret) return false;
  const header = request.headers.authorization;
  if (typeof header !== "string") return false;

  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const actual = Buffer.from(header, "utf8");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function restrictedPayload(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;

  const projectRef =
    typeof value.supabaseProjectRef === "string" &&
    /^[a-z0-9-]{1,63}$/i.test(value.supabaseProjectRef)
      ? value.supabaseProjectRef
      : null;
  const credentialPresent = value.serviceRoleCredentialPresent;
  const credential = value.serviceRoleCredential;
  const rpc = value.rpc;
  const expectedHeaderMode =
    credential?.format === "missing"
      ? "none"
      : credential?.format === "supabase_secret_key" ||
          credential?.format === "supabase_publishable_key"
        ? "omitted"
        : "bearer";
  if (
    typeof credentialPresent !== "boolean" ||
    !credential ||
    typeof credential !== "object" ||
    Array.isArray(credential) ||
    !CREDENTIAL_FORMATS.has(credential.format) ||
    !["none", "bearer", "omitted"].includes(credential.authorizationHeaderMode) ||
    credential.authorizationHeaderMode !== expectedHeaderMode ||
    (credential.roleClaim !== null &&
      !["service_role", "anon", "authenticated", "other"].includes(credential.roleClaim)) ||
    (credential.format !== "legacy_jwt" && credential.roleClaim !== null) ||
    !rpc ||
    typeof rpc !== "object" ||
    Array.isArray(rpc)
  ) {
    return null;
  }

  if (rpc.success === true && Number.isSafeInteger(rpc.schemaVersion) && rpc.schemaVersion >= 0) {
    return {
      supabaseProjectRef: projectRef,
      serviceRoleCredentialPresent: credentialPresent,
      serviceRoleCredential: {
        format: credential.format,
        roleClaim: credential.roleClaim,
        authorizationHeaderMode: credential.authorizationHeaderMode,
      },
      rpc: { success: true, schemaVersion: rpc.schemaVersion },
    };
  }

  if (rpc.success === false) {
    const code =
      typeof rpc.errorCode === "string" && Object.hasOwn(SAFE_ERROR_MESSAGES, rpc.errorCode)
        ? rpc.errorCode
        : "UNKNOWN";
    return {
      supabaseProjectRef: projectRef,
      serviceRoleCredentialPresent: credentialPresent,
      serviceRoleCredential: {
        format: credential.format,
        roleClaim: credential.roleClaim,
        authorizationHeaderMode: credential.authorizationHeaderMode,
      },
      rpc: {
        success: false,
        errorCode: code,
        errorMessage: SAFE_ERROR_MESSAGES[code],
      },
    };
  }

  return null;
}

export function createSchemaCheckProxyHandler({
  getSecret,
  getMode,
  isChildReady,
  internalOrigin,
  fetchImpl = fetch,
  timeoutMs = SCHEMA_CHECK_TIMEOUT_MS,
}) {
  return async (request, response) => {
    const secret = getSecret();
    if (!isAuthorized(request, secret)) {
      response.writeHead(401, { "cache-control": "private, no-store, max-age=0" });
      response.end();
      return;
    }

    if (getMode() !== "runtime" || !isChildReady()) {
      writeJson(
        response,
        503,
        failurePayload("The Railway worker runtime is not ready for diagnostics."),
      );
      return;
    }

    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    let upstream;
    let text;
    try {
      upstream = await fetchImpl(
        new URL("/api/internal/generation-worker/schema-check", internalOrigin),
        {
          method: "GET",
          headers: { authorization: `Bearer ${secret}` },
          redirect: "error",
          cache: "no-store",
          signal: controller.signal,
        },
      );
      text = await upstream.text();
    } catch {
      writeJson(
        response,
        502,
        failurePayload(
          timedOut
            ? "The internal schema diagnostic timed out."
            : "The internal schema diagnostic could not be reached.",
        ),
      );
      return;
    } finally {
      clearTimeout(timer);
    }

    let parsed = null;
    if (text.length <= 16_384) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    const body = restrictedPayload(parsed);
    const allowedStatus = [200, 401, 502, 503].includes(upstream.status);
    const statusMatchesBody =
      body &&
      ((upstream.status === 200 && body.rpc.success) ||
        (upstream.status !== 200 && !body.rpc.success));
    if (!body || !allowedStatus || !statusMatchesBody) {
      const status = allowedStatus && upstream.status !== 200 ? upstream.status : 502;
      writeJson(
        response,
        status,
        failurePayload("The diagnostic response could not be validated."),
      );
      return;
    }

    writeJson(response, upstream.status, body);
  };
}
