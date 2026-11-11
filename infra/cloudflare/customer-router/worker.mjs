const ALLOWED_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const RAILWAY_SUFFIX = ".up.railway.app";
const MAX_HOST_LENGTH = 253;

function errorResponse(status, code) {
  return Response.json(
    { ok: false, error: "This customer site is not available.", code },
    {
      status,
      headers: {
        "cache-control": "no-store",
        "content-type": "application/json; charset=utf-8",
        "x-content-type-options": "nosniff",
      },
    },
  );
}

export function canonicalHost(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_HOST_LENGTH) return null;
  const host = value.trim().toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  if (
    !host ||
    labels.length < 2 ||
    /^[0-9.]+$/.test(host) ||
    labels.some(
      (label) => label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label),
    )
  ) {
    return null;
  }
  /**
   * Reject subdomain-spoofing shapes that embed `mavly.xyz` anywhere except as
   * the final two labels of a tenant host (`<project>.mavly.xyz`). A host such
   * as `alpha.mavly.xyz.evil.com` is not a Mavly tenant and must never resolve.
   */
  if (/(^|\.)mavly\.xyz(\.|$)/.test(host) && !host.endsWith(".mavly.xyz")) {
    return null;
  }
  return host;
}

export function railwayOrigin(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      url.pathname !== "/" ||
      url.search ||
      url.hash ||
      url.hostname !== url.hostname.toLowerCase() ||
      !url.hostname.endsWith(RAILWAY_SUFFIX) ||
      !canonicalHost(url.hostname) ||
      !url.hostname.slice(0, -RAILWAY_SUFFIX.length)
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function forwardedHeaders(request, originalHost) {
  const headers = new Headers(request.headers);
  for (const name of [
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-port",
    "x-forwarded-proto",
    "x-real-ip",
  ]) {
    headers.delete(name);
  }
  headers.set("x-forwarded-host", originalHost);
  headers.set("x-forwarded-proto", "https");
  headers.set("x-forwarded-port", "443");
  const clientIp = request.headers.get("cf-connecting-ip");
  if (clientIp) {
    headers.set("x-forwarded-for", clientIp);
    headers.set("x-real-ip", clientIp);
  }
  return headers;
}

export function createForwardRequest(request, originalHost) {
  const headers = forwardedHeaders(request, originalHost);
  headers.delete("host");
  return new Request(request, { headers, redirect: "manual" });
}

async function lookupRoute(hostname, env) {
  const rawOrigin = env.SUPABASE_URL?.trim();
  const anonKey = env.SUPABASE_ANON_KEY?.trim();
  if (!rawOrigin || !anonKey) throw new Error("routing_not_configured");
  const baseUrl = new URL(rawOrigin);
  if (
    baseUrl.protocol !== "https:" ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    throw new Error("routing_not_configured");
  }
  const url = new URL("/rest/v1/rpc/resolve_customer_host_route", baseUrl.origin);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${anonKey}`,
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ p_hostname: hostname }),
    redirect: "manual",
    cache: "no-store",
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error("route_lookup_failed");
  const data = await response.json();
  return Array.isArray(data) ? data[0] ?? null : null;
}

export async function handleRequest(request, env) {
  const startedAt = Date.now();
  const requestUrl = new URL(request.url);
  const hostname = canonicalHost(requestUrl.hostname);
  if (
    !hostname ||
    !hostname.endsWith(".mavly.xyz") ||
    hostname.split(".").length !== 3 ||
    canonicalHost(request.headers.get("host")?.split(":")[0]) !== hostname
  ) {
    return errorResponse(404, "HOST_NOT_ALLOWED");
  }
  if (requestUrl.protocol !== "https:") {
    requestUrl.protocol = "https:";
    return Response.redirect(requestUrl, 308);
  }
  if (!ALLOWED_METHODS.has(request.method)) {
    return new Response("Method not allowed.", {
      status: 405,
      headers: { allow: [...ALLOWED_METHODS].join(", "), "cache-control": "no-store" },
    });
  }

  let route;
  try {
    route = await lookupRoute(hostname, env);
  } catch {
    console.log(JSON.stringify({
      event: "customer_route.lookup_failed",
      hostname,
      durationMs: Date.now() - startedAt,
    }));
    return errorResponse(503, "ROUTING_UNAVAILABLE");
  }

  const origin = railwayOrigin(route?.railway_origin);
  if (
    !route ||
    typeof route.project_id !== "string" ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(route.project_id) ||
    !origin
  ) {
    console.log(JSON.stringify({
      event: "customer_route.not_found",
      hostname,
      durationMs: Date.now() - startedAt,
    }));
    return errorResponse(404, "SITE_NOT_FOUND");
  }

  let response;
  try {
    const upstreamRequest = createForwardRequest(request, hostname);
    // The per-host CNAME points at Railway. Keep the requested hostname in
    // both HTTP Host and TLS SNI so Railway selects the attached customer domain.
    response = await fetch(upstreamRequest, { redirect: "manual", cache: "no-store" });
  } catch {
    console.log(JSON.stringify({
      event: "customer_route.upstream_failed",
      hostname,
      projectId: route.project_id,
      durationMs: Date.now() - startedAt,
    }));
    return errorResponse(502, "UPSTREAM_UNAVAILABLE");
  }

  const headers = new Headers(response.headers);
  headers.delete("set-cookie2");
  headers.set("cache-control", "private, no-store");
  const location = headers.get("location");
  if (location) {
    try {
      const redirectUrl = new URL(location, origin);
      if (redirectUrl.origin === origin) {
        redirectUrl.protocol = "https:";
        redirectUrl.host = hostname;
        headers.set("location", redirectUrl.href);
      }
    } catch {
      headers.delete("location");
    }
  }

  console.log(JSON.stringify({
    event: "customer_route.forwarded",
    hostname,
    projectId: route.project_id,
    status: response.status,
    durationMs: Date.now() - startedAt,
  }));
  return new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export default { fetch: handleRequest };
