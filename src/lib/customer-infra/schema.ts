/**
 * ═══ CUSTOMER INFRASTRUCTURE SCHEMA READINESS ═══════════════════════════════
 *
 * The database is the authority for whether migration 62 is installed. The
 * application asks it once per operation and maps the answer onto exactly one
 * state:
 *
 *   SCHEMA_READY         the marker is the exact required version
 *   MIGRATION_REQUIRED   the marker is older, or the function does not exist
 *   SCHEMA_INCOMPATIBLE  the marker is NEWER than this build understands
 *   SCHEMA_CHECK_FAILED  the check itself errored (permissions, transport, …)
 *
 * ⚠️ SCHEMA_CHECK_FAILED IS NEVER READY. A transport error, a permission refusal
 * or a malformed row all fail closed, because guessing "probably fine" is how a
 * half-migrated database serves customer traffic.
 */

import { createSupabaseCustomerInfraClient } from "@/lib/supabase/worker";

/** The migration this build requires. Keep in step with the SQL marker. */
export const CUSTOMER_INFRA_SCHEMA_VERSION = 62;

export type CustomerInfraSchemaState =
  | "SCHEMA_READY"
  | "MIGRATION_REQUIRED"
  | "SCHEMA_INCOMPATIBLE"
  | "SCHEMA_CHECK_FAILED";

export interface CustomerInfraSchemaCheck {
  state: CustomerInfraSchemaState;
  /** The version the database reported, when it reported one. */
  version: number | null;
  requiredVersion: number;
  /** Operator-facing detail. Never contains a credential or a provider response. */
  detail: string;
}

const MISSING_FUNCTION_CODES = new Set(["42883", "PGRST202", "42P01", "42703"]);

/**
 * Pure interpretation of one schema-check row. Exported so the mapping can be
 * tested without a database, and so every caller maps the same way.
 */
export function interpretSchemaRow(
  row: unknown,
  requiredVersion: number,
): CustomerInfraSchemaCheck {
  if (!row || typeof row !== "object" || Array.isArray(row)) {
    return {
      state: "SCHEMA_CHECK_FAILED",
      version: null,
      requiredVersion,
      detail: "The schema check returned no state.",
    };
  }
  const record = row as Record<string, unknown>;
  const version = typeof record.version === "number" ? record.version : null;
  const state = record.state;

  if (state === "ready" && version === requiredVersion) {
    return {
      state: "SCHEMA_READY",
      version,
      requiredVersion,
      detail: `Customer-infrastructure schema ${version} is ready.`,
    };
  }
  if (state === "migration_required") {
    return {
      state: "MIGRATION_REQUIRED",
      version,
      requiredVersion,
      detail: `The database reports schema ${version ?? 0}; migration ${requiredVersion} is required.`,
    };
  }
  if (state === "incompatible") {
    return {
      state: "SCHEMA_INCOMPATIBLE",
      version,
      requiredVersion,
      detail: `The database reports schema ${version ?? 0}, which this build does not understand.`,
    };
  }
  return {
    state: "SCHEMA_CHECK_FAILED",
    version,
    requiredVersion,
    detail: "The schema check returned an unrecognised state.",
  };
}

export async function checkCustomerInfraSchema(): Promise<CustomerInfraSchemaCheck> {
  const requiredVersion = CUSTOMER_INFRA_SCHEMA_VERSION;
  const client = createSupabaseCustomerInfraClient();
  if (!client) {
    return {
      state: "SCHEMA_CHECK_FAILED",
      version: null,
      requiredVersion,
      detail:
        "The service-role Supabase client is not configured, so the customer-infrastructure schema cannot be verified.",
    };
  }

  const { data, error } = await client.rpc("customer_infra_schema_state", {
    p_required_version: requiredVersion,
  });

  if (error) {
    if (MISSING_FUNCTION_CODES.has(error.code ?? "")) {
      return {
        state: "MIGRATION_REQUIRED",
        version: null,
        requiredVersion,
        detail: `Apply supabase/migrations/62_customer_infrastructure_corrections.sql to reach schema version ${requiredVersion}.`,
      };
    }
    return {
      state: "SCHEMA_CHECK_FAILED",
      version: null,
      requiredVersion,
      detail: "The customer-infrastructure schema check failed; it is never treated as ready.",
    };
  }

  return interpretSchemaRow(Array.isArray(data) ? data[0] : data, requiredVersion);
}

/** A refusal payload for a route that must not proceed on an unready schema. */
export function schemaRefusal(check: CustomerInfraSchemaCheck): {
  status: number;
  code: string;
  error: string;
} {
  if (check.state === "MIGRATION_REQUIRED") {
    return {
      status: 503,
      code: "MIGRATION_REQUIRED",
      error: check.detail,
    };
  }
  if (check.state === "SCHEMA_INCOMPATIBLE") {
    return {
      status: 503,
      code: "SCHEMA_INCOMPATIBLE",
      error: check.detail,
    };
  }
  return {
    status: 503,
    code: "SCHEMA_CHECK_FAILED",
    error: check.detail,
  };
}
