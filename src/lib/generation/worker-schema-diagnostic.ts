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
const ERROR_CODE = /^(?:[A-Z0-9]{5}|PGRST[0-9]{3})$/i;

function safeErrorCode(code: string | null): string {
  return code && ERROR_CODE.test(code) ? code.toUpperCase() : "UNKNOWN";
}

export function safeWorkerSchemaError(error: WorkerSchemaRpcError): WorkerSchemaRpcError {
  const message = error.message
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\bsb_(?:secret|publishable)_[A-Za-z0-9_-]+/gi, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "[redacted]")
    .replace(
      /\b(?:OPENROUTER_API_KEY|SUPABASE_SERVICE_ROLE_KEY|CRON_SECRET)\s*[:=]\s*\S+/gi,
      "[redacted]",
    )
    .replace(/\bsha256:[0-9a-f]{12,64}\b/gi, "[redacted]")
    .replace(
      /\b(?:api[_ -]?key|access[_ -]?token|authorization|credential|secret)\s*[:=]\s*[^ ,;]+/gi,
      "[redacted]",
    )
    .trim()
    .slice(0, 240);

  return {
    code: safeErrorCode(error.code),
    message: message || "The schema marker RPC failed.",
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
