import { createHash } from "node:crypto";

const ENABLED_VALUES = new Set(["1", "true", "yes", "on"]);

export interface CustomerRoutingConfig {
  enabled: boolean;
  secretHash: string | null;
  problem: "disabled" | "missing_rpc_secret" | null;
}

export function railwayOriginFromTarget(target: string | null | undefined): string | null {
  const hostname = target?.trim().toLowerCase();
  if (
    !hostname ||
    !/^[a-z0-9][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9-]{0,62})*\.up\.railway\.app$/.test(
      hostname,
    )
  ) {
    return null;
  }
  return `https://${hostname}`;
}

export function readCustomerRoutingConfig(
  env: NodeJS.ProcessEnv = process.env,
): CustomerRoutingConfig {
  const enabled = ENABLED_VALUES.has(
    (env.MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED ?? "").trim().toLowerCase(),
  );
  const secret = (env.MAVLY_CUSTOMER_ROUTING_RPC_SECRET ?? "").trim();
  const secretHash =
    secret.length >= 32
      ? createHash("sha256").update(secret, "utf8").digest("hex")
      : null;

  if (enabled && !secretHash) {
    return { enabled: true, secretHash: null, problem: "missing_rpc_secret" };
  }

  return {
    enabled,
    secretHash,
    problem: enabled ? null : "disabled",
  };
}
