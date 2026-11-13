import { timingSafeEqual } from "node:crypto";

import {
  CRON_SECRET_ENV,
  isSelfHostedWorkerExecution,
  type WorkerEnvironment,
} from "./worker-config";

export interface WorkerSchemaRpcError {
  code: string | null;
  message: string;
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
  serviceRoleCredentialConfigured(): boolean;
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
    const serviceRoleCredentialConfigured =
      dependencies.serviceRoleCredentialConfigured();
    const client = dependencies.createClient();

    if (!client) {
      return Response.json(
        {
          supabaseProjectRef: projectRef,
          serviceRoleCredentialConfigured,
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
        rpc: { success: true, schemaVersion },
      },
      { status: 200, headers: NO_STORE },
    );
  };
}
