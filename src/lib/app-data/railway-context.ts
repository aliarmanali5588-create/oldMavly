/**
 * ═══ RAILWAY-BACKED DATA GATEWAY RESOLUTION ═════════════════════════════════
 *
 * Resolves a generated application whose database is a Railway PostgreSQL
 * instance, using the migration-62 proof-gated RPC.
 *
 * ⚠️ NETWORK BOUNDARY, STATED EXACTLY. A `*.railway.internal` hostname resolves
 * ONLY inside that customer's Railway project network. The Mavly platform runtime
 * (Vercel) cannot reach it, so this module refuses with `data_plane_unreachable`
 * instead of opening a connection that would hang until timeout. A project whose
 * database is `private` is served by its own Railway application, which receives
 * `DATABASE_URL` at publish time; the platform gateway serves only an explicitly
 * enabled public-proxy ingress.
 * ⚠️ THE REFERENCE IS DECRYPTED SERVER-SIDE. It never reaches a response, a log
 * line or a cookie.
 */

import { decryptSecret } from "@/lib/customer-infra/crypto";
import { readCustomerInfraConfig, type CustomerInfraConfig } from "@/lib/customer-infra/config";

import { publicClient } from "./store";

export interface RailwayGatewayRow {
  project_id: string;
  user_id: string;
  connection_reference: string;
  encryption_key_version: number | null;
  data_model: unknown;
  auth_required: boolean;
  gateway_origin: string | null;
  ingress_mode: "private" | "public_proxy";
}

export type RailwayResolution =
  | { kind: "none" }
  | { kind: "unreachable"; projectId: string; reason: string }
  | {
    kind: "ready";
    projectId: string;
    ownerUserId: string;
    connectionUri: string;
    dataModel: unknown;
    authRequired: boolean;
    gatewayOrigin: string | null;
  }
  | { kind: "misconfigured"; projectId: string };

export function isPrivateRailwayHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase();
  return host.endsWith(".railway.internal") || host.endsWith(".internal");
}

/** True when the platform runtime may open this host. */
export function platformCanReachHost(
  hostname: string,
  config: CustomerInfraConfig,
): boolean {
  if (!isPrivateRailwayHost(hostname)) return true;
  return !config.dataPlane.privateHostsUnreachable;
}

/**
 * Resolve one project. `null` from the RPC means "not a Railway-backed project",
 * which is not an error: the caller falls through to the managed-backend path.
 */
export async function resolveRailwayGatewayProject(
  projectId: string,
  rpcHash: string,
  config: CustomerInfraConfig = readCustomerInfraConfig(),
): Promise<RailwayResolution> {
  const client = publicClient();
  if (!client) return { kind: "none" };

  const { data, error } = await client.rpc("railway_data_gateway_context", {
    p_project_id: projectId,
    p_rpc_hash: rpcHash,
  });
  if (error) {
    /**
     * A missing function means migration 62 is not applied. That is "no Railway
     * app" for this request, not a broken managed backend.
     */
    return { kind: "none" };
  }

  const row = Array.isArray(data) ? data[0] : data;
  if (!row || typeof row !== "object") return { kind: "none" };
  const record = row as Record<string, unknown>;
  if (record.project_id !== projectId) return { kind: "none" };

  const reference = typeof record.connection_reference === "string" ? record.connection_reference : "";
  if (!reference) return { kind: "misconfigured", projectId };

  const connectionUri = decryptSecret(
    { projectId, purpose: "database_connection", reference },
    config,
  );
  if (!connectionUri) return { kind: "misconfigured", projectId };

  let host: string;
  try {
    host = new URL(connectionUri).hostname;
  } catch {
    return { kind: "misconfigured", projectId };
  }

  if (!platformCanReachHost(host, config)) {
    return {
      kind: "unreachable",
      projectId,
      reason:
        "This application's database uses Railway private networking, which the Mavly platform runtime cannot reach. The application serves its own data inside Railway.",
    };
  }

  return {
    kind: "ready",
    projectId,
    ownerUserId: String(record.user_id ?? ""),
    connectionUri,
    dataModel: record.data_model,
    authRequired: record.auth_required === true,
    gatewayOrigin: typeof record.gateway_origin === "string" ? record.gateway_origin : null,
  };
}

/** Durable admission for a Railway-backed project. `null` means "not applicable". */
export async function consumeRailwayGatewayRate(
  projectId: string,
  action: "read" | "write" | "auth",
  rpcHash: string,
): Promise<boolean | null> {
  const client = publicClient();
  if (!client) return null;
  const { data, error } = await client.rpc("consume_customer_gateway_rate", {
    p_project_id: projectId,
    p_action: action,
    p_rpc_hash: rpcHash,
  });
  if (error) return null;
  return data === true;
}
