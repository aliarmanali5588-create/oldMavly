/**
 * ═══ DEPLOYMENT DOMAINS ═════════════════════════════════════════════════════
 *
 * The deployment-facing view of custom domains: what to show, what to refuse, and
 * what counts as verified.
 *
 * ── WHAT THIS MODULE DOES NOT DO ────────────────────────────────────────────
 *
 * It does not attach, verify or remove a domain. That lifecycle already exists in
 * `src/lib/hosting/customer-hosting/customer-domains.ts` (855 lines) with TXT
 * ownership proof, Cloudflare record management and provider status reads. This
 * module is the *policy and presentation* layer over it, so the deployment API and
 * UI share one definition of "verified" instead of each inventing one.
 *
 * ── THE RULE THAT MATTERS ───────────────────────────────────────────────────
 *
 * ⚠️ A DOMAIN IS NOT VERIFIED BECAUSE A CNAME RESOLVES. Railway issues a TXT
 * verification record for a reason: a CNAME proves routing, not ownership. Anyone
 * can point a CNAME at a hostname they do not own. Ownership is proven by the TXT
 * record, and SSL is proven by the provider reporting the certificate ISSUED.
 *
 * Both facts are required, and neither is inferred.
 */

import type { DeploymentDomainView } from "@/lib/vcaas-types";
import { validateHostnameSyntax, type ValidationIssue } from "./deployment-validation";

export type DomainStatus =
  | "pending_dns"
  | "pending_ownership"
  | "pending_certificate"
  | "active"
  | "failed";

export interface DeploymentDomain {
  hostname: string;
  /** Whether Mavly proved TXT ownership. */
  ownershipVerified: boolean;
  /** Provider's routing-record state. */
  dnsStatus: string | null;
  /** Provider's certificate state. */
  certificateStatus: string | null;
  /** The single derived status the UI shows. */
  status: DomainStatus;
  isPrimary: boolean;
  /** What the user must do next, when something is outstanding. */
  nextStep: string | null;
}

/**
 * Derive one status from the two provider facts plus ownership.
 *
 * ⚠️ `active` requires ALL THREE: ownership proven, DNS valid, certificate issued.
 * Any two of them is a domain that does not serve HTTPS correctly, and calling it
 * active would be the exact false claim the brief forbids.
 */
export function deriveDomainStatus(input: {
  ownershipVerified: boolean;
  dnsStatus: string | null;
  certificateStatus: string | null;
  readiness?: string | null;
}): { status: DomainStatus; nextStep: string | null } {
  if (input.readiness === "failed") {
    return {
      status: "failed",
      nextStep:
        "Domain verification failed. Check that the DNS records match exactly what the provider returned, then verify again.",
    };
  }

  if (!input.ownershipVerified) {
    return {
      status: "pending_ownership",
      nextStep:
        "Add the TXT verification record shown for this domain, then verify. A CNAME alone does not prove you own the domain.",
    };
  }

  const dnsValid = (input.dnsStatus ?? "").toUpperCase() === "VALID";
  if (!dnsValid) {
    return {
      status: "pending_dns",
      nextStep:
        "Add the routing records shown for this domain. DNS changes can take a few minutes to propagate.",
    };
  }

  const certificateIssued = (input.certificateStatus ?? "").toUpperCase() === "ISSUED";
  if (!certificateIssued) {
    return {
      status: "pending_certificate",
      nextStep:
        "DNS is correct. The provider is still issuing the TLS certificate; this usually takes a few minutes.",
    };
  }

  return { status: "active", nextStep: null };
}

/**
 * Shape the deployment status wire's domain list into the deployment view.
 *
 * The wire already carries real provider state; this only derives the single status
 * and the next step, so the UI does not re-implement the rules.
 */
export function toDeploymentDomains(
  views: readonly DeploymentDomainView[],
  primaryHostname: string | null,
): DeploymentDomain[] {
  return views.map((view) => {
    const derived = deriveDomainStatus({
      ownershipVerified: view.ownership === "verified",
      dnsStatus: view.dnsStatus ?? null,
      certificateStatus: view.certificateStatus ?? null,
      readiness: view.readiness,
    });
    return {
      hostname: view.hostname,
      ownershipVerified: view.ownership === "verified",
      dnsStatus: view.dnsStatus ?? null,
      certificateStatus: view.certificateStatus ?? null,
      status: derived.status,
      isPrimary: primaryHostname !== null && view.hostname === primaryHostname,
      nextStep: derived.nextStep,
    };
  });
}

/**
 * Whether a hostname may be attached to this project.
 *
 * Refusals are specific so the UI can say why rather than "invalid domain".
 */
export function validateDomainAttachment(input: {
  hostname: string;
  existing: readonly DeploymentDomain[];
  /** Mavly's own platform hostname suffix, which a customer cannot claim. */
  platformSuffix: string;
  maxDomains: number;
}): { allowed: boolean; issue: ValidationIssue | null } {
  const syntax = validateHostnameSyntax(input.hostname);
  if (syntax) return { allowed: false, issue: syntax };

  if (input.hostname.endsWith(`.${input.platformSuffix}`) || input.hostname === input.platformSuffix) {
    return {
      allowed: false,
      issue: {
        severity: "error",
        code: "HOSTNAME_PLATFORM_OWNED",
        message: `Hostnames under ${input.platformSuffix} are issued by Mavly and cannot be attached as a custom domain.`,
      },
    };
  }

  if (input.existing.some((domain) => domain.hostname === input.hostname)) {
    return {
      allowed: false,
      issue: {
        severity: "error",
        code: "HOSTNAME_DUPLICATE",
        message: "That hostname is already attached to this project.",
      },
    };
  }

  if (input.existing.length >= input.maxDomains) {
    return {
      allowed: false,
      issue: {
        severity: "error",
        code: "HOSTNAME_LIMIT",
        message: `This project already has ${input.maxDomains} custom domains, which is the maximum.`,
      },
    };
  }

  return { allowed: true, issue: null };
}

/**
 * Whether SSL may be reported as active.
 *
 * ⚠️ A single function for this, because "SSL is on" is the claim most likely to be
 * made from insufficient evidence. It is true only when the provider reports the
 * certificate issued for a domain whose ownership Mavly proved.
 */
export function isSslActive(domain: DeploymentDomain): boolean {
  return (
    domain.ownershipVerified &&
    domain.certificateStatus !== null &&
    domain.certificateStatus.toUpperCase() === "ISSUED"
  );
}

/**
 * The primary domain for an environment.
 *
 * A primary domain is a display preference, not a routing decision: every attached
 * domain serves the same deployment. It exists so the UI has one URL to show.
 */
export function primaryDomain(
  domains: readonly DeploymentDomain[],
): DeploymentDomain | null {
  return domains.find((domain) => domain.isPrimary) ?? domains[0] ?? null;
}
