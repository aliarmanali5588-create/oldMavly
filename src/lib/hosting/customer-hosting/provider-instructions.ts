/**
 * Pure provider-fact validation for customer-owned domains.
 *
 * Railway sometimes returns a status before both the CNAME target and the
 * `_railway-verify` token are available. Mavly must not call such a partial
 * response "registered": the UI promises exact records, and an omitted record is
 * worse than a truthful retry. Previously persisted exact values may be reused,
 * but a first attach with neither value is refused.
 */

export interface ProviderInstructionFacts {
  statusDnsTarget: string | null;
  statusVerificationToken: string | null;
  storedDnsTarget: string | null;
  storedVerificationToken: string | null;
}

export type ProviderInstructions =
  | { ok: true; dnsTarget: string; verificationToken: string }
  | { ok: false; code: "DOMAIN_PROVIDER_INCOMPLETE"; error: string };

function exact(value: string | null | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function requireProviderInstructions(input: ProviderInstructionFacts): ProviderInstructions {
  const dnsTarget = exact(input.statusDnsTarget) ?? exact(input.storedDnsTarget);
  const verificationToken =
    exact(input.statusVerificationToken) ?? exact(input.storedVerificationToken);

  if (!dnsTarget || !verificationToken) {
    return {
      ok: false,
      code: "DOMAIN_PROVIDER_INCOMPLETE",
      error:
        "Railway did not return the exact routing records for this hostname yet. Check the domain again before adding DNS records.",
    };
  }

  return { ok: true, dnsTarget, verificationToken };
}
