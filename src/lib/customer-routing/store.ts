import { readCustomerRoutingConfig } from "./config";
import { createSupabaseServerClient } from "@/lib/supabase/server";

export type CustomerRouteWriteResult =
  | { ok: true }
  | { ok: false; code: string };

function failure(code: string): CustomerRouteWriteResult {
  return { ok: false, code };
}

async function writeRoute(
  rpc: "sync_customer_host_route",
  params: Record<string, unknown>,
  allowNoChange = false,
): Promise<CustomerRouteWriteResult> {
  const config = readCustomerRoutingConfig();
  if (!config.enabled) return { ok: true };
  if (!config.secretHash) return failure("ROUTING_NOT_CONFIGURED");

  const client = await createSupabaseServerClient();
  if (!client) return failure("SUPABASE_NOT_CONFIGURED");

  const { data, error } = await client.rpc(rpc, {
    ...params,
    p_secret_hash: config.secretHash,
  });
  if (error) {
    console.error("[customer-routing] route write failed", {
      rpc,
      code: error.code ?? "UNKNOWN",
    });
    return failure(error.code ?? "ROUTE_WRITE_FAILED");
  }
  if (data !== true && !allowNoChange) return failure("ROUTE_NOT_UPDATED");
  return { ok: true };
}

export function syncCustomerHostRoute(input: {
  projectId: string;
  hostname: string;
  railwayOrigin?: string | null;
  active: boolean;
}): Promise<CustomerRouteWriteResult> {
  return writeRoute(
    "sync_customer_host_route",
    {
      p_project_id: input.projectId,
      p_hostname: input.hostname,
      p_railway_origin: input.railwayOrigin ?? null,
      p_active: input.active,
    },
    !input.active,
  );
}
