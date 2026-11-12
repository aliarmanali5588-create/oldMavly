import type { ManagedBackendStatusRow } from "@/lib/managed-backend/store";

const DATA_API_PATH = "/api/app/v1/apps/";
const DATA_API_PROJECT_PATTERN = /\/api\/app\/v1\/apps\/([a-z0-9][a-z0-9-]{0,62})/gi;
const DIRECT_DATABASE_REFERENCE = /\bDATABASE_URL\b|postgres(?:ql)?:\/\//i;

export function hasDirectDatabaseReference(
  files: ReadonlyArray<{ path: string; content: string }>,
): boolean {
  return files.some(
    (file) =>
      !/\.mdx?$/i.test(file.path) && DIRECT_DATABASE_REFERENCE.test(file.content),
  );
}

export type ManagedBackendPublishGate =
  | { required: false }
  | { required: true; ok: true }
  | {
      required: true;
      ok: false;
      reason:
        | "cross_project_reference"
        | "backend_not_ready"
        | "gateway_configuration_unavailable"
        | "gateway_origin_mismatch";
    };

export function checkManagedBackendPublishReadiness(input: {
  projectId: string;
  files: ReadonlyArray<{ path: string; content: string }>;
  backend: ManagedBackendStatusRow | null;
  configuredGatewayReady: boolean;
  configuredGatewayOrigin: string | null;
}): ManagedBackendPublishGate {
  let usesDataApi = false;
  const referencedProjectIds = new Set<string>();

  for (const file of input.files) {
    if (/\.mdx?$/i.test(file.path)) continue;
    if (!file.content.includes(DATA_API_PATH)) continue;
    usesDataApi = true;
    for (const match of file.content.matchAll(DATA_API_PROJECT_PATTERN)) {
      referencedProjectIds.add(match[1].toLowerCase());
    }
  }

  if (!usesDataApi) return { required: false };
  if ([...referencedProjectIds].some((id) => id !== input.projectId.toLowerCase())) {
    return { required: true, ok: false, reason: "cross_project_reference" };
  }

  const backend = input.backend;
  if (
    !backend ||
    backend.status !== "ready" ||
    backend.dataModel === null ||
    !backend.connectionVerified ||
    !backend.schemaVerified ||
    !backend.gatewayConfigured
  ) {
    return { required: true, ok: false, reason: "backend_not_ready" };
  }

  if (!input.configuredGatewayReady) {
    return {
      required: true,
      ok: false,
      reason: "gateway_configuration_unavailable",
    };
  }

  if (
    !input.configuredGatewayOrigin ||
    backend.gatewayOrigin !== input.configuredGatewayOrigin
  ) {
    return { required: true, ok: false, reason: "gateway_origin_mismatch" };
  }

  return { required: true, ok: true };
}
