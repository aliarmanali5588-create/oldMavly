/**
 * ═══ NEON SOURCE DISCOVERY (READ-ONLY) ══════════════════════════════════════
 *
 * Finds the existing Neon database that belongs to one Mavly project and returns
 * a connection value for the migration engine. It NEVER creates, deletes or
 * modifies a Neon project, and Neon is never the destination for a new customer
 * application.
 *
 * ⚠️ OWNERSHIP COMES FROM THE REGISTRY, NOT THE REQUEST. The Neon project id is
 * read from `public.project_managed_backends` for `(project_id, user_id)`, and
 * the provider project name is re-derived from the registry id. A caller cannot
 * name a Neon project.
 * ⚠️ MISSING CREDENTIALS ARE AN EXPLICIT STATE. Without `NEON_API_KEY`,
 * `NEON_ORG_ID` and `NEON_REGION_ID` discovery returns `provider_not_configured`
 * with the variable names, never an empty result that looks like "no database".
 */

import { getNeonConnectionUri, findNeonProject, neonProjectName } from "@/lib/managed-backend/neon";
import { managedBackendConfig } from "@/lib/managed-backend/config";
import { safeInfraError } from "@/lib/customer-infra/crypto";
import { createSupabaseCustomerInfraClient } from "@/lib/supabase/worker";

export type NeonSourceFailureCode =
  | "provider_not_configured"
  | "not_registered"
  | "source_not_found"
  | "provider_unavailable"
  | "connection_uri_invalid";

export type NeonSourceResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: NeonSourceFailureCode; message: string };

export interface NeonSource {
  neonProjectId: string;
  registryId: string;
  regionId: string | null;
  connectionUri: string;
  /** Secret-free description for evidence. */
  host: string;
  databaseName: string;
}

export function neonSourceConfigState(
  env: NodeJS.ProcessEnv = process.env,
): { ok: true } | { ok: false; code: "provider_not_configured"; message: string } {
  const config = managedBackendConfig(env);
  if (!config.apiKey || !config.orgId || !config.regionId) {
    return {
      ok: false,
      code: "provider_not_configured",
      message:
        "Neon source discovery requires NEON_API_KEY, NEON_ORG_ID and NEON_REGION_ID on the server.",
    };
  }
  return { ok: true };
}

interface RegistryRow {
  id: string;
  user_id: string;
  neon_project_id: string | null;
  region_id: string | null;
  status: string;
}

/**
 * Resolve and verify the source database for one project.
 */
export async function discoverNeonSource(input: {
  projectId: string;
  userId: string;
  env?: NodeJS.ProcessEnv;
}): Promise<NeonSourceResult<NeonSource>> {
  const env = input.env ?? process.env;
  const state = neonSourceConfigState(env);
  if (state.ok === false) return state;

  const client = createSupabaseCustomerInfraClient();
  if (!client) {
    return {
      ok: false,
      code: "provider_unavailable",
      message: "The platform database client is unavailable, so the registry cannot be read.",
    };
  }

  const { data, error } = await client
    .from("project_managed_backends")
    .select("id,user_id,neon_project_id,region_id,status")
    .eq("project_id", input.projectId)
    .eq("user_id", input.userId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    return {
      ok: false,
      code: "provider_unavailable",
      message: safeInfraError(error.message, "The managed-backend registry could not be read."),
    };
  }
  const row = data as unknown as RegistryRow | null;
  if (!row || !row.neon_project_id) {
    return {
      ok: false,
      code: "not_registered",
      message:
        "This project has no registered Neon database. Only a project with an existing managed backend can be migrated.",
    };
  }

  const config = managedBackendConfig(env);
  const expectedName = neonProjectName(input.userId, input.projectId, row.id);

  const project = await findNeonProject(config, expectedName);
  if (project.ok === false) {
    return {
      ok: false,
      code: "provider_unavailable",
      message: "Neon could not be reached to confirm the source project.",
    };
  }
  if (!project.data) {
    return {
      ok: false,
      code: "source_not_found",
      message:
        "The registered Neon project was not returned by the provider; the migration cannot start.",
    };
  }
  if (project.data.id !== row.neon_project_id) {
    return {
      ok: false,
      code: "source_not_found",
      message: "The provider project id does not match the registry row; refusing to migrate.",
    };
  }

  const uri = await getNeonConnectionUri(config, project.data.id);
  if (uri.ok === false) {
    return {
      ok: false,
      code: "connection_uri_invalid",
      message: "Neon did not return a usable connection URI for this project.",
    };
  }

  let host = "";
  let databaseName = "";
  try {
    const parsed = new URL(uri.data);
    host = parsed.hostname.toLowerCase();
    databaseName = parsed.pathname.replace(/^\//, "") || "(default)";
  } catch {
    return {
      ok: false,
      code: "connection_uri_invalid",
      message: "The Neon connection URI could not be parsed.",
    };
  }

  return {
    ok: true,
    data: {
      neonProjectId: project.data.id,
      registryId: row.id,
      regionId: row.region_id,
      connectionUri: uri.data,
      host,
      databaseName,
    },
  };
}
