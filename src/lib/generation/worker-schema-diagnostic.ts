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
    | "supabase_secret_key"
    | "supabase_publishable_key"
    | "opaque_other";
  roleClaim: string | null;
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

  let roleClaim: string | null = null;
  if (parts[1].length <= 8_192) {
    try {
      const payload: unknown = JSON.parse(
        Buffer.from(parts[1], "base64url").toString("utf8"),
      );
      if (payload && typeof payload === "object" && !Array.isArray(payload)) {
        const role = (payload as Record<string, unknown>).role;
        if (
          typeof role === "string" &&
          /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/.test(role)
        ) {
          roleClaim = role;
        }
      }
    } catch {
      roleClaim = null;
    }
  }

  return {
    format: "legacy_jwt",
    roleClaim,
    authorizationHeaderMode: serviceRoleAuthorizationMode(key),
  };
}

export function isExpectedWorkerServiceRoleCredential(
  diagnostic: WorkerCredentialDiagnostic,
): boolean {
  return (
    diagnostic.format === "supabase_secret_key" ||
    (diagnostic.format === "legacy_jwt" && diagnostic.roleClaim === "service_role")
  );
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
    const credential = dependencies.credential();
    const serviceRoleCredentialConfigured =
      isExpectedWorkerServiceRoleCredential(credential);
    const client = dependencies.createClient();

    if (!client) {
      return Response.json(
        {
          supabaseProjectRef: projectRef,
          serviceRoleCredentialConfigured,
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
    const schemaVersion = await dependencies.readSchemaVersion(client, (error) => {
      rpcError = safeWorkerSchemaError(error);
    });

    if (rpcError || schemaVersion === null) {
      const error = rpcError ?? {
        code: "UNKNOWN",
        message: "The schema marker RPC returned no version.",
      };
      return Response.json(
        {
          supabaseProjectRef: projectRef,
          serviceRoleCredentialConfigured,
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
        serviceRoleCredentialConfigured,
        serviceRoleCredential: credential,
        rpc: { success: true, schemaVersion },
      },
      { status: 200, headers: NO_STORE },
    );
  };
}
