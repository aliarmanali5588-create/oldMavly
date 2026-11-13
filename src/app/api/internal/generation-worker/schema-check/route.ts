import type { NextRequest } from "next/server";

import { generationWorkerSchemaVersion } from "@/lib/mavly/store";
import { createSupabaseWorkerClient } from "@/lib/supabase/worker";
import { SUPABASE_URL } from "@/lib/supabase/config";
import {
  createWorkerSchemaDiagnosticHandler,
  inspectWorkerCredential,
  isAuthorizedWorkerSchemaDiagnostic,
} from "@/lib/generation/worker-schema-diagnostic";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SERVICE_ROLE_ENV = "SUPABASE_SERVICE_ROLE_KEY";

function getProjectRef(): string | null {
  try {
    const hostname = new URL(SUPABASE_URL).hostname;
    const match = /^([a-z0-9-]+)\.supabase\.co$/i.exec(hostname);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

const handler = createWorkerSchemaDiagnosticHandler({
  isAuthorized: (request) =>
    isAuthorizedWorkerSchemaDiagnostic(request, process.env),
  projectRef: getProjectRef,
  serviceRoleCredentialPresent: () => Boolean(process.env[SERVICE_ROLE_ENV]?.trim()),
  credential: () => inspectWorkerCredential(process.env[SERVICE_ROLE_ENV]),
  createClient: createSupabaseWorkerClient,
  readSchemaVersion: generationWorkerSchemaVersion,
});

export async function GET(request: NextRequest) {
  return handler(request);
}
