/**
 * ═══ CUSTOMER HOSTNAME NORMALISATION (PURE) ══════════════════════════════════
 *
 * Every customer-supplied hostname passes through here before it reaches
 * Railway, the database or a DNS instruction. The same rules are re-checked in
 * SQL, but this is where a case/trailing-dot/IDN/port/path bypass is refused.
 *
 * ⚠️ ASCII ONLY. An internationalised name must arrive punycode-encoded. Accepting
 * raw Unicode would let two visibly identical names map to different DNS names,
 * which is a domain-conflict and impersonation problem, not a formatting one.
 *
 * ⚠️ `mavly.xyz` IS NEVER A CUSTOMER DOMAIN. The platform subdomain is derived
 * from the owned project id and is not user-assignable.
 */

import { MAVLY_PUBLIC_DOMAIN } from "@/lib/mavly-hostname";

export const CUSTOMER_DOMAIN_MAX = 253;
export const CUSTOMER_DOMAINS_PER_PROJECT = 5;

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export type HostnameRejection =
  | "empty"
  | "too_long"
  | "invalid_shape"
  | "ip_address"
  | "mavly_domain"
  | "wildcard"
  | "scheme_or_path";

export function normalizeCustomerHostname(
  input: unknown,
): { ok: true; hostname: string; isApex: boolean } | { ok: false; reason: HostnameRejection } {
  if (typeof input !== "string") return { ok: false, reason: "empty" };

  let value = input.trim().toLowerCase();
  if (!value) return { ok: false, reason: "empty" };
  if (value.includes("*")) return { ok: false, reason: "wildcard" };
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(value) || /[/?#@\s]/.test(value)) {
    return { ok: false, reason: "scheme_or_path" };
  }
  // A trailing dot is a valid absolute FQDN but would create a second spelling of
  // the same name. Strip exactly one.
  if (value.endsWith(".")) value = value.slice(0, -1);
  if (!value) return { ok: false, reason: "empty" };
  if (value.length > CUSTOMER_DOMAIN_MAX) return { ok: false, reason: "too_long" };

  const labels = value.split(".");
  if (labels.length < 2 || labels.some((label) => !LABEL.test(label))) {
    return { ok: false, reason: "invalid_shape" };
  }
  if (/^[0-9.]+$/.test(value)) return { ok: false, reason: "ip_address" };
  if (value === MAVLY_PUBLIC_DOMAIN || value.endsWith(`.${MAVLY_PUBLIC_DOMAIN}`)) {
    return { ok: false, reason: "mavly_domain" };
  }

  return { ok: true, hostname: value, isApex: labels.length === 2 };
}

export function hostnameRejectionMessage(reason: HostnameRejection): string {
  switch (reason) {
    case "too_long":
      return "The hostname is too long.";
    case "invalid_shape":
      return "Enter a valid hostname such as app.example.com.";
    case "ip_address":
      return "An IP address is not a domain name.";
    case "mavly_domain":
      return "A mavly.xyz address is assigned automatically and cannot be added as a custom domain.";
    case "wildcard":
      return "Wildcard hostnames are not supported.";
    case "scheme_or_path":
      return "Enter only the hostname, without a scheme, port or path.";
    default:
      return "Enter a hostname.";
  }
}

/**
 * The sibling `www` name of an apex domain, and the reverse. Used to explain the
 * canonical address; a customer may register both and they are independent rows.
 */
export function wwwAliasOf(hostname: string): string | null {
  if (hostname.startsWith("www.")) {
    const apex = hostname.slice(4);
    return apex.split(".").length >= 2 ? apex : null;
  }
  const labels = hostname.split(".");
  return labels.length === 2 ? `www.${hostname}` : null;
}

export interface DomainInstruction {
  type: "CNAME" | "TXT";
  name: string;
  value: string;
  purpose: "routing" | "verification" | "ownership";
}

/**
 * The exact records a customer must add at THEIR DNS provider.
 *
 * ⚠️ MAVLY CANNOT WRITE THESE. Mavly owns `mavly.xyz`; a customer zone is
 * controlled by the customer (or their registrar). An apex name additionally
 * needs the provider's CNAME-flattening/ALIAS support because DNS forbids a
 * CNAME at the zone apex — the UI must say so rather than imply Mavly did it.
 */
export function customerDomainInstructions(input: {
  hostname: string;
  dnsTarget: string | null;
  railwayVerificationToken: string | null;
  ownershipToken: string;
}): DomainInstruction[] {
  const instructions: DomainInstruction[] = [];
  if (input.dnsTarget) {
    instructions.push({
      type: "CNAME",
      name: input.hostname,
      value: input.dnsTarget,
      purpose: "routing",
    });
  }
  if (input.railwayVerificationToken) {
    instructions.push({
      type: "TXT",
      name: `_railway-verify.${input.hostname}`,
      value: `railway-verify=${input.railwayVerificationToken}`,
      purpose: "verification",
    });
  }
  instructions.push({
    type: "TXT",
    name: `_mavly-verification.${input.hostname}`,
    value: `mavly-verification=${input.ownershipToken}`,
    purpose: "ownership",
  });
  return instructions;
}
