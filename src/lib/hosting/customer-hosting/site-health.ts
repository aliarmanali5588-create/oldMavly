import { publicUrlRejectionReason } from "@/lib/safe-url";
import { customerHostname } from "./naming";

const SITE_HEALTH_TIMEOUT_MS = 8_000;
const DNS_CHECK_TIMEOUT_MS = 2_000;

export function customerSiteProbeFailure(
  status: number,
  location: string | null,
  expectedOrigin: string,
): string | null {
  if (status >= 200 && status < 300) return null;

  if (status >= 300 && status < 400 && location) {
    try {
      const redirect = new URL(location, expectedOrigin);
      if (
        redirect.origin === expectedOrigin &&
        !redirect.username &&
        !redirect.password
      ) {
        return null;
      }
    } catch {
      return "The customer app returned an invalid redirect.";
    }
    return "The customer app redirects outside its own HTTPS hostname.";
  }

  return `The customer app returned HTTP ${status}.`;
}

/**
 * Probe one exact HTTPS hostname. The URL is built from a validated hostname, the
 * resolved address is checked against the private-range policy, redirects are
 * never followed automatically and the body is never read.
 */
export async function probeHostname(
  hostname: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(hostname)) {
    return { ok: false, message: "The hostname is not valid." };
  }
  const url = `https://${hostname}/`;
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  const rejection = await Promise.race([
    publicUrlRejectionReason(url),
    new Promise<string>((resolve) => {
      dnsTimer = setTimeout(() => resolve("DNS check timed out"), DNS_CHECK_TIMEOUT_MS);
    }),
  ]).finally(() => {
    if (dnsTimer) clearTimeout(dnsTimer);
  });
  if (rejection) {
    return { ok: false, message: "The customer hostname did not resolve to a safe public address." };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SITE_HEALTH_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      signal: controller.signal,
      headers: { accept: "text/html" },
    });
    const message = customerSiteProbeFailure(
      response.status,
      response.headers.get("location"),
      `https://${hostname}`,
    );
    await response.body?.cancel();
    return message ? { ok: false, message } : { ok: true };
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      message: timedOut
        ? "The customer app HTTPS health check timed out."
        : "The customer app did not return a valid HTTPS response.",
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe the project's own platform hostname. It exists as a named wrapper because
 * the publish/reconcile path must never probe a browser-supplied address.
 */
export async function probeCustomerSite(
  projectId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true } | { ok: false; message: string }> {
  return probeHostname(customerHostname(projectId), fetchImpl);
}
