import { NextResponse } from "next/server";

import { readCustomerRoutingConfig } from "@/lib/customer-routing/config";
import { isRoutableProjectSlug } from "@/lib/project-slug";
import { createSupabaseServerClient, getCurrentUser } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DNS_JSON_ORIGIN = "https://cloudflare-dns.com/dns-query";
const HOSTNAME =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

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

function isHostname(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length <= 253 &&
    HOSTNAME.test(value) &&
    value !== "mavly.xyz" &&
    !value.endsWith(".mavly.xyz") &&
    !/^[0-9.]+$/.test(value)
  );
}

async function verifyDnsTxt(hostname: string, token: string): Promise<boolean> {
  const recordName = `_mavly-verification.${hostname}`;
  const url = new URL(DNS_JSON_ORIGIN);
  url.searchParams.set("name", recordName);
  url.searchParams.set("type", "TXT");
  const response = await fetch(url, {
    headers: { accept: "application/dns-json" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("dns_lookup_failed");
  const result = (await response.json()) as {
    Answer?: Array<{ type?: number; data?: string }>;
  };
  return (result.Answer ?? []).some((answer) => {
    const value = answer.data?.replace(/^"|"$/g, "");
    return answer.type === 16 && value === `mavly-verification=${token}`;
  });
}

async function ownedProject(
  projectId: string,
  userId: string,
): Promise<{ ok: true; client: NonNullable<Awaited<ReturnType<typeof createSupabaseServerClient>>> } | {
  ok: false;
  status: number;
  code: string;
  message: string;
}> {
  if (!isRoutableProjectSlug(projectId)) {
    return { ok: false, status: 400, code: "INVALID_PROJECT", message: "The project id is invalid." };
  }
  const client = await createSupabaseServerClient();
  if (!client) {
    return { ok: false, status: 503, code: "SUPABASE_NOT_CONFIGURED", message: "Supabase is unavailable." };
  }
  const { data, error } = await client
    .from("projects")
    .select("project_id")
    .eq("project_id", projectId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error) {
    console.error("[customer-domains] owner lookup failed", { code: error.code ?? "UNKNOWN" });
    return { ok: false, status: 500, code: "PROJECT_LOOKUP_FAILED", message: "Could not verify project ownership." };
  }
  if (!data) {
    return { ok: false, status: 404, code: "PROJECT_NOT_FOUND", message: "Project not found." };
  }
  return { ok: true, client };
}

export async function GET(request: Request) {
  const user = await getCurrentUser();
  if (!user) return response(401, "UNAUTHENTICATED", "Sign in to manage customer domains.");
  const url = new URL(request.url);
  const projectId = url.searchParams.get("projectId") ?? "";
  const access = await ownedProject(projectId, user.id);
  if ("status" in access) {
    return response(access.status, access.code, access.message);
  }

  const { data, error } = await access.client
    .from("project_custom_domains")
    .select("hostname,status,created_at,verified_at")
    .eq("project_id", projectId)
    .order("created_at", { ascending: true });
  if (error) {
    console.error("[customer-domains] list failed", { code: error.code ?? "UNKNOWN" });
    return response(500, "DOMAIN_LIST_FAILED", "Could not load customer domains.");
  }
  return response(200, "OK", "", data ?? []);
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
  const hostname = typeof input.hostname === "string" ? input.hostname.trim().toLowerCase() : "";
  if (
    (action !== "register" && action !== "verify" && action !== "remove") ||
    typeof projectId !== "string" ||
    !isHostname(hostname)
  ) {
    return response(400, "INVALID_REQUEST", "A valid action, project id and customer hostname are required.");
  }
  const access = await ownedProject(projectId, user.id);
  if ("status" in access) {
    return response(access.status, access.code, access.message);
  }

  if (action === "register") {
    const { data, error } = await access.client.rpc("request_customer_custom_domain", {
      p_project_id: projectId,
      p_hostname: hostname,
    });
    if (error) {
      console.error("[customer-domains] registration failed", { code: error.code ?? "UNKNOWN" });
      return response(409, "DOMAIN_REGISTRATION_REFUSED", "The domain could not be registered for this project.");
    }
    const record = Array.isArray(data) ? data[0] : null;
    if (!record || typeof record.verification_token !== "string") {
      return response(500, "DOMAIN_REGISTRATION_INVALID", "The domain registration result was invalid.");
    }
    return response(200, "OK", "", {
      hostname,
      status: record.status,
      verification: {
        recordName: `_mavly-verification.${hostname}`,
        recordType: "TXT",
        recordValue: `mavly-verification=${record.verification_token}`,
      },
      routing: "requires_cloudflare_custom_hostname_ingress",
    });
  }

  const { data: domain, error: domainError } = await access.client
    .from("project_custom_domains")
    .select("verification_token,status")
    .eq("project_id", projectId)
    .eq("hostname", hostname)
    .maybeSingle();
  if (domainError) {
    console.error("[customer-domains] domain lookup failed", { code: domainError.code ?? "UNKNOWN" });
    return response(500, "DOMAIN_LOOKUP_FAILED", "Could not load the customer domain.");
  }
  if (!domain) return response(404, "DOMAIN_NOT_FOUND", "The domain is not registered to this project.");

  if (action === "remove") {
    const { error } = await access.client.rpc("remove_customer_custom_domain", {
      p_project_id: projectId,
      p_hostname: hostname,
    });
    if (error) {
      console.error("[customer-domains] removal failed", { code: error.code ?? "UNKNOWN" });
      return response(500, "DOMAIN_REMOVE_FAILED", "Could not remove the customer domain mapping.");
    }
    return response(200, "OK", "", {
      hostname,
      removed: true,
      note: "Remove the verification TXT record and update customer DNS separately.",
    });
  }

  if (domain.status !== "verified") {
    try {
      if (!(await verifyDnsTxt(hostname, domain.verification_token))) {
        return response(409, "DOMAIN_OWNERSHIP_NOT_VERIFIED", "The required DNS TXT record was not found.");
      }
    } catch {
      return response(503, "DOMAIN_DNS_UNAVAILABLE", "Could not verify the domain's DNS record.");
    }
    const config = readCustomerRoutingConfig();
    if (!config.secretHash) {
      return response(503, "CUSTOMER_ROUTING_NOT_CONFIGURED", "Customer routing is not configured.");
    }
    const { error } = await access.client.rpc("mark_customer_custom_domain_verified", {
      p_hostname: hostname,
      p_secret_hash: config.secretHash,
    });
    if (error) {
      console.error("[customer-domains] verification write failed", { code: error.code ?? "UNKNOWN" });
      return response(500, "DOMAIN_VERIFICATION_FAILED", "Could not save domain ownership verification.");
    }
  }

  const routing = readCustomerRoutingConfig();
  return response(200, "OK", "", {
    hostname,
    status: "verified",
    routing: routing.enabled
      ? "awaiting_cloudflare_custom_hostname_ingress"
      : "disabled",
  });
}
