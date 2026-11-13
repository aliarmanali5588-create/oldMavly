import { timingSafeEqual } from "node:crypto";

import {
  serviceRoleAuthorizationMode,
  type ServiceRoleAuthorizationMode,
} from "../supabase/service-role-headers";
import {
  CRON_SECRET_ENV,
  isSelfHostedWorkerExecution,
  type WorkerEnvironment,
} from "./worker-config";

export interface WorkerSchemaRpcError {
  code: string | null;
  message: string;
}

export interface WorkerCredentialDiagnostic {
  format:
    | "missing"
    | "legacy_jwt"
    | "malformed_jwt"
    | "supabase_secret_key"
    | "supabase_publishable_key"
    | "opaque_other";
  roleClaim: "service_role" | "anon" | "authenticated" | "other" | null;
  authorizationHeaderMode: ServiceRoleAuthorizationMode;
}

/**
 * Inspect only the credential format and, for a legacy JWT, its role claim.
 * The claim is unverified and is diagnostic only; Supabase remains the
 * authority that validates the credential.
 */
export function inspectWorkerCredential(
  configuredKey: string | undefined,
): WorkerCredentialDiagnostic {
  const key = configuredKey?.trim() ?? "";
  if (!key) {
    return {
      format: "missing",
      roleClaim: null,
      authorizationHeaderMode: "none",
    };
  }

  if (key.length < 20) {
    return {
      format: "opaque_other",
      roleClaim: null,
      authorizationHeaderMode: serviceRoleAuthorizationMode(key),
    };
  }

  if (key.startsWith("sb_secret_")) {
    return {
      format: "supabase_secret_key",
      roleClaim: null,
      authorizationHeaderMode: serviceRoleAuthorizationMode(key),
    };
  }
  if (key.startsWith("sb_publishable_")) {
    return {
      format: "supabase_publishable_key",
      roleClaim: null,
      authorizationHeaderMode: serviceRoleAuthorizationMode(key),
    };
  }

  const parts = key.split(".");
  if (parts.length !== 3) {
    return {
      format: "opaque_other",
      roleClaim: null,
      authorizationHeaderMode: serviceRoleAuthorizationMode(key),
    };
  }

  const decodeSegment = (segment: string): Record<string, unknown> | null => {
    if (segment.length > 8_192 || !/^[A-Za-z0-9_-]+$/.test(segment)) return null;
    try {
      const value: unknown = JSON.parse(
        Buffer.from(segment, "base64url").toString("utf8"),
      );
      return value && typeof value === "object" && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  const header = decodeSegment(parts[0]);
  const payload = decodeSegment(parts[1]);
  if (
    !header ||
    typeof header.alg !== "string" ||
    !payload ||
    parts[2].length > 8_192 ||
    !/^[A-Za-z0-9_-]+$/.test(parts[2])
  ) {
    return {
      format: "malformed_jwt",
      roleClaim: null,
      authorizationHeaderMode: serviceRoleAuthorizationMode(key),
    };
  }

  let roleClaim: WorkerCredentialDiagnostic["roleClaim"] = null;
  const role = payload.role;
  if (typeof role === "string" && /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(role)) {
    if (role === "service_role") roleClaim = "service_role";
    else if (role === "anon") roleClaim = "anon";
    else if (role === "authenticated") roleClaim = "authenticated";
    else roleClaim = "other";
  }

  return {
    format: "legacy_jwt",
    roleClaim,
    authorizationHeaderMode: serviceRoleAuthorizationMode(key),
  };
}

export function isAuthorizedWorkerSchemaDiagnostic(
  request: Request,
  env: WorkerEnvironment,
): boolean {
  if (env.VERCEL_ENV || !isSelfHostedWorkerExecution(env)) return false;

  const secret = (env[CRON_SECRET_ENV] ?? "").trim();
  if (!secret) return false;

  const header = request.headers.get("authorization") ?? "";
  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const actual = Buffer.from(header, "utf8");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

export interface WorkerSchemaDiagnosticDependencies<Client> {
  isAuthorized(request: Request): boolean;
  projectRef(): string | null;
  /** Presence only; it does not assert the credential's role or validity. */
  serviceRoleCredentialPresent(): boolean;
  credential(): WorkerCredentialDiagnostic;
  createClient(): Client | null;
  readSchemaVersion(
    client: Client,
    onRpcError: (error: WorkerSchemaRpcError) => void,
  ): Promise<number | null>;
}

const NO_STORE = { "cache-control": "private, no-store, max-age=0" } as const;
const SAFE_ERROR_CODES = new Set(["42501", "42883", "PGRST202"]);

function safeErrorCode(code: string | null): string {
  const normalized = code?.toUpperCase();
  return normalized && SAFE_ERROR_CODES.has(normalized) ? normalized : "UNKNOWN";
}

export function safeWorkerSchemaError(error: WorkerSchemaRpcError): WorkerSchemaRpcError {
  const code = safeErrorCode(error.code);
  const messages: Record<string, string> = {
    "42501": "PostgreSQL denied execution of the schema marker RPC.",
    "42883": "PostgreSQL could not resolve the schema marker function.",
    PGRST202: "PostgREST could not resolve the schema marker RPC.",
  };

  return {
    code,
    message: messages[code] ?? "The schema marker RPC failed.",
  };
}

export function createWorkerSchemaDiagnosticHandler<Client>(
  dependencies: WorkerSchemaDiagnosticDependencies<Client>,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (!dependencies.isAuthorized(request)) {
      return new Response(null, { status: 401, headers: NO_STORE });
    }

    const projectRef = dependencies.projectRef();
    const serviceRoleCredentialPresent = dependencies.serviceRoleCredentialPresent();
    const credential = dependencies.credential();
    let client: Client | null;
    try {
      client = dependencies.createClient();
    } catch {
      client = null;
    }

    if (!client) {
      return Response.json(
        {
          supabaseProjectRef: projectRef,
          serviceRoleCredentialPresent,
          serviceRoleCredential: credential,
          rpc: {
            success: false,
            errorCode: "CLIENT_NOT_CONFIGURED",
            errorMessage: "The worker Supabase client is not configured.",
          },
        },
        { status: 503, headers: NO_STORE },
      );
    }

    let rpcError: WorkerSchemaRpcError | null = null;
    let schemaVersion: number | null = null;
    try {
      schemaVersion = await dependencies.readSchemaVersion(client, (error) => {
        rpcError = safeWorkerSchemaError(error);
      });
    } catch {
      rpcError = {
        code: "UNKNOWN",
        message: "The schema marker RPC failed.",
      };
    }

    if (rpcError || schemaVersion === null) {
      const error = rpcError ?? {
        code: "UNKNOWN",
        message: "The schema marker RPC returned no version.",
      };
      return Response.json(
        {
          supabaseProjectRef: projectRef,
          serviceRoleCredentialPresent,
          serviceRoleCredential: credential,
          rpc: {
            success: false,
            errorCode: error.code,
            errorMessage: error.message,
          },
        },
        { status: 502, headers: NO_STORE },
      );
    }

    return Response.json(
      {
        supabaseProjectRef: projectRef,
        serviceRoleCredentialPresent,
        serviceRoleCredential: credential,
        rpc: { success: true, schemaVersion },
      },
      { status: 200, headers: NO_STORE },
    );
  };
}
