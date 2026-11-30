/**
 * Cloudflare DNS records for customer hostnames.
 *
 * Fixed origin (`https://api.cloudflare.com/client/v4`), bearer token, bounded
 * timeout, no redirects and no caller-supplied URL. The record name is derived
 * from an owned project (`<project-id>.mavly.xyz`) and re-validated here; a
 * browser hostname is never accepted as proof of ownership.
 */

import { MAVLY_PUBLIC_DOMAIN } from "@/lib/mavly-hostname";
import { isReservedLabel } from "@/lib/reserved-hostnames";
import { isRoutableProjectSlug } from "@/lib/project-slug";
import type { CloudflareConfig } from "./config";

export const CLOUDFLARE_API_ORIGIN = "https://api.cloudflare.com/client/v4";
const REQUEST_TIMEOUT_MS = 15_000;

export type CloudflareFailureCode =
  | "not_configured"
  | "unauthorized"
  | "rate_limited"
  | "record_conflict"
  | "upstream_error"
  | "timeout"
  | "network_error"
  | "invalid_response"
  | "invalid_hostname"
  | "route_conflict";

export class CloudflareError extends Error {
  // ⚠️ EXPLICIT FIELDS, NOT CONSTRUCTOR PARAMETER PROPERTIES. Node's strip-only
  // TypeScript loader (used by `npm test`) rejects parameter properties outright.
  readonly code: CloudflareFailureCode;
  readonly status: number;

  constructor(code: CloudflareFailureCode, message: string, status = 0) {
    super(message);
    this.name = "CloudflareError";
    this.code = code;
    this.status = status;
  }
}

interface Envelope<T> {
  success?: boolean;
  result?: T;
  errors?: Array<{ code?: number; message?: string }>;
}

export interface DnsRecord {
  id: string;
  name: string;
  type: string;
  content: string;
  proxied: boolean;
  comment?: string | null;
}

/**
 * The name Railway's ownership-check TXT record must have for a hostname.
 *
 * Railway requires `_railway-verify.<hostname>` with the value
 * `railway-verify=<verificationToken>`; without it a custom domain returns 404
 * even after the routing CNAME resolves.
 */
export function railwayVerificationRecordName(hostname: string): string {
  const host = hostname.trim().toLowerCase();
  if (!HOSTNAME.test(host)) {
    throw new CloudflareError("invalid_hostname", "The hostname is not valid.");
  }
  return `_railway-verify.${host}`;
}

const HOSTNAME = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

/** Records Mavly wrote carry this comment; anything else is not ours to delete. */
const MAVLY_RECORD_COMMENT = "mavly-tenant";
const CUSTOMER_ROUTER_WORKER = "mavly-customer-router";

interface WorkerRoute {
  id: string;
  pattern: string;
  script?: string | null;
}

/**
 * The only hostname shape this module will write: one routable label directly
 * beneath Mavly's public domain.
 */
export function tenantRecordName(projectId: string): string {
  const slug = projectId.trim().toLowerCase();
  if (!isRoutableProjectSlug(slug) || isReservedLabel(slug)) {
    throw new CloudflareError("invalid_hostname", "This project id cannot own a Mavly hostname.");
  }
  return `${slug}.${MAVLY_PUBLIC_DOMAIN}`;
}

function tenantWorkerRoutePattern(projectId: string): string {
  return `${tenantRecordName(projectId)}/*`;
}

async function request<T>(
  config: CloudflareConfig,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown,
): Promise<T> {
  if (!config.enabled || config.problem !== null || !config.token || !config.zoneId) {
    throw new CloudflareError("not_configured", "Cloudflare DNS is not configured.");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${CLOUDFLARE_API_ORIGIN}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${config.token}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });

    const payload = (await response.json().catch(() => null)) as Envelope<T> | null;

    if (response.status === 401 || response.status === 403) {
      throw new CloudflareError("unauthorized", "Cloudflare rejected the API token.", response.status);
    }
    if (response.status === 429) {
      throw new CloudflareError("rate_limited", "Cloudflare rate-limited this request.", 429);
    }
    if (!response.ok || payload?.success !== true || payload.result === undefined) {
      const first = payload?.errors?.[0]?.message;
      throw new CloudflareError(
        response.ok ? "invalid_response" : "upstream_error",
        first ?? `Cloudflare answered ${response.status}.`,
        response.status,
      );
    }
    return payload.result;
  } catch (error) {
    if (error instanceof CloudflareError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new CloudflareError("timeout", "Cloudflare did not answer in time.");
    }
    throw new CloudflareError("network_error", "Cloudflare could not be reached.");
  } finally {
    clearTimeout(timer);
  }
}

async function findRecordByName(
  config: CloudflareConfig,
  type: "CNAME" | "TXT",
  name: string,
): Promise<DnsRecord | null> {
  const result = await request<DnsRecord[]>(
    config,
    "GET",
    `/zones/${config.zoneId}/dns_records?type=${type}&name=${encodeURIComponent(name)}`,
  );
  return result[0] ?? null;
}

export async function upsertTenantWorkerRoute(
  config: CloudflareConfig,
  projectId: string,
): Promise<{ created: boolean }> {
  const pattern = tenantWorkerRoutePattern(projectId);
  const routes = await request<WorkerRoute[]>(
    config,
    "GET",
    `/zones/${config.zoneId}/workers/routes`,
  );
  const existing = routes.find((route) => route.pattern === pattern);
  if (existing) {
    if (existing.script !== CUSTOMER_ROUTER_WORKER) {
      throw new CloudflareError(
        "route_conflict",
        "A different Cloudflare Worker already owns this customer hostname route.",
      );
    }
    return { created: false };
  }
  await request<WorkerRoute>(
    config,
    "POST",
    `/zones/${config.zoneId}/workers/routes`,
    { pattern, script: CUSTOMER_ROUTER_WORKER },
  );
  return { created: true };
}

export async function deleteTenantWorkerRoute(
  config: CloudflareConfig,
  projectId: string,
): Promise<boolean> {
  const pattern = tenantWorkerRoutePattern(projectId);
  const routes = await request<WorkerRoute[]>(
    config,
    "GET",
    `/zones/${config.zoneId}/workers/routes`,
  );
  const existing = routes.find((route) => route.pattern === pattern);
  if (!existing) return false;
  if (existing.script !== CUSTOMER_ROUTER_WORKER) {
    throw new CloudflareError(
      "route_conflict",
      "A different Cloudflare Worker owns this customer hostname route; it was not removed.",
    );
  }
  await request<WorkerRoute>(
    config,
    "DELETE",
    `/zones/${config.zoneId}/workers/routes/${encodeURIComponent(existing.id)}`,
  );
  return true;
}

/** Read the CNAME that currently owns a tenant hostname, if any. */
export async function findTenantRecord(
  config: CloudflareConfig,
  projectId: string,
): Promise<DnsRecord | null> {
  return findRecordByName(config, "CNAME", tenantRecordName(projectId));
}

/**
 * Point a tenant hostname at the Railway-returned target. Existing proxy state is
 * preserved unless the caller explicitly requests a change. Re-pointing an
 * existing record to a different target is refused.
 */
export async function upsertTenantCname(
  config: CloudflareConfig,
  input: {
    projectId: string;
    target: string;
    /** Set only after the exact-host Worker and its migration are prepared. */
    proxied?: boolean;
  },
): Promise<{ record: DnsRecord; created: boolean }> {
  const name = tenantRecordName(input.projectId);
  const target = input.target.trim().toLowerCase();
  const proxied = input.proxied;
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(target)) {
    throw new CloudflareError("invalid_hostname", "The deployment origin is not a valid hostname.");
  }

  const existing = await findTenantRecord(config, input.projectId);
  if (existing) {
    if (existing.content.toLowerCase() !== target) {
      throw new CloudflareError(
        "record_conflict",
        "This hostname already points at a different deployment.",
      );
    }
    if (proxied !== undefined && existing.proxied !== proxied) {
      if (existing.comment !== MAVLY_RECORD_COMMENT) {
        throw new CloudflareError(
          "record_conflict",
          "Mavly will not change proxy settings on a DNS record it does not own.",
        );
      }
      const updated = await request<DnsRecord>(
        config,
        "PATCH",
        `/zones/${config.zoneId}/dns_records/${existing.id}`,
        { type: "CNAME", name, content: target, proxied, ttl: 1, comment: MAVLY_RECORD_COMMENT },
      );
      return { record: updated, created: false };
    }
    return { record: existing, created: false };
  }

  const record = await request<DnsRecord>(
    config,
    "POST",
    `/zones/${config.zoneId}/dns_records`,
    {
      type: "CNAME",
      name,
      content: target,
      proxied: proxied ?? false,
      ttl: 1,
      comment: MAVLY_RECORD_COMMENT,
    },
  );
  return { record, created: true };
}

/**
 * Write Railway's ownership-verification TXT record for a Mavly hostname.
 *
 * ⚠️ REQUIRED, NOT OPTIONAL. Railway issues a certificate only after both the
 * routing CNAME and this TXT record verify, so a publish that skipped it would
 * report a domain that never resolves. Only Mavly's own record is ever
 * rewritten; a foreign TXT record at the same name is reported, not replaced.
 */
export async function upsertTenantVerificationTxt(
  config: CloudflareConfig,
  input: { projectId: string; verificationToken: string },
): Promise<{ record: DnsRecord; created: boolean }> {
  const hostname = tenantRecordName(input.projectId);
  const name = railwayVerificationRecordName(hostname);
  const content = `railway-verify=${input.verificationToken.trim()}`;
  if (input.verificationToken.trim().length === 0 || input.verificationToken.length > 512) {
    throw new CloudflareError("invalid_response", "Railway returned no usable verification token.");
  }

  const existing = await findRecordByName(config, "TXT", name);
  if (existing) {
    if (existing.comment !== MAVLY_RECORD_COMMENT) {
      throw new CloudflareError(
        "record_conflict",
        "A DNS record Mavly does not own already exists at the verification name.",
      );
    }
    if (existing.content === content) return { record: existing, created: false };
    const updated = await request<DnsRecord>(
      config,
      "PATCH",
      `/zones/${config.zoneId}/dns_records/${existing.id}`,
      { type: "TXT", name, content, ttl: 1, comment: MAVLY_RECORD_COMMENT },
    );
    return { record: updated, created: false };
  }

  const record = await request<DnsRecord>(
    config,
    "POST",
    `/zones/${config.zoneId}/dns_records`,
    { type: "TXT", name, content, ttl: 1, comment: MAVLY_RECORD_COMMENT },
  );
  return { record, created: true };
}

/**
 * Remove a tenant's Mavly-owned DNS records (routing CNAME and verification
 * TXT). Only records carrying this module's comment are eligible; anything else
 * is reported instead of deleted. Returns what was actually removed.
 */
export async function deleteTenantRecords(
  config: CloudflareConfig,
  projectId: string,
): Promise<{ cname: boolean; txt: boolean }> {
  const hostname = tenantRecordName(projectId);
  const cname = await findRecordByName(config, "CNAME", hostname);
  const txt = await findRecordByName(config, "TXT", railwayVerificationRecordName(hostname));

  for (const record of [cname, txt]) {
    if (record && record.comment !== MAVLY_RECORD_COMMENT) {
      throw new CloudflareError(
        "record_conflict",
        "This hostname record was not created by Mavly and will not be deleted automatically.",
      );
    }
  }

  if (cname) {
    await request<DnsRecord>(config, "DELETE", `/zones/${config.zoneId}/dns_records/${cname.id}`);
  }
  if (txt) {
    await request<DnsRecord>(config, "DELETE", `/zones/${config.zoneId}/dns_records/${txt.id}`);
  }
  return { cname: cname !== null, txt: txt !== null };
}

/** Backwards-compatible CNAME-only removal. */
export async function deleteTenantCname(
  config: CloudflareConfig,
  projectId: string,
): Promise<boolean> {
  const removed = await deleteTenantRecords(config, projectId);
  return removed.cname;
}
