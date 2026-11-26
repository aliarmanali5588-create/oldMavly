/**
 * ═══ CUSTOMER HOSTING LIFECYCLE (PURE) ═══════════════════════════════════════
 *
 * The single vocabulary for "where is this publish?". It is shared by the
 * publish path, the workspace status read, the background reconciler and the
 * cleanup worker, so no surface can invent a state the others do not know.
 *
 * ⚠️ A STATE IS NOT A CLAIM OF SUCCESS. `ready` is reachable only from the
 * provider facts below (deployment SUCCESS + every routing record VALID +
 * certificate ISSUED + Mavly's own HTTPS probe). `deploying`/`building` mean the
 * provider accepted work, nothing more — the exact mistake that makes a product
 * say "published" while a build is still running.
 *
 * No I/O, no Next.js, no Supabase: unit-testable and safe to import anywhere.
 */

export const HOSTING_LIFECYCLE_STATES = [
  "queued",
  "provisioning",
  "preparing_source",
  "committing_source",
  "creating_service",
  "building",
  "deploying",
  "configuring_domain",
  "verifying_dns",
  "issuing_certificate",
  "verifying_site",
  "ready",
  "failed",
  "cancelling",
  "cancelled",
  "deleting",
  "deleted",
] as const;

export type HostingLifecycle = (typeof HOSTING_LIFECYCLE_STATES)[number];

export const HOSTING_TERMINAL_STATES: readonly HostingLifecycle[] = [
  "ready",
  "failed",
  "cancelled",
  "deleted",
] as const;

const TERMINAL = new Set<string>(HOSTING_TERMINAL_STATES);

/** States that describe work still owned by the reconciler. */
export const HOSTING_IN_FLIGHT_STATES: readonly HostingLifecycle[] = [
  "queued",
  "provisioning",
  "preparing_source",
  "committing_source",
  "creating_service",
  "building",
  "deploying",
  "configuring_domain",
  "verifying_dns",
  "issuing_certificate",
  "verifying_site",
] as const;

export function isHostingLifecycle(value: unknown): value is HostingLifecycle {
  return (
    typeof value === "string" &&
    (HOSTING_LIFECYCLE_STATES as readonly string[]).includes(value)
  );
}

export function isTerminalLifecycle(value: HostingLifecycle): boolean {
  return TERMINAL.has(value);
}

export function isInFlightLifecycle(value: HostingLifecycle): boolean {
  return !TERMINAL.has(value);
}

/**
 * The only legal moves. A forward step is any later preparation/building stage;
 * a retry may return to `queued`; a failure is reachable from every in-flight
 * state; `ready` is reachable only from the verification stages. This is
 * deliberately stricter than "any state to any state", because a status read
 * must never resurrect a failed attempt or mark a queued one live.
 */
const TRANSITIONS: Record<HostingLifecycle, readonly HostingLifecycle[]> = {
  queued: [
    "provisioning",
    "preparing_source",
    "committing_source",
    "creating_service",
    "building",
    "deploying",
    "failed",
    "cancelling",
  ],
  provisioning: [
    "preparing_source",
    "committing_source",
    "creating_service",
    "building",
    "deploying",
    "configuring_domain",
    "failed",
    "cancelling",
  ],
  preparing_source: ["committing_source", "creating_service", "failed", "cancelling"],
  committing_source: ["provisioning", "creating_service", "building", "deploying", "failed", "cancelling"],
  creating_service: ["building", "deploying", "configuring_domain", "failed", "cancelling"],
  building: [
    "deploying",
    "configuring_domain",
    "verifying_dns",
    "issuing_certificate",
    "verifying_site",
    "failed",
    "cancelling",
  ],
  deploying: [
    "configuring_domain",
    "verifying_dns",
    "issuing_certificate",
    "verifying_site",
    "ready",
    "failed",
    "cancelling",
  ],
  configuring_domain: [
    "verifying_dns",
    "issuing_certificate",
    "verifying_site",
    "ready",
    "failed",
    "cancelling",
  ],
  verifying_dns: ["issuing_certificate", "verifying_site", "ready", "failed", "cancelling"],
  issuing_certificate: ["verifying_site", "ready", "failed", "cancelling"],
  verifying_site: ["ready", "failed", "cancelling"],
  ready: ["queued", "deleting"],
  failed: ["queued", "deleting"],
  cancelling: ["cancelled", "failed"],
  cancelled: ["queued", "deleting"],
  deleting: ["deleted", "failed"],
  deleted: [],
};

export function canTransition(
  from: HostingLifecycle,
  to: HostingLifecycle,
): boolean {
  if (from === to) return true;
  return TRANSITIONS[from].includes(to);
}

/**
 * Progress for the workspace: 0–100, monotonic in the forward path. Terminal
 * failure keeps the position it reached so the UI can say WHERE it stopped
 * instead of resetting a bar to zero.
 */
const PROGRESS: Record<HostingLifecycle, number> = {
  queued: 5,
  provisioning: 12,
  preparing_source: 20,
  committing_source: 32,
  creating_service: 45,
  building: 58,
  deploying: 68,
  configuring_domain: 76,
  verifying_dns: 84,
  issuing_certificate: 90,
  verifying_site: 96,
  ready: 100,
  failed: 0,
  cancelling: 0,
  cancelled: 0,
  deleting: 0,
  deleted: 0,
};

export function lifecycleProgress(state: HostingLifecycle): number {
  return PROGRESS[state];
}

/** The provider facts a status read or the reconciler has observed. */
export interface HostingProviderFacts {
  /** Railway's own deployment status string, uppercase. */
  deploymentStatus: string | null;
  /** Every Railway routing record for the hostname reports VALID. */
  dnsValid: boolean | null;
  /** Railway reports the certificate ISSUED. */
  certificateIssued: boolean | null;
  /** Mavly's ownership TXT was proven for this hostname. */
  ownershipVerified: boolean;
  /** Mavly's own HTTPS probe result; `null` = not attempted yet. */
  healthOk: boolean | null;
}

const FAILED_PROVIDER_STATUSES = new Set([
  "FAILED",
  "CRASHED",
  "REMOVED",
  "SKIPPED",
  "NEEDS_APPROVAL",
  "CANCELLED",
]);

export function isFailedProviderDeployment(status: string | null): boolean {
  return status !== null && FAILED_PROVIDER_STATUSES.has(status.toUpperCase());
}

/**
 * ⚠️ `ready` REQUIRES ALL FOUR FACTS. A build-only success is never live, and a
 * health check on a hostname whose certificate is pending is not live either.
 * The order below also explains WHERE a publish is stuck, which is what the UI
 * shows instead of a generic spinner.
 */
export function evaluateHostingLifecycle(
  facts: HostingProviderFacts,
): { lifecycle: HostingLifecycle; ready: boolean } {
  if (isFailedProviderDeployment(facts.deploymentStatus)) {
    return { lifecycle: "failed", ready: false };
  }
  const deploymentSucceeded = facts.deploymentStatus === "SUCCESS";
  if (!deploymentSucceeded) {
    return {
      lifecycle: facts.deploymentStatus ? "building" : "deploying",
      ready: false,
    };
  }
  if (!facts.ownershipVerified || facts.dnsValid !== true) {
    return { lifecycle: "verifying_dns", ready: false };
  }
  if (facts.certificateIssued !== true) {
    return { lifecycle: "issuing_certificate", ready: false };
  }
  if (facts.healthOk !== true) {
    return { lifecycle: "verifying_site", ready: false };
  }
  return { lifecycle: "ready", ready: true };
}

/** The wire `step` for a lifecycle. The workspace localises it; it never guesses. */
export function lifecycleStep(state: HostingLifecycle): HostingLifecycle {
  return state;
}

/**
 * Sanitised failure classification. A provider message may contain a token, an
 * internal id or a repository URL; only a bounded, redacted summary is stored or
 * returned, and the code is what the UI branches on.
 */
export type HostingFailureClass =
  | "authorization"
  | "rate_limited"
  | "provider_unavailable"
  | "provider_rejected"
  | "configuration"
  | "timeout"
  | "unknown";

export function classifyHostingFailure(input: {
  status?: number;
  message?: string;
}): { failureClass: HostingFailureClass; code: string; retryable: boolean } {
  const status = input.status ?? 0;
  const message = (input.message ?? "").toLowerCase();

  if (status === 401 || status === 403 || /unauthori[sz]ed|forbidden|token/.test(message)) {
    return { failureClass: "authorization", code: "HOSTING_AUTHORIZATION_FAILED", retryable: false };
  }
  if (status === 429 || /rate.?limit/.test(message)) {
    return { failureClass: "rate_limited", code: "HOSTING_RATE_LIMITED", retryable: true };
  }
  if (status === 408 || /timed? ?out|timeout/.test(message)) {
    return { failureClass: "timeout", code: "HOSTING_TIMEOUT", retryable: true };
  }
  if (status >= 500 || /unavailable|network|upstream/.test(message)) {
    return { failureClass: "provider_unavailable", code: "HOSTING_PROVIDER_UNAVAILABLE", retryable: true };
  }
  if (/not configured|missing|required|permission/.test(message)) {
    return { failureClass: "configuration", code: "HOSTING_NOT_CONFIGURED", retryable: false };
  }
  if (status >= 400) {
    return { failureClass: "provider_rejected", code: "HOSTING_PROVIDER_REJECTED", retryable: false };
  }
  return { failureClass: "unknown", code: "HOSTING_FAILED", retryable: false };
}

const SECRET_SHAPES: RegExp[] = [
  /\b(?:bearer|token|secret|password|api[_-]?key)\s*[:=]?\s*[A-Za-z0-9._\-]{8,}/gi,
  /\b[A-Za-z0-9_-]{32,}\b/g,
  /https?:\/\/[^\s"']*@[^\s"']+/g,
];

/** Redact secrets and bound the length. Provider messages are diagnostics only. */
export function sanitizeHostingMessage(message: unknown, max = 300): string {
  const raw = typeof message === "string" ? message : String(message ?? "");
  let cleaned = raw.replace(/\s+/g, " ").trim();
  for (const pattern of SECRET_SHAPES) cleaned = cleaned.replace(pattern, "[redacted]");
  return (cleaned || "The hosting provider did not complete this operation.").slice(0, max);
}

/** Bounded exponential backoff with jitter; never a tight retry loop. */
export function hostingRetryDelaySeconds(retryCount: number): number {
  const bounded = Math.max(0, Math.min(Math.trunc(retryCount), 8));
  const base = Math.min(15 * 2 ** bounded, 300);
  return base + Math.floor(Math.random() * 10);
}

/** How many automatic reconciliation retries are allowed before dead-lettering. */
export const HOSTING_MAX_RETRIES = 6;

/**
 * A publish may wait this long for provider/DNS/TLS convergence before it is
 * reported as failed. DNS and certificate issuance are genuinely slow; the bound
 * prevents an attempt from being "building" for ever.
 */
export const HOSTING_ATTEMPT_DEADLINE_MS = 60 * 60_000;

export function hostingAttemptExpired(startedAt: string, now = Date.now()): boolean {
  const started = Date.parse(startedAt);
  return Number.isFinite(started) && now - started > HOSTING_ATTEMPT_DEADLINE_MS;
}
