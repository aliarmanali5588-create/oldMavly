/**
 * ═══ THE ONE SERVER-ONLY SERVICE-ROLE CLIENT ════════════════════════════════
 *
 * ⚠️ SERVICE-ROLE CLIENTS ARE SERVER-ONLY. The worker client is used by the
 * scheduled generation worker, narrow E2B cleanup RPCs reached only after an
 * owner check, and the owner-checked Android artifact download.
 * The credit client is used only for narrow credit RPCs in `credits/store.ts`.
 * The cost client is used only for migration 77's fenced provider-cost RPC.
 * The provider-usage client is used only for migration 86's owner-checked,
 * service-role-only per-request usage RPC.
 * Neither client relaxes any RLS policy:
 *
 *   · user-facing reads and writes keep using the caller's session client;
 *   · trusted RPCs are executable only by `service_role`;
 *   · the worker re-verifies the claimed project's owner before running.
 *
 * ⚠️ NEVER IMPORT THIS FROM A CLIENT COMPONENT OR A PAGE. Only the worker,
 * scheduled entrypoint, credit store and owner-checked artifact handler may
 * import it.
 * `SUPABASE_SERVICE_ROLE_KEY` must never carry a `NEXT_PUBLIC_` prefix, never
 * be returned to the browser and never be logged.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import { SUPABASE_URL, isValidSupabaseUrl } from "./config";
import { buildServiceRoleHeaders } from "./service-role-headers";

const SERVICE_ROLE_ENV = "SUPABASE_SERVICE_ROLE_KEY";

/**
 * Create a fetch wrapper that handles new-format API keys correctly.
 *
 * @supabase/supabase-js@2.118.0 sends all keys as `Authorization: Bearer <key>`.
 * For legacy JWT keys, this is correct; GoTrue validates them as JWTs.
 * For new opaque keys (sb_secret_..., sb_publishable_...), GoTrue rejects them
 * as malformed JWTs. These keys should only be sent in the `apikey` header.
 *
 * This wrapper strips `Authorization: Bearer <opaque_key>` for new-format keys,
 * leaving `apikey` intact so the Supabase API Gateway can route them correctly.
 *
 * ⚠️ THE HEADER RULES LIVE IN `service-role-headers.ts` so they can be tested
 * without importing the Supabase client or the Next.js server environment.
 */
function createAuthCompatibleFetch(key: string): typeof fetch {
  const trimmedKey = key.trim();

  return async (input, init) => {
    const headers = buildServiceRoleHeaders(input, init, trimmedKey);
    return fetch(input, { ...init, headers });
  };
}


/** A truthy result says only that a sufficiently long key and valid URL exist. */
function isServiceRoleConfigured(): boolean {
  return (
    isValidSupabaseUrl(SUPABASE_URL) &&
    typeof process.env[SERVICE_ROLE_ENV] === "string" &&
    process.env[SERVICE_ROLE_ENV]!.trim().length >= 20
  );
}

/**
 * A non-persistent client. There is no session to refresh and no cookie jar:
 * every request carries the configured API key, with the Bearer header
 * retained for legacy JWTs and omitted for the new secret/publishable formats.
 *
 * Uses an auth-compatible fetch wrapper that corrects header handling for
 * new-format API keys (sb_secret_..., sb_publishable_...).
 */
function createServiceRoleClient(
  actor:
    | "generation-worker"
    | "credit-accounting"
    | "provider-cost-accounting"
    | "provider-usage-accounting"
    | "account-administration"
    | "runtime-cleanup"
    | "customer-hosting-worker"
    | "customer-infrastructure"
    | "backend-runtime"
): SupabaseClient | null {
  if (!isServiceRoleConfigured()) return null;

  const serviceRoleKey = process.env[SERVICE_ROLE_ENV]!.trim();

  return createClient(SUPABASE_URL, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: {
      headers: { "x-mavly-actor": actor },
      fetch: createAuthCompatibleFetch(serviceRoleKey),
    },
  });
}

export function createSupabaseWorkerClient(): SupabaseClient | null {
  return createServiceRoleClient("generation-worker");
}

/**
 * Narrow service-role capability for the owner-authenticated E2B runtime
 * endpoints. The route verifies session and project ownership before handing
 * this client to runtime cleanup; SQL only exposes the cleanup-specific RPCs.
 */
export function createSupabaseRuntimeCleanupClient(): SupabaseClient | null {
  return createServiceRoleClient("runtime-cleanup");
}

/** Used only by the server-side credit RPC wrappers; never expose to a client. */
export function createSupabaseCreditClient(): SupabaseClient | null {
  return createServiceRoleClient("credit-accounting");
}

/**
 * ═══ PROVIDER-COST ACCOUNTING (migration 77) ════════════════════════════════
 *
 * Used only by `src/lib/mavly/provider-cost.ts` to write a run's cumulative
 * provider-reported cost from the INLINE path, whose terminal write uses the
 * owner's client and cannot touch the worker-only cost columns.
 *
 * `record_run_provider_cost` is service-role-only, owner-checked, claim-fenced
 * and inline-only, so this client gains exactly one capability an owner could
 * not otherwise exercise — and it verifies the presented owner inside SQL.
 *
 * ⚠️ NEVER import this from a client component, a page or the browser catalog.
 */
export function createSupabaseCostClient(): SupabaseClient | null {
  return createServiceRoleClient("provider-cost-accounting");
}

/**
 * ═══ PROVIDER REQUEST USAGE (migration 86) ══════════════════════════════════
 *
 * Used only by `src/lib/mavly/provider-usage.ts` to write one durable row per
 * Mavly outbound OpenRouter call. `record_openrouter_request_usage` is
 * service-role-only and re-checks the run's owner inside SQL, so this client
 * grants no capability an owner could otherwise forge through the browser.
 *
 * ⚠️ NEVER import this from a client component, a page or the browser catalog.
 */
export function createSupabaseProviderUsageClient(): SupabaseClient | null {
  return createServiceRoleClient("provider-usage-accounting");
}

/**
 * ═══ CUSTOMER HOSTING RECONCILER ════════════════════════════════════════════
 *
 * Used only by the trusted hosting worker entrypoint and its service layer
 * (`src/lib/hosting/customer-hosting/reconciler.ts`, `cleanup.ts`). The RPCs it
 * calls are lease-fenced and executable only by `service_role`; the reconciler
 * re-verifies the attempt's owner before reading or mutating a project's
 * deployment state.
 *
 * ⚠️ NEVER import this from a client component, a page or the browser catalog.
 */
export function createSupabaseHostingWorkerClient(): SupabaseClient | null {
  return createServiceRoleClient("customer-hosting-worker");
}

/**
 * ═══ CUSTOMER INFRASTRUCTURE ═════════════════════════════════════════════════
 *
 * Used only by the trusted customer-infrastructure service layer
 * (`src/lib/customer-infra/store.ts`) for the migration-62 RPCs that create and
 * advance a customer database, worker, migration job, backup or queued job.
 *
 * ⚠️ The route/service must prove ownership from the caller's session BEFORE it
 * calls one of those RPCs; every RPC re-verifies `(project_id, user_id)` and is
 * executable only by `service_role`.
 * ⚠️ NEVER import this from a client component, a page or the browser catalog.
 */
export function createSupabaseCustomerInfraClient(): SupabaseClient | null {
  return createServiceRoleClient("customer-infrastructure");
}

/**
 * ═══ ACCOUNT ADMINISTRATION (block / unblock) ═══════════════════════════════
 *
 * Only the admin account-status route may use this. It exists because banning
 * an account is a Supabase Auth ADMIN operation, which requires the service-role
 * key — there is no session-scoped equivalent.
 *
 * ⚠️ THE CALLER MUST ALREADY HAVE PROVEN IT IS AN ADMIN, SERVER-SIDE, through
 * `requireAdmin()`. This client grants no authority of its own; it is a
 * capability, and the route is the only place allowed to hold it.
 * ⚠️ NEVER import this from a client component or a page.
 */
export function createSupabaseAccountAdminClient(): SupabaseClient | null {
  return createServiceRoleClient("account-administration");
}

/**
 * ═══ GENERATED BACKEND RUNTIME (migration 96) ══════════════════════════════
 *
 * Used only by the trusted runtime control-plane service, after the route has
 * already verified the session and project ownership, and by the public webhook
 * ingress, which resolves one registered webhook by its unguessable key.
 *
 * Its RPCs are service-role-only: the runtime registry projection, webhook
 * resolution and durable delivery writes. Every RPC re-checks the owning
 * project, and this client is never exposed to a browser or a generated app.
 *
 * ⚠️ NEVER import this from a client component, a page or the browser catalog.
 */
export function createSupabaseBackendRuntimeClient(): SupabaseClient | null {
  return createServiceRoleClient("backend-runtime");
}
