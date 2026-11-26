/**
 * ═══ DNS PROOF FOR CUSTOMER-OWNED DOMAINS ═══════════════════════════════════
 *
 * One fixed DNS-over-HTTPS resolver (`cloudflare-dns.com`), a bounded timeout,
 * `redirect: "error"`, and no caller-supplied URL. This proves what the public
 * DNS says; it never writes a customer-owned zone, because Mavly has no authority
 * there.
 *
 * A missing record is a normal "not yet", not an exception. A resolver outage is
 * reported separately so the UI can say "could not check" instead of "not found".
 */

const DNS_JSON_ORIGIN = "https://cloudflare-dns.com/dns-query";
const LOOKUP_TIMEOUT_MS = 5_000;

export type DnsLookupFailure = "unavailable" | "invalid_name";

export type DnsLookup =
  | { ok: true; values: string[] }
  | { ok: false; reason: DnsLookupFailure };

const RECORD_TYPES = {
  TXT: 16,
  CNAME: 5,
  A: 1,
} as const;

function normalizeName(name: string): string | null {
  const value = name.trim().toLowerCase().replace(/\.$/, "");
  if (
    !value ||
    value.length > 253 ||
    !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
      value,
    )
  ) {
    return null;
  }
  return value;
}

/** Quote-stripped TXT values, joined when the resolver splits a long string. */
function txtValue(data: string): string {
  const parts = data.match(/"([^"]*)"/g);
  if (parts?.length) return parts.map((part) => part.slice(1, -1)).join("");
  return data.replace(/^"|"$/g, "");
}

export async function lookupDns(
  name: string,
  type: keyof typeof RECORD_TYPES,
  fetchImpl: typeof fetch = fetch,
): Promise<DnsLookup> {
  const recordName = normalizeName(name);
  if (!recordName) return { ok: false, reason: "invalid_name" };

  const url = new URL(DNS_JSON_ORIGIN);
  url.searchParams.set("name", recordName);
  url.searchParams.set("type", type);

  try {
    const response = await fetchImpl(url, {
      headers: { accept: "application/dns-json" },
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, reason: "unavailable" };
    const result = (await response.json()) as {
      Answer?: Array<{ type?: number; data?: string }>;
    };
    const expected = RECORD_TYPES[type];
    const values = (result.Answer ?? [])
      .filter((answer) => answer.type === expected && typeof answer.data === "string")
      .map((answer) => (type === "TXT" ? txtValue(answer.data as string) : (answer.data as string)))
      .map((value) => value.trim());
    return { ok: true, values };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

export function ownershipRecordName(hostname: string): string {
  return `_mavly-verification.${hostname}`;
}

export function ownershipRecordValue(token: string): string {
  return `mavly-verification=${token}`;
}

/**
 * Ownership is proven by an exact match on the challenge value. A wildcard or
 * prefix match would let one customer's TXT record satisfy another hostname.
 */
export async function verifyOwnershipTxt(input: {
  hostname: string;
  token: string;
  fetchImpl?: typeof fetch;
}): Promise<DnsLookup> {
  const lookup = await lookupDns(
    ownershipRecordName(input.hostname),
    "TXT",
    input.fetchImpl ?? fetch,
  );
  if (lookup.ok === false) return lookup;
  return {
    ok: true,
    values: lookup.values.filter((value) => value === ownershipRecordValue(input.token)),
  };
}

/**
 * Routing evidence for a hostname Mavly does not own DNS for. Railway remains
 * the authority for certificate issuance; this is the customer-facing check that
 * tells them whether their CNAME (or a provider-flattened apex) is visible yet.
 */
export async function routingEvidence(input: {
  hostname: string;
  expectedTarget: string | null;
  fetchImpl?: typeof fetch;
}): Promise<{ cname: string[]; a: string[] }> {
  const fetcher = input.fetchImpl ?? fetch;
  const cname = await lookupDns(input.hostname, "CNAME", fetcher);
  const a = await lookupDns(input.hostname, "A", fetcher);
  return {
    cname: cname.ok ? cname.values.map((value) => value.toLowerCase().replace(/\.$/, "")) : [],
    a: a.ok ? a.values : [],
  };
}
