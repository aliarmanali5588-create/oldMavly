import {
  objectValue,
  providerErrorDetail,
  redactSecret,
} from "./chat-contract";
import {
  isTraceId,
  isUuid,
  redactSensitiveText,
} from "../observability/correlation";

export interface OpenRouterResponseOriginHeaders {
  server: string | null;
  via: string | null;
  "x-request-id": string | null;
  "x-openrouter-request-id": string | null;
  "openrouter-processing-id": string | null;
}

type HeaderReader = Pick<Headers, "get">;
type RequestIdHeader =
  | "x-request-id"
  | "x-openrouter-request-id"
  | "openrouter-processing-id";

const SAFE_PROVIDER_ERROR_CODES = new Set([
  "user_not_found",
  "invalid_api_key",
  "authentication_error",
  "unauthorized",
  "forbidden",
  "model_not_found",
  "rate_limit_exceeded",
  "insufficient_quota",
  "insufficient_credits",
  "invalid_request",
  "provider_error",
]);

const SAFE_PROVIDER_ERROR_MESSAGES: ReadonlyArray<[RegExp, string]> = [
  [/\buser not found\b/i, "User not found."],
  [
    /\b(?:invalid api key|authentication failed|unauthorized|invalid credential)\b/i,
    "Authentication rejected.",
  ],
  [
    /\bmodel\b.{0,40}\b(?:not found|unavailable|unsupported)\b/i,
    "Requested model unavailable.",
  ],
  [/\b(?:rate limit|too many requests)\b/i, "Rate limited."],
  [
    /\b(?:insufficient.{0,30}(?:credit|balance)|quota exceeded)\b/i,
    "Provider quota or balance issue.",
  ],
];

const MAX_REQUEST_ID_LENGTH = 128;
const OPENROUTER_GENERATION_ID =
  /^gen-(?:[0-9]{10}|[A-Za-z0-9]{14}|[A-Za-z0-9]{28})$/;

const SAFE_SERVER_PATTERNS: ReadonlyArray<[RegExp, string]> = [
  [/^openrouter$/i, "openrouter"],
  [/^cloudflare(?:\/\d+(?:\.\d+)*)?$/i, "cloudflare"],
  [/^nginx(?:\/\d+(?:\.\d+)*)?$/i, "nginx"],
  [/^envoy(?:\/\d+(?:\.\d+)*)?$/i, "envoy"],
  [/^vercel$/i, "vercel"],
  [/^railway$/i, "railway"],
  [/^openresty(?:\/\d+(?:\.\d+)*)?$/i, "openresty"],
  [/^apache(?:\/\d+(?:\.\d+)*)?$/i, "apache"],
  [/^fastly$/i, "fastly"],
  [/^akamaighost$/i, "akamai"],
  [/^google frontend$/i, "google-frontend"],
  [/^microsoft-iis(?:\/\d+(?:\.\d+)*)?$/i, "microsoft-iis"],
];

const SAFE_VIA_HOPS = new Map([
  ["cloudflare", "cloudflare"],
  ["envoy", "envoy"],
  ["fastly", "fastly"],
  ["fly.io", "fly.io"],
  ["google", "google"],
  ["haproxy", "haproxy"],
  ["nginx", "nginx"],
  ["openresty", "openresty"],
  ["railway", "railway"],
  ["varnish", "varnish"],
  ["vercel", "vercel"],
  ["vegur", "vegur"],
]);

function cleanedHeaderValue(
  headers: HeaderReader,
  name: string,
  apiKey: string,
): string | null {
  const raw = headers.get(name)?.trim();
  if (!raw) return null;

  const redacted = redactSensitiveText(redactSecret(raw, apiKey), 160);
  return !redacted || redacted.includes("[redacted") ? null : redacted;
}

function safeRequestId(
  headers: HeaderReader,
  name: RequestIdHeader,
  apiKey: string,
): string | null {
  const raw = headers.get(name);
  if (raw === null || raw.length === 0) return null;
  if (raw.length > MAX_REQUEST_ID_LENGTH || raw !== raw.trim()) return "unrecognized";

  const knownCorrelationId = isUuid(raw) || isTraceId(raw);
  const knownOpenRouterId = OPENROUTER_GENERATION_ID.test(raw);
  if (!knownCorrelationId && !knownOpenRouterId) return "unrecognized";

  const redacted = redactSensitiveText(redactSecret(raw, apiKey), MAX_REQUEST_ID_LENGTH);
  return redacted === raw ? redacted : "unrecognized";
}

function safeServer(headers: HeaderReader, apiKey: string): string | null {
  const value = cleanedHeaderValue(headers, "server", apiKey);
  if (!value) return null;
  return SAFE_SERVER_PATTERNS.find(([pattern]) => pattern.test(value))?.[1] ?? "unrecognized";
}

function safeVia(headers: HeaderReader, apiKey: string): string | null {
  const value = cleanedHeaderValue(headers, "via", apiKey);
  if (!value) return null;

  const hops = value.split(",").map((hop) => {
    const match = /^\s*(\d+(?:\.\d+)?)\s+([A-Za-z0-9.-]+)\s*$/.exec(hop);
    if (!match) return "unrecognized";
    const name = SAFE_VIA_HOPS.get(match[2].toLowerCase()) ?? "unrecognized";
    return `${match[1]} ${name}`;
  });
  return hops.join(", ");
}

export function openRouterResponseOriginHeaders(
  headers: HeaderReader,
  apiKey: string,
): OpenRouterResponseOriginHeaders {
  return {
    server: safeServer(headers, apiKey),
    via: safeVia(headers, apiKey),
    "x-request-id": safeRequestId(headers, "x-request-id", apiKey),
    "x-openrouter-request-id": safeRequestId(headers, "x-openrouter-request-id", apiKey),
    "openrouter-processing-id": safeRequestId(headers, "openrouter-processing-id", apiKey),
  };
}

export function safeOpenRouterErrorCode(payload: unknown): string | null {
  const error = objectValue(payload, "error");
  const code = error?.code;
  if (typeof code !== "string") return null;
  const normalized = code.trim().toLowerCase();
  return SAFE_PROVIDER_ERROR_CODES.has(normalized) ? normalized : null;
}

export function safeOpenRouterErrorMessage(payload: unknown): string | null {
  const detail = providerErrorDetail(payload);
  if (!detail) return null;
  return SAFE_PROVIDER_ERROR_MESSAGES.find(([pattern]) => pattern.test(detail))?.[1] ?? null;
}
