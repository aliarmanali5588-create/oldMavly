/**
 * ═══ CUSTOMER HOSTING NAMES (PURE) ═══════════════════════════════════════════
 *
 * Every name below is derived from the immutable, owned Mavly project id. No
 * browser-supplied hostname, repository name, service name or Railway id is
 * accepted anywhere in the customer hosting path.
 *
 * The repository name is a hash rather than the project id itself: the
 * repository lives in the customer's own GitHub account, and a stable opaque
 * name avoids leaking a Mavly internal identifier into a third-party namespace
 * while staying deterministic across retries.
 */

import { createHash } from "node:crypto";

import { MAVLY_PUBLIC_DOMAIN, mavlyHostname } from "@/lib/mavly-hostname";
import { isRoutableProjectSlug } from "@/lib/project-slug";
import { isReservedLabel } from "@/lib/reserved-hostnames";

function projectHash(projectId: string): string {
  return createHash("sha256").update(projectId.trim()).digest("hex").slice(0, 20);
}

/** `mavly-app-<20 hex>` — deterministic, opaque, within GitHub's 100-char limit. */
export function deploymentRepositoryName(projectId: string): string {
  const slug = projectId.trim().toLowerCase();
  if (!slug || slug.length > 63) {
    throw new Error("This project id cannot own a deployment repository.");
  }
  return `mavly-app-${projectHash(slug)}`;
}

/** Railway service name inside the project. Not a public hostname. */
export function railwayServiceName(projectId: string): string {
  return `app-${projectHash(projectId)}`;
}

/**
 * The public hostname for a Railway-hosted customer app.
 *
 * It is the same `<project>.mavly.xyz` shape the shared runtime uses, derived
 * only from the owned project id. The reserved-label and routability checks are
 * shared with publishing, routing and migration 14.
 */
export function customerHostname(projectId: string): string {
  const slug = projectId.trim().toLowerCase();
  if (!isRoutableProjectSlug(slug) || isReservedLabel(slug)) {
    throw new Error("This project id cannot own a Mavly hostname.");
  }
  const hostname = mavlyHostname(slug);
  if (!hostname || !hostname.endsWith(`.${MAVLY_PUBLIC_DOMAIN}`)) {
    throw new Error("The derived hostname is outside Mavly's public domain.");
  }
  return hostname;
}

/** A 40/64-hex commit SHA as GitHub reports it; never a short ref. */
export function isImmutableCommitSha(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(value);
}
