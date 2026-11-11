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

export function createForwardRequest(request, origin, originalHost) {
  const trustedOrigin = railwayOrigin(origin);
  if (!trustedOrigin) throw new TypeError("Invalid trusted Railway origin.");

  const upstreamUrl = new URL(request.url);
  const railwayUrl = new URL(trustedOrigin);
  upstreamUrl.protocol = "https:";
  upstreamUrl.hostname = railwayUrl.hostname;
  upstreamUrl.port = railwayUrl.port;

  const headers = forwardedHeaders(request, originalHost);
  const requestWithSafeHeaders = new Request(request, {
    headers,
    redirect: "manual",
  });
  const upstreamRequest = new Request(upstreamUrl, requestWithSafeHeaders);
  // The URL controls Railway DNS/TLS; Host selects the attached tenant domain.
  upstreamRequest.headers.set("host", originalHost);
  return upstreamRequest;
}

function rewriteRedirectLocation(location, origin, originalHost) {
  if (!location) return { ok: true, location: null };

  const trustedOrigin = new URL(origin);
  let destination;
  try {
    destination = new URL(location, trustedOrigin);
  } catch {
    return { ok: false };
  }
  if (destination.username || destination.password) return { ok: false };

  if (destination.hostname === trustedOrigin.hostname) {
    if (
      destination.protocol !== "https:" &&
      destination.protocol !== "http:"
    ) {
      return { ok: false };
    }
    if (destination.port && destination.port !== "443" && destination.port !== "80") {
      return { ok: false };
    }
    destination.protocol = "https:";
    destination.hostname = originalHost;
    destination.port = "";
    return { ok: true, location: destination.href };
  }

  if (
    destination.hostname === "railway.app" ||
    destination.hostname.endsWith(RAILWAY_SUFFIX)
  ) {
    return { ok: false };
  }

  return { ok: true, location };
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
  const hostHeader = request.headers.get("host")?.trim() ?? "";
  const canonicalHeaderHost = canonicalHost(
    hostHeader.replace(/:443$/, ""),
  );
  if (
    !hostname ||
    !hostname.endsWith(".mavly.xyz") ||
    hostname.split(".").length !== 3 ||
    canonicalHeaderHost !== hostname ||
    (hostHeader.includes(":") && !hostHeader.endsWith(":443"))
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
    const upstreamRequest = createForwardRequest(request, origin, hostname);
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

  const redirect = rewriteRedirectLocation(
    response.headers.get("location"),
    origin,
    hostname,
  );
  if (!redirect.ok) {
    return errorResponse(502, "UPSTREAM_REDIRECT_REJECTED");
  }

  const headers = new Headers(response.headers);
  headers.delete("set-cookie2");
  headers.set("cache-control", "private, no-store, max-age=0");
  headers.set("cdn-cache-control", "no-store");
  headers.set("cloudflare-cdn-cache-control", "no-store");
  if (redirect.location) headers.set("location", redirect.location);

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
