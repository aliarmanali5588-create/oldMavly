/**
 * ═══ CUSTOMER-OWNED DOMAINS ═══════════════════════════════════════════════════
 *
 * Authenticated, ownership-checked, and honest about what Mavly can do:
 *
 *   · Mavly attaches the hostname to the project's own Railway service;
 *   · Mavly proves the customer's ownership TXT before the domain can become live;
 *   · Mavly shows the exact records the CUSTOMER must add at THEIR DNS provider;
 *   · Mavly reports Railway DNS + certificate state and its own HTTPS probe.
 *
 * ⚠️ MAVLY DOES NOT WRITE THE CUSTOMER'S DNS ZONE. `mavly.xyz` is Mavly's zone;
 * `example.com` is not. A response never claims a record was created externally.
 */

import { NextResponse } from "next/server";

import { getCurrentUser } from "@/lib/supabase/server";
import { isRoutableProjectSlug } from "@/lib/project-slug";
import {
  attachCustomerDomain,
  listCustomerDomainViews,
  refreshCustomerDomain,
  removeCustomerDomain,
  verifyCustomerDomain,
} from "@/lib/hosting/customer-hosting/customer-domains";
import { CUSTOMER_DOMAINS_PER_PROJECT } from "@/lib/hosting/customer-hosting/hostnames";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function response(
  status: number,
  code: string,
  message: string,
  data: unknown = null,
) {
  return NextResponse.json(
    { ok: status < 400, error: status < 400 ? null : message, code, data },
    { status, headers: { "cache-control": "private, no-store, max-age=0" } },
  );
}

function fromFailure(failure: { status: number; code: string; error: string }) {
  return response(failure.status, failure.code, failure.error);
}

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return response(401, "UNAUTHENTICATED", "Sign in to manage customer domains.");

  const projectId = new URL(request.url).searchParams.get("projectId") ?? "";
  if (!isRoutableProjectSlug(projectId)) {
    return response(400, "INVALID_PROJECT", "The project id is invalid.");
  }

  const domains = await listCustomerDomainViews(user.id, projectId);
  if (domains.ok === false) return fromFailure(domains);

  return response(200, "OK", "", {
    domains: domains.data,
    limit: CUSTOMER_DOMAINS_PER_PROJECT,
    note:
      "Mavly attaches the hostname to your Railway service. You must add the listed records at your own DNS provider.",
  });
}

export async function POST(request: Request) {
  const user = await getCurrentUser();
  if (!user) return response(401, "UNAUTHENTICATED", "Sign in to manage customer domains.");

  let text: string;
  try {
    text = await request.text();
  } catch {
    return response(400, "INVALID_BODY", "The request body could not be read.");
  }
  if (text.length > 16_384) {
    return response(413, "BODY_TOO_LARGE", "The request body is too large.");
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return response(400, "INVALID_JSON", "The request body must be valid JSON.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return response(400, "INVALID_BODY", "The request body is invalid.");
  }

  const input = body as Record<string, unknown>;
  const action = input.action;
  const projectId = input.projectId;
  if (
    (action !== "register" &&
      action !== "verify" &&
      action !== "refresh" &&
      action !== "remove" &&
      action !== "poll") ||
    typeof projectId !== "string" ||
    !isRoutableProjectSlug(projectId)
  ) {
    return response(400, "INVALID_REQUEST", "A valid action and project id are required.");
  }

  /**
   * `poll` is an explicit owner action from the domain panel. Unlike the plain
   * GET (which only lists persisted rows), it re-queries Railway and re-proves
   * ownership so a domain waiting on DNS/certificate can actually advance while
   * the dialog is open. It never accepts a hostname from the browser: the set is
   * derived from this owner's persisted rows and bounded by the domain limit.
   */
  if (action === "poll") {
    const current = await listCustomerDomainViews(user.id, projectId);
    if (current.ok === false) return fromFailure(current);
    const settled = current.data.filter((domain) => domain.readiness === "verified");
    const refreshed: string[] = [];
    const failures: Array<{ hostname: string; code: string; message: string }> = [];
    for (const domain of settled.slice(0, CUSTOMER_DOMAINS_PER_PROJECT)) {
      const result = await refreshCustomerDomain(user.id, projectId, domain.hostname);
      /** `=== false` because `strict: false` does not narrow on truthiness here. */
      if (result.ok === false) {
        failures.push({ hostname: domain.hostname, code: result.code, message: result.error });
      } else {
        refreshed.push(domain.hostname);
      }
    }
    const after = await listCustomerDomainViews(user.id, projectId);
    if (after.ok === false) return fromFailure(after);
    return response(200, "OK", "", {
      domains: after.data,
      limit: CUSTOMER_DOMAINS_PER_PROJECT,
      refreshed,
      failures,
    });
  }

  if (typeof input.hostname !== "string") {
    return response(400, "INVALID_REQUEST", "A customer hostname is required.");
  }
  const hostname = input.hostname;

  if (action === "register") {
    const attached = await attachCustomerDomain(user.id, projectId, hostname);
    if (attached.ok === false) return fromFailure(attached);
    return response(200, "OK", "", {
      domain: attached.data,
      note: "Add the listed records at your DNS provider, then verify ownership.",
    });
  }

  if (action === "verify") {
    const verified = await verifyCustomerDomain(user.id, projectId, hostname);
    if (verified.ok === false) return fromFailure(verified);
    return response(200, "OK", "", { domain: verified.data });
  }

  if (action === "refresh") {
    const refreshed = await refreshCustomerDomain(user.id, projectId, hostname);
    if (refreshed.ok === false) return fromFailure(refreshed);
    return response(200, "OK", "", { domain: refreshed.data });
  }

  const removed = await removeCustomerDomain(user.id, projectId, hostname);
  if (removed.ok === false) return fromFailure(removed);
  return response(200, "OK", "", {
    ...removed.data,
    note: "The hostname was detached from Mavly's Railway service. Your DNS records are yours to keep or remove.",
  });
}
