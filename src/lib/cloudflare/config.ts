/**
 * Server-only Cloudflare configuration for customer DNS and exact-host routes.
 *
 * Cloudflare manages Mavly's DNS, wildcard customer subdomains and custom
 * domains. The token is a CONTROL-PLANE credential and is never copied into a
 * customer service, a generated app or a browser response.
 *
 * A zone must be named explicitly in `MAVLY_CLOUDFLARE_ALLOWED_ZONES`. There is
 * no "any zone this token can see" mode: a wrong token scope must not be able to
 * rewrite an unrelated domain.
 */

export type CloudflareProblem =
  | "disabled"
  | "missing_token"
  | "missing_zone"
  | "zone_not_allowed"
  | "invalid_zone";

export interface CloudflareConfig {
  enabled: boolean;
  customerRoutingEnabled: boolean;
  token: string | null;
  /** Zone that owns `MAVLY_PUBLIC_DOMAIN` (for example `mavly.xyz`). */
  zoneId: string | null;
  zoneName: string | null;
  allowedZones: ReadonlySet<string> | null;
  problem: CloudflareProblem | null;
}

const ENABLED_VALUES = new Set(["1", "true", "yes", "on"]);
const ZONE_ID = /^[a-f0-9]{32}$/i;
const ZONE_NAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

function parseZones(raw: string | undefined): ReadonlySet<string> | null {
  const value = (raw ?? "").trim();
  if (!value) return null;
  const zones = value.split(/[,;]/).map((zone) => zone.trim().toLowerCase());
  if (zones.some((zone) => !zone || !ZONE_NAME.test(zone))) return null;
  return new Set(zones);
}

export function readCloudflareConfig(
  env: NodeJS.ProcessEnv = process.env,
): CloudflareConfig {
  const enabled = ENABLED_VALUES.has(
    (env.MAVLY_CLOUDFLARE_DNS_ENABLED ?? "").trim().toLowerCase(),
  );
  const customerRoutingEnabled = ENABLED_VALUES.has(
    (env.MAVLY_CLOUDFLARE_CUSTOMER_ROUTING_ENABLED ?? "").trim().toLowerCase(),
  );
  const token = (env.CLOUDFLARE_API_TOKEN ?? "").trim() || null;
  const rawZoneId = (env.CLOUDFLARE_ZONE_ID ?? "").trim();
  const zoneId = ZONE_ID.test(rawZoneId) ? rawZoneId : null;
  const rawZoneName = (env.CLOUDFLARE_ZONE_NAME ?? "").trim().toLowerCase();
  const zoneName = ZONE_NAME.test(rawZoneName) ? rawZoneName : null;
  const allowedZones = parseZones(env.MAVLY_CLOUDFLARE_ALLOWED_ZONES);

  if (!enabled) {
    return {
      enabled: false,
      customerRoutingEnabled,
      token,
      zoneId,
      zoneName,
      allowedZones,
      problem: "disabled",
    };
  }

  let problem: CloudflareProblem | null = null;
  if (!token) problem = "missing_token";
  else if (!rawZoneId) problem = "missing_zone";
  else if (!zoneId) problem = "invalid_zone";
  else if (!allowedZones || !zoneName || !allowedZones.has(zoneName)) {
    problem = "zone_not_allowed";
  }

  return { enabled, customerRoutingEnabled, token, zoneId, zoneName, allowedZones, problem };
}

export function isCloudflareConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  const config = readCloudflareConfig(env);
  return config.enabled && config.problem === null;
}
