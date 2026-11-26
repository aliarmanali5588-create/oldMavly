/**
 * ═══ CUSTOMER-OWNED CUSTOM DOMAINS ══════════════════════════════════════════
 *
 * A complete, honest workflow:
 *
 *   register (ownership challenge) → attach to the project's Railway service →
 *   customer adds the shown records at THEIR DNS provider → Mavly proves the
 *   ownership TXT → Railway verifies routing DNS + issues TLS → Mavly probes
 *   HTTPS → `live`.
 *
 * ⚠️ MAVLY DOES NOT WRITE THE CUSTOMER'S ZONE. The platform owns `mavly.xyz`;
 * `example.com` belongs to the customer. The UI shows exact CNAME/TXT records and
 * the customer adds them. No Cloudflare-for-SaaS layer is introduced.
 *
 * ⚠️ READINESS IS NOT A REQUEST STATE. `live` requires proven ownership, every
 * Railway routing record VALID, certificate ISSUED and a successful HTTPS probe.
 * A failed probe keeps the domain `verified` and retryable, not `live`.
 *
 * ⚠️ APEX HANDLING. DNS forbids a CNAME at the zone apex. The instructions say so
 * and `www` is registered as its own independent hostname; Mavly never pretends a
 * flattened record exists.
 */

import { getDeploymentRow, isDeploymentStoreFailure } from "@/lib/deployments/store";
import { getProject, isStoreFailure } from "@/lib/mavly/store";
import { readRailwayConfig } from "@/lib/hosting/railway/config";
import {
  checkCustomDomainAvailable,
  createCustomDomain,
  deleteCustomDomain,
  getCustomDomainStatus,
  listServiceDomains,
  type RailwayCustomDomainStatus,
} from "@/lib/hosting/railway/client";
import { readCustomerRoutingConfig } from "@/lib/customer-routing/config";
import type { VcaasDomain, VcaasDomainSslStatus, VcaasDomainStatus } from "@/lib/vcaas-types";

import {
  detachCustomerDomain,
  isHostingStoreFailure,
  listCustomerDomains,
  requestCustomerDomain,
  setCustomerDomainState,
  verifyCustomerDomainOwnership,
  type CustomerDomainReadiness,
  type CustomerDomainRecord,
} from "./store";
import {
  CUSTOMER_DOMAINS_PER_PROJECT,
  customerDomainInstructions,
  hostnameRejectionMessage,
  normalizeCustomerHostname,
  type DomainInstruction,
} from "./hostnames";
import { routingEvidence, verifyOwnershipTxt } from "./dns-verify";
import { probeHostname } from "./site-health";
import { sanitizeHostingMessage } from "./lifecycle";

export interface CustomerDomainFailure {
  status: number;
  code: string;
  error: string;
}

export type CustomerDomainResult<T> =
  | { ok: true; data: T }
  | ({ ok: false } & CustomerDomainFailure);

function fail(status: number, code: string, error: string): CustomerDomainResult<never> {
  return { ok: false, status, code, error };
}

/**
 * The migration-72 provider-state RPC requires the server-only routing proof for
 * owner calls. It is read here, never from the browser, and a missing value fails
 * closed before any provider mutation.
 */
function customerDomainProof(): CustomerDomainResult<string> {
  const routing = readCustomerRoutingConfig();
  if (!routing.secretHash) {
    return fail(
      503,
      "CUSTOMER_ROUTING_NOT_CONFIGURED",
      "Domain state cannot be persisted without the server-side routing proof.",
    );
  }
  return { ok: true, data: routing.secretHash };
}

export interface CustomerDomainView {
  hostname: string;
  ownership: "pending" | "verified";
  readiness: CustomerDomainReadiness;
  dnsValid: boolean | null;
  certificateIssued: boolean | null;
  certificateStatus: string | null;
  dnsTarget: string | null;
  /** Exact records the customer must add at their own DNS provider. */
  instructions: DomainInstruction[];
  isApex: boolean;
  createdAt: string;
  verifiedAt: string | null;
  lastCheckedAt: string | null;
  failure: { code: string; message: string } | null;
  /** Project-detail shape consumed by the existing workspace components. */
  wire: VcaasDomain;
}

interface OwnedProject {
  projectId: string;
  railwayProjectId: string | null;
  railwayServiceId: string | null;
  railwayEnvironmentId: string | null;
  railwayDeploymentId: string | null;
  customDomainId: string | null;
}

async function loadOwnedProject(
  userId: string,
  projectId: string,
): Promise<CustomerDomainResult<OwnedProject>> {
  const project = await getProject(userId, projectId);
  if (isStoreFailure(project)) {
    return fail(500, "UNKNOWN", "Could not load this project.");
  }
  if (!project.data || project.data.user_id !== userId) {
    return fail(403, "FORBIDDEN", "Project not found.");
  }

  const deployment = await getDeploymentRow(projectId);
  if (isDeploymentStoreFailure(deployment)) {
    return fail(500, deployment.code ?? "UNKNOWN", "Could not read the deployment status.");
  }
  const row = deployment.data;
  if (
    !row ||
    row.provider !== "railway" ||
    row.status !== "ready" ||
    !row.railway_service_id ||
    !row.railway_project_id ||
    !row.railway_environment_id
  ) {
    return fail(
      409,
      "DEPLOYMENT_REQUIRED",
      "Publish this project successfully before connecting a custom domain.",
    );
  }

  return {
    ok: true,
    data: {
      projectId,
      railwayProjectId: row.railway_project_id,
      railwayServiceId: row.railway_service_id,
      railwayEnvironmentId: row.railway_environment_id,
      railwayDeploymentId: row.railway_deployment_id ?? null,
      customDomainId: row.custom_domain_id ?? null,
    },
  };
}

function toWireDomain(record: CustomerDomainRecord): VcaasDomain {
  const instructions = customerDomainInstructions({
    hostname: record.hostname,
    dnsTarget: record.dnsTarget,
    railwayVerificationToken: railwayTokenOf(record),
    ownershipToken: record.verificationToken,
  });

  let status: VcaasDomainStatus;
  if (record.readiness === "live") status = "active";
  else if (record.readiness === "failed") status = "blocked";
  else if (record.ownershipStatus !== "verified") status = "pending_validation";
  else status = record.dnsStatus === "valid" ? "pending_deployment" : "pending_validation";

  let sslStatus: VcaasDomainSslStatus;
  if (record.readiness === "live" || record.certificateStatus === "ISSUED") sslStatus = "active";
  else if (record.readiness === "failed") sslStatus = "validation_timed_out";
  else if (record.certificateStatus) sslStatus = "issuing";
  else sslStatus = "initializing";

  return {
    hostname: record.hostname,
    status,
    sslStatus,
    dnsRecordsToAdd: instructions.map((entry) => ({
      type: entry.type,
      name: entry.name,
      value: entry.value,
    })),
    createdAt: record.createdAt,
    updatedAt: record.lastCheckedAt ?? record.createdAt,
    source: "manual",
    canonicalHost: null,
  };
}

/** Railway's TXT value is stored on the routing record list, not a secret column. */
function railwayTokenOf(record: CustomerDomainRecord): string | null {
  const verification = record.routingRecords.find(
    (entry) => entry.type === "TXT" && entry.value.startsWith("railway-verify="),
  );
  return verification ? verification.value.slice("railway-verify=".length) : null;
}

function toView(record: CustomerDomainRecord): CustomerDomainView {
  const normalized = normalizeCustomerHostname(record.hostname);
  return {
    hostname: record.hostname,
    ownership: record.ownershipStatus === "verified" ? "verified" : "pending",
    readiness: record.readiness,
    dnsValid: record.dnsStatus === "valid" ? true : record.dnsStatus ? false : null,
    certificateIssued: record.certificateStatus === "ISSUED" ? true : null,
    certificateStatus: record.certificateStatus,
    dnsTarget: record.dnsTarget,
    instructions: customerDomainInstructions({
      hostname: record.hostname,
      dnsTarget: record.dnsTarget,
      railwayVerificationToken: railwayTokenOf(record),
      ownershipToken: record.verificationToken,
    }),
    isApex: normalized.ok ? normalized.isApex : false,
    createdAt: record.createdAt,
    verifiedAt: record.verifiedAt,
    lastCheckedAt: record.lastCheckedAt,
    failure:
      record.readiness === "failed" && record.failureCode
        ? {
            code: record.failureCode,
            message: record.failureMessage ?? "The domain could not be activated.",
          }
        : null,
    wire: toWireDomain(record),
  };
}

export async function listCustomerDomainViews(
  userId: string,
  projectId: string,
): Promise<CustomerDomainResult<CustomerDomainView[]>> {
  const project = await getProject(userId, projectId);
  if (isStoreFailure(project)) return fail(500, "UNKNOWN", "Could not load this project.");
  if (!project.data || project.data.user_id !== userId) {
    return fail(403, "FORBIDDEN", "Project not found.");
  }

  const domains = await listCustomerDomains(projectId);
  if (isHostingStoreFailure(domains)) {
    if (domains.code === "MIGRATION_REQUIRED" || domains.code === "42P01" || domains.code === "42883") {
      return fail(
        503,
        "DOMAIN_SCHEMA_REQUIRED",
        "Apply migration 72 before using customer domains.",
      );
    }
    return fail(500, "DOMAIN_LIST_FAILED", "Could not load customer domains.");
  }
  return { ok: true, data: domains.data.map(toView) };
}

/** The first registered domain, for the project document's `customDomain` field. */
export async function primaryCustomerDomainWire(
  projectId: string,
): Promise<VcaasDomain | null> {
  const domains = await listCustomerDomains(projectId);
  if (isHostingStoreFailure(domains) || domains.data.length === 0) return null;
  return toWireDomain(domains.data[0]);
}

async function ensureRailwayDomain(input: {
  project: OwnedProject;
  hostname: string;
  existingDomainId: string | null;
}): Promise<
  | { ok: true; status: RailwayCustomDomainStatus }
  | { ok: false; status: number; code: string; error: string }
> {
  const railway = readRailwayConfig();
  if (!railway.enabled || railway.problem !== null) {
    return {
      ok: false,
      status: 503,
      code: "BACKEND_NOT_CONFIGURED",
      error: "Railway customer hosting is not configured.",
    };
  }
  if (!input.project.railwayProjectId || !input.project.railwayServiceId || !input.project.railwayEnvironmentId) {
    return {
      ok: false,
      status: 409,
      code: "DEPLOYMENT_REQUIRED",
      error: "Publish this project successfully before connecting a custom domain.",
    };
  }

  try {
    if (input.existingDomainId) {
      return {
        ok: true,
        status: await getCustomDomainStatus(railway, {
          id: input.existingDomainId,
          projectId: input.project.railwayProjectId,
        }),
      };
    }

    /**
     * ⚠️ REUSE BEFORE CREATE. A retry must not add a second Railway domain. The
     * deterministic hostname is listed on the service first.
     */
    const existing = await listServiceDomains(railway, {
      projectId: input.project.railwayProjectId,
      environmentId: input.project.railwayEnvironmentId,
      serviceId: input.project.railwayServiceId,
    });
    const match = existing.find(
      (entry) => entry.kind === "custom" && entry.domain.toLowerCase() === input.hostname,
    );
    const domainId =
      match?.id ??
      (
        await createCustomDomain(railway, {
          projectId: input.project.railwayProjectId,
          environmentId: input.project.railwayEnvironmentId,
          serviceId: input.project.railwayServiceId,
          domain: input.hostname,
        })
      ).id;

    return {
      ok: true,
      status: await getCustomDomainStatus(railway, {
        id: domainId,
        projectId: input.project.railwayProjectId,
      }),
    };
  } catch (error) {
    return {
      ok: false,
      status: 502,
      code: "DOMAIN_PROVIDER_UNAVAILABLE",
      error: sanitizeHostingMessage(
        error instanceof Error ? error.message : "Railway did not accept this hostname.",
      ),
    };
  }
}

async function persistProviderState(input: {
  projectId: string;
  record: CustomerDomainRecord;
  status: RailwayCustomDomainStatus;
  healthOk: boolean | null;
  secretHash: string;
}): Promise<CustomerDomainResult<CustomerDomainReadiness>> {
  const { record, status } = input;
  const ownershipVerified = record.ownershipStatus === "verified";
  const certificateFailed = /FAIL|ERROR|TIMEOUT/i.test(status.certificateStatus ?? "");
  const dnsTarget = status.dns[0]?.requiredValue ?? record.dnsTarget;
  const routingRecords = [
    ...(dnsTarget
      ? [{ type: "CNAME" as const, name: record.hostname, value: dnsTarget }]
      : []),
    ...(status.verificationToken
      ? [
          {
            type: "TXT" as const,
            name: `_railway-verify.${record.hostname}`,
            value: `railway-verify=${status.verificationToken}`,
          },
        ]
      : []),
  ];

  let readiness: CustomerDomainReadiness = "pending";
  let failureCode: string | null = null;
  let failureMessage: string | null = null;

  if (!ownershipVerified) {
    readiness = "pending";
  } else if (certificateFailed) {
    readiness = "failed";
    failureCode = "DOMAIN_CERTIFICATE_FAILED";
    failureMessage = "Railway could not issue a certificate for this hostname.";
  } else if (status.dnsValid && status.certificateIssued && input.healthOk === true) {
    readiness = "live";
  } else {
    readiness = "verified";
  }

  const saved = await setCustomerDomainState({
    projectId: input.projectId,
    hostname: record.hostname,
    railwayDomainId: status.id,
    dnsTarget,
    routingRecords,
    dnsStatus: status.dnsValid ? "valid" : (status.dns[0]?.status.toLowerCase() ?? "pending"),
    certificateStatus: status.certificateStatus,
    readiness,
    failureCode,
    failureMessage,
    secretHash: input.secretHash,
    healthOk: input.healthOk,
  });
  if (isHostingStoreFailure(saved)) {
    return fail(
      saved.code === "42501" || saved.code === "23514" ? 503 : 500,
      "DOMAIN_STATE_WRITE_FAILED",
      "The domain provider state could not be saved.",
    );
  }
  if (saved.data !== true) {
    return fail(409, "DOMAIN_NOT_FOUND", "The registered domain could not be updated.");
  }

  /**
   * Routing DNS evidence is informational for the customer. Railway's own
   * `dnsValid` remains authoritative for certificate issuance, so this never
   * upgrades readiness; it only runs when the records still look missing.
   */
  if (!status.dnsValid && ownershipVerified && dnsTarget) {
    await routingEvidence({ hostname: record.hostname, expectedTarget: dnsTarget });
  }

  return { ok: true, data: readiness };
}

async function readRecord(
  projectId: string,
  hostname: string,
): Promise<CustomerDomainResult<CustomerDomainRecord>> {
  const domains = await listCustomerDomains(projectId);
  if (isHostingStoreFailure(domains)) {
    return fail(500, "DOMAIN_LIST_FAILED", "Could not load customer domains.");
  }
  const record = domains.data.find((entry) => entry.hostname === hostname);
  return record
    ? { ok: true, data: record }
    : fail(404, "DOMAIN_NOT_FOUND", "The domain is not registered to this project.");
}

export async function attachCustomerDomain(
  userId: string,
  projectId: string,
  rawHostname: string,
): Promise<CustomerDomainResult<CustomerDomainView>> {
  const normalized = normalizeCustomerHostname(rawHostname);
  if (normalized.ok === false) {
    return fail(400, "INVALID_HOSTNAME", hostnameRejectionMessage(normalized.reason));
  }
  const hostname = normalized.hostname;

  const project = await loadOwnedProject(userId, projectId);
  if (project.ok === false) return project;
  const proof = customerDomainProof();
  if (proof.ok === false) return proof;

  const existing = await listCustomerDomains(projectId);
  if (isHostingStoreFailure(existing)) {
    return fail(
      existing.code === "42P01" || existing.code === "42883" ? 503 : 500,
      existing.code === "42P01" || existing.code === "42883" ? "DOMAIN_SCHEMA_REQUIRED" : "DOMAIN_LIST_FAILED",
      "Customer domains are not available on this deployment yet.",
    );
  }
  const already = existing.data.find((entry) => entry.hostname === hostname);
  if (existing.data.length >= CUSTOMER_DOMAINS_PER_PROJECT && !already) {
    return fail(
      409,
      "DOMAIN_LIMIT_REACHED",
      `A project can connect at most ${CUSTOMER_DOMAINS_PER_PROJECT} custom domains.`,
    );
  }

  const railway = readRailwayConfig();
  if (!railway.enabled || railway.problem !== null) {
    return fail(503, "BACKEND_NOT_CONFIGURED", "Railway customer hosting is not configured.");
  }
  try {
    /** A hostname this project already owns is never "taken" by itself. */
    if (!already) {
      const availability = await checkCustomDomainAvailable(railway, hostname);
      if (!availability.available) {
        return fail(
          409,
          "DOMAIN_TAKEN",
          availability.message ?? "This hostname is already attached to another deployment.",
        );
      }
    }
  } catch (error) {
    return fail(
      502,
      "DOMAIN_PROVIDER_UNAVAILABLE",
      sanitizeHostingMessage(error instanceof Error ? error.message : "Railway is unavailable."),
    );
  }

  const requested = await requestCustomerDomain({ projectId, hostname });
  if (requested.ok === false) {
    if (requested.code === "23505") {
      return fail(409, "DOMAIN_TAKEN", "This hostname is already assigned to another project.");
    }
    if (requested.code === "54000") {
      return fail(409, "DOMAIN_LIMIT_REACHED", "This project has reached its domain limit.");
    }
    return fail(409, "DOMAIN_REGISTRATION_REFUSED", "The domain could not be registered.");
  }

  const record = await readRecord(projectId, hostname);
  if (record.ok === false) return record;

  const attached = await ensureRailwayDomain({
    project: project.data,
    hostname,
    existingDomainId: record.data.railwayDomainId,
  });
  if (attached.ok === false) {
    return fail(attached.status, attached.code, attached.error);
  }

  const persisted = await persistProviderState({
    projectId,
    record: { ...record.data, verificationToken: requested.data.token },
    status: attached.status,
    healthOk: null,
    secretHash: proof.data,
  });
  if (persisted.ok === false) return persisted;

  const refreshed = await readRecord(projectId, hostname);
  if (refreshed.ok === false) return refreshed;
  return { ok: true, data: toView(refreshed.data) };
}

export async function verifyCustomerDomain(
  userId: string,
  projectId: string,
  rawHostname: string,
): Promise<CustomerDomainResult<CustomerDomainView>> {
  const normalized = normalizeCustomerHostname(rawHostname);
  if (normalized.ok === false) {
    return fail(400, "INVALID_HOSTNAME", hostnameRejectionMessage(normalized.reason));
  }
  const hostname = normalized.hostname;

  const project = await loadOwnedProject(userId, projectId);
  if (project.ok === false) return project;
  const proof = customerDomainProof();
  if (proof.ok === false) return proof;
  const record = await readRecord(projectId, hostname);
  if (record.ok === false) return record;

  if (record.data.ownershipStatus !== "verified") {
    if (!record.data.verificationToken) {
      return fail(409, "DOMAIN_TOKEN_MISSING", "The domain ownership challenge is missing; remove and re-add the domain.");
    }
    const txtProof = await verifyOwnershipTxt({
      hostname,
      token: record.data.verificationToken,
    });
    if (txtProof.ok === false) {
      return fail(
        503,
        "DOMAIN_DNS_UNAVAILABLE",
        "The domain's DNS could not be checked right now. Try again shortly.",
      );
    }
    if (txtProof.values.length === 0) {
      return fail(
        409,
        "DOMAIN_OWNERSHIP_NOT_VERIFIED",
        "The required Mavly verification TXT record was not found yet.",
      );
    }

    const verified = await verifyCustomerDomainOwnership({
      projectId,
      hostname,
      secretHash: proof.data,
    });
    if (verified.ok === false) {
      return fail(500, "DOMAIN_VERIFICATION_FAILED", "Could not save the domain ownership proof.");
    }
  }

  const attached = await ensureRailwayDomain({
    project: project.data,
    hostname,
    existingDomainId: record.data.railwayDomainId,
  });
  if (attached.ok === false) return fail(attached.status, attached.code, attached.error);

  const health =
    attached.status.dnsValid && attached.status.certificateIssued
      ? await probeHostname(hostname)
      : null;

  const persisted = await persistProviderState({
    projectId,
    record: { ...record.data, ownershipStatus: "verified" },
    status: attached.status,
    healthOk: health ? health.ok : null,
    secretHash: proof.data,
  });
  if (persisted.ok === false) return persisted;

  const refreshed = await readRecord(projectId, hostname);
  if (refreshed.ok === false) return refreshed;
  return { ok: true, data: toView(refreshed.data) };
}

/** Refresh one domain from provider state (owner-triggered "Check now"). */
export async function refreshCustomerDomain(
  userId: string,
  projectId: string,
  rawHostname: string,
): Promise<CustomerDomainResult<CustomerDomainView>> {
  const normalized = normalizeCustomerHostname(rawHostname);
  if (normalized.ok === false) {
    return fail(400, "INVALID_HOSTNAME", hostnameRejectionMessage(normalized.reason));
  }
  const project = await loadOwnedProject(userId, projectId);
  if (project.ok === false) return project;
  const proof = customerDomainProof();
  if (proof.ok === false) return proof;
  const record = await readRecord(projectId, normalized.hostname);
  if (record.ok === false) return record;
  if (!record.data.railwayDomainId) {
    return fail(
      409,
      "DOMAIN_NOT_ATTACHED",
      "The domain is not attached to the deployment yet. Verify it again.",
    );
  }

  const railway = readRailwayConfig();
  if (!railway.enabled || railway.problem !== null) {
    return fail(503, "BACKEND_NOT_CONFIGURED", "Railway customer hosting is not configured.");
  }
  let status: RailwayCustomDomainStatus;
  try {
    status = await getCustomDomainStatus(railway, {
      id: record.data.railwayDomainId,
      projectId: project.data.railwayProjectId as string,
    });
  } catch (error) {
    return fail(
      502,
      "DOMAIN_PROVIDER_UNAVAILABLE",
      sanitizeHostingMessage(error instanceof Error ? error.message : "Railway is unavailable."),
    );
  }

  const health =
    record.data.ownershipStatus === "verified" &&
    status.dnsValid &&
    status.certificateIssued
      ? await probeHostname(record.data.hostname)
      : null;

  const persisted = await persistProviderState({
    projectId,
    record: record.data,
    status,
    healthOk: health ? health.ok : null,
    secretHash: proof.data,
  });
  if (persisted.ok === false) return persisted;

  const refreshed = await readRecord(projectId, record.data.hostname);
  if (refreshed.ok === false) return refreshed;
  return { ok: true, data: toView(refreshed.data) };
}

export async function removeCustomerDomain(
  userId: string,
  projectId: string,
  rawHostname: string,
): Promise<CustomerDomainResult<{ hostname: string; removed: true }>> {
  const normalized = normalizeCustomerHostname(rawHostname);
  if (normalized.ok === false) {
    return fail(400, "INVALID_HOSTNAME", hostnameRejectionMessage(normalized.reason));
  }
  const project = await loadOwnedProject(userId, projectId);
  if (project.ok === false) return project;
  const record = await readRecord(projectId, normalized.hostname);
  if (record.ok === false) return record;

  /**
   * Detach at Railway BEFORE deleting the local row, so the provider id is still
   * known. A provider failure keeps the row and is reported; a 404 means it is
   * already gone and removal can proceed.
   */
  if (record.data.railwayDomainId) {
    const railway = readRailwayConfig();
    if (railway.enabled && railway.problem === null) {
      try {
        await deleteCustomDomain(railway, record.data.railwayDomainId);
      } catch (error) {
        const status =
          typeof error === "object" && error !== null && "status" in error
            ? Number((error as { status?: number }).status ?? 0)
            : 0;
        if (status !== 404) {
          return fail(
            502,
            "DOMAIN_PROVIDER_UNAVAILABLE",
            "Railway could not detach this hostname. Nothing was removed; try again.",
          );
        }
      }
    }
  }

  const detached = await detachCustomerDomain({ projectId, hostname: record.data.hostname });
  if (detached.ok === false) {
    return fail(500, "DOMAIN_REMOVE_FAILED", "Could not remove the domain mapping.");
  }
  return { ok: true, data: { hostname: record.data.hostname, removed: true } };
}
